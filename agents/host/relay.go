package main

import (
	"compress/gzip"
	"context"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"regexp"
	"strconv"
	"sync"
	"time"

	collectormetrics "go.opentelemetry.io/proto/otlp/collector/metrics/v1"
	collectortrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	metricspb "go.opentelemetry.io/proto/otlp/metrics/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"
)

// Local OTLP relay (#381). Instrumented applications on this host export
// OTLP/HTTP (protobuf, as the official Java and Python agents do, or JSON) to
// 127.0.0.1 without any credential; the agent converts it to the gateway's
// OTLP/JSON, adds the host identity, splits it to the gateway's limits and
// forwards it with its own token. Failures answer 503 with Retry-After so the
// SDK retries from its own bounded queue; the agent keeps no span buffer.

const (
	defaultRelayPort     = 4318
	relayBodyLimit       = 4 * 1024 * 1024
	relayChunkSpans      = 200
	relayChunkMetrics    = 100
	relayChunkBytes      = 200 * 1024
	relayMaxInFlight     = 2
	relayForwardDeadline = 10 * time.Second
)

type otlpRelayConfig struct {
	Enabled bool `json:"enabled"`
	Port    int  `json:"port,omitempty"`
	// Application metrics can add thousands of series; off unless asked for.
	Metrics bool                `json:"metrics,omitempty"`
	Browser *browserRelayConfig `json:"browser,omitempty"`
}

// Browser spans (#414) come from visitors' browsers through the application's
// own frontend, which proxies them to /browser/v1/traces on this relay. Any
// visitor controls that data, so only the listed services are accepted, only
// client-side span kinds, at a bounded rate, and their resource cannot claim
// an infrastructure identity.
type browserRelayConfig struct {
	Enabled        bool     `json:"enabled"`
	Services       []string `json:"services"`
	SpansPerMinute int      `json:"spansPerMinute,omitempty"`
}

const (
	browserBodyLimit          = 256 * 1024
	browserMaxSpansPerRequest = 200
	defaultBrowserSpansMinute = 600
)

// The only resource attributes a browser span keeps.
var browserResourceKeys = map[string]bool{"service.name": true, "service.version": true, "deployment.environment.name": true,
	"telemetry.sdk.name": true, "telemetry.sdk.language": true, "telemetry.sdk.version": true}

func validateRelay(c *otlpRelayConfig) error {
	if c == nil {
		return nil
	}
	if c.Port == 0 {
		c.Port = defaultRelayPort
	}
	if c.Port < 1024 || c.Port > 65535 {
		return errors.New("otlpRelay port must be 1024..65535")
	}
	if b := c.Browser; b != nil && b.Enabled {
		if len(b.Services) == 0 || len(b.Services) > 32 {
			return errors.New("otlpRelay.browser needs 1..32 services")
		}
		for _, name := range b.Services {
			if !serviceNamePattern.MatchString(name) {
				return errors.New("otlpRelay.browser services must be plain service names")
			}
		}
		if b.SpansPerMinute == 0 {
			b.SpansPerMinute = defaultBrowserSpansMinute
		}
		if b.SpansPerMinute < 1 || b.SpansPerMinute > 6000 {
			return errors.New("otlpRelay.browser spansPerMinute must be 1..6000")
		}
	}
	return nil
}

type relay struct {
	forward func(ctx context.Context, route string, payload []byte) error
	hostID  string
	metrics bool
	sem     chan struct{}

	browser *browserRelayConfig

	mu            sync.Mutex
	browserTokens float64
	browserRefill time.Time
	counts        map[string]float64 // spans by outcome
	lastError     string             // coverage of the last forward
	listening     bool
}

func newRelay(forward func(context.Context, string, []byte) error, hostID string, metrics bool) *relay {
	return &relay{forward: forward, hostID: hostID, metrics: metrics, sem: make(chan struct{}, relayMaxInFlight), counts: map[string]float64{}}
}

// listen binds to the IPv4 loopback only: the relay must never accept traffic
// from other hosts, which could otherwise send spans in the agent's name.
func (r *relay) listen(ctx context.Context, port int) error {
	listener, err := net.Listen("tcp", net.JoinHostPort("127.0.0.1", strconv.Itoa(port)))
	if err != nil {
		return err
	}
	server := &http.Server{Handler: r, ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 30 * time.Second, WriteTimeout: 30 * time.Second, MaxHeaderBytes: 16 * 1024}
	r.mu.Lock()
	r.listening = true
	r.mu.Unlock()
	go func() {
		<-ctx.Done()
		shutdown, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		server.Shutdown(shutdown)
	}()
	go server.Serve(listener)
	return nil
}

func (r *relay) count(outcome string, spans int) {
	r.mu.Lock()
	r.counts[outcome] += float64(spans)
	r.mu.Unlock()
}

// samples reports the relay's own coverage and cumulative span outcomes.
func (r *relay) samples() []sample {
	r.mu.Lock()
	defer r.mu.Unlock()
	status := statusOK
	switch {
	case !r.listening:
		status = statusMisconfigured
	case r.lastError != "":
		status = r.lastError
	}
	out := []sample{integrationStatus("otlp_relay", status)}
	for _, outcome := range []string{"forwarded", "rejected", "failed"} {
		out = append(out, sample{Name: "kua.relay.spans", Unit: "{span}", Value: r.counts[outcome], Attributes: map[string]string{"outcome": outcome}})
	}
	return out
}

func (r *relay) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	if req.Method != http.MethodPost {
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	signal := map[string]string{"/v1/traces": "traces", "/v1/metrics": "metrics", "/browser/v1/traces": "browser"}[req.URL.Path]
	if signal == "" || (signal == "metrics" && !r.metrics) || (signal == "browser" && (r.browser == nil || !r.browser.Enabled)) {
		http.NotFound(w, req)
		return
	}
	mediaType, _, _ := mime.ParseMediaType(req.Header.Get("Content-Type"))
	if mediaType != "application/x-protobuf" && mediaType != "application/json" {
		http.Error(w, "unsupported content type", http.StatusUnsupportedMediaType)
		return
	}
	limit := int64(relayBodyLimit)
	if signal == "browser" {
		limit = browserBodyLimit
	}
	body, err := readRelayBody(req, limit)
	if err != nil {
		http.Error(w, "unreadable or oversized body", http.StatusRequestEntityTooLarge)
		return
	}
	select {
	case r.sem <- struct{}{}:
		defer func() { <-r.sem }()
	default:
		w.Header().Set("Retry-After", "5")
		http.Error(w, "relay busy", http.StatusServiceUnavailable)
		return
	}
	var chunks [][]byte
	var spans []int
	switch signal {
	case "traces":
		chunks, spans, err = r.traceChunks(body, mediaType)
	case "browser":
		var status int
		chunks, spans, status, err = r.browserChunks(body, mediaType)
		if status != 0 {
			if status == http.StatusTooManyRequests {
				w.Header().Set("Retry-After", "60")
			}
			http.Error(w, http.StatusText(status), status)
			return
		}
	default:
		chunks, spans, err = r.metricChunks(body, mediaType)
	}
	if err != nil {
		r.count("rejected", 0)
		http.Error(w, "invalid OTLP payload", http.StatusBadRequest)
		return
	}
	ctx, cancel := context.WithTimeout(req.Context(), relayForwardDeadline)
	defer cancel()
	for i, chunk := range chunks {
		route := "/v1/" + signal
		if signal == "browser" {
			route = "/v1/traces"
		}
		if err := r.forward(ctx, route, chunk); err != nil {
			var gateway *gatewayError
			if errors.As(err, &gateway) && gateway.rejectsBatch() {
				r.count("rejected", spans[i])
				continue
			}
			r.mu.Lock()
			r.lastError = statusUnreachable
			if errors.As(err, &gateway) && (gateway.Status == http.StatusUnauthorized || gateway.Status == http.StatusForbidden) {
				// Agents enrolled before #381 lack the traces capability: re-enroll.
				r.lastError = statusForbidden
			}
			r.mu.Unlock()
			r.count("failed", sumFrom(spans, i))
			w.Header().Set("Retry-After", "10")
			http.Error(w, "gateway unavailable", http.StatusServiceUnavailable)
			return
		}
		r.count("forwarded", spans[i])
	}
	r.mu.Lock()
	r.lastError = ""
	r.mu.Unlock()
	if mediaType == "application/x-protobuf" {
		w.Header().Set("Content-Type", "application/x-protobuf")
		var response proto.Message = &collectortrace.ExportTraceServiceResponse{}
		if signal == "metrics" {
			response = &collectormetrics.ExportMetricsServiceResponse{}
		}
		encoded, _ := proto.Marshal(response)
		w.Write(encoded)
		return
	}
	w.Header().Set("Content-Type", "application/json")
	io.WriteString(w, "{}")
}

func sumFrom(values []int, from int) int {
	total := 0
	for _, v := range values[from:] {
		total += v
	}
	return total
}

func readRelayBody(req *http.Request, limit int64) ([]byte, error) {
	reader := io.Reader(http.MaxBytesReader(nil, req.Body, limit))
	if req.Header.Get("Content-Encoding") == "gzip" {
		gz, err := gzip.NewReader(reader)
		if err != nil {
			return nil, err
		}
		defer gz.Close()
		reader = gz
	}
	body, err := io.ReadAll(io.LimitReader(reader, limit+1))
	if err != nil || int64(len(body)) > limit {
		return nil, errors.New("body too large")
	}
	return body, nil
}

// OTLP/JSON writes trace and span IDs as hex; protojson uses base64 for bytes.
var idFields = map[string]int{"traceId": 16, "spanId": 8, "parentSpanId": 8}

func convertIDs(value any, toHex bool) error {
	switch v := value.(type) {
	case map[string]any:
		for key, child := range v {
			if size, ok := idFields[key]; ok {
				text, isString := child.(string)
				if !isString || text == "" {
					continue
				}
				if toHex {
					raw, err := base64.StdEncoding.DecodeString(text)
					if err != nil || len(raw) != size {
						return fmt.Errorf("invalid %s", key)
					}
					v[key] = hex.EncodeToString(raw)
				} else {
					raw, err := hex.DecodeString(text)
					if err != nil || len(raw) != size {
						return fmt.Errorf("invalid %s", key)
					}
					v[key] = base64.StdEncoding.EncodeToString(raw)
				}
				continue
			}
			if err := convertIDs(child, toHex); err != nil {
				return err
			}
		}
	case []any:
		for _, child := range v {
			if err := convertIDs(child, toHex); err != nil {
				return err
			}
		}
	}
	return nil
}

func decodeOTLP(body []byte, mediaType string, target proto.Message) error {
	if mediaType == "application/x-protobuf" {
		return proto.Unmarshal(body, target)
	}
	var generic any
	if err := json.Unmarshal(body, &generic); err != nil {
		return err
	}
	if err := convertIDs(generic, false); err != nil {
		return err
	}
	normalized, err := json.Marshal(generic)
	if err != nil {
		return err
	}
	return protojson.UnmarshalOptions{DiscardUnknown: true}.Unmarshal(normalized, target)
}

func encodeOTLP(message proto.Message) ([]byte, error) {
	encoded, err := protojson.Marshal(message)
	if err != nil {
		return nil, err
	}
	var generic any
	if err := json.Unmarshal(encoded, &generic); err != nil {
		return nil, err
	}
	if err := convertIDs(generic, true); err != nil {
		return nil, err
	}
	return json.Marshal(generic)
}

// withHostID adds the agent's random host.id when the SDK did not set one, so
// application services are associated with this host in KUA.
func (r *relay) withHostID(resource *resourcepb.Resource) *resourcepb.Resource {
	if resource == nil {
		resource = &resourcepb.Resource{}
	}
	for _, attr := range resource.Attributes {
		if attr.Key == "host.id" {
			return resource
		}
	}
	if r.hostID != "" {
		resource.Attributes = append(resource.Attributes, &commonpb.KeyValue{Key: "host.id",
			Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: r.hostID}}})
	}
	return resource
}

func (r *relay) traceChunks(body []byte, mediaType string) ([][]byte, []int, error) {
	var request collectortrace.ExportTraceServiceRequest
	if err := decodeOTLP(body, mediaType, &request); err != nil {
		return nil, nil, err
	}
	return r.chunkTraces(&request, true)
}

// browserChunks applies the browser rules; a non-zero status refuses the request.
func (r *relay) browserChunks(body []byte, mediaType string) ([][]byte, []int, int, error) {
	var request collectortrace.ExportTraceServiceRequest
	if err := decodeOTLP(body, mediaType, &request); err != nil {
		return nil, nil, 0, err
	}
	allowed := map[string]bool{}
	for _, name := range r.browser.Services {
		allowed[name] = true
	}
	kept := []*tracepb.ResourceSpans{}
	total, rejected := 0, 0
	for _, rs := range request.ResourceSpans {
		attrs := []*commonpb.KeyValue{}
		service := ""
		for _, attr := range rs.GetResource().GetAttributes() {
			if attr.Key == "service.name" {
				service = attr.GetValue().GetStringValue()
			}
			if browserResourceKeys[attr.Key] {
				attrs = append(attrs, attr)
			}
		}
		for _, ss := range rs.ScopeSpans {
			spans := []*tracepb.Span{}
			for _, span := range ss.Spans {
				total++
				kind := span.GetKind()
				if !allowed[service] || (kind != tracepb.Span_SPAN_KIND_CLIENT && kind != tracepb.Span_SPAN_KIND_INTERNAL && kind != tracepb.Span_SPAN_KIND_UNSPECIFIED) {
					rejected++
					continue
				}
				spans = append(spans, span)
			}
			ss.Spans = spans
		}
		// No host.id: a browser is not this host, and it cannot claim an identity.
		rs.Resource = &resourcepb.Resource{Attributes: attrs}
		kept = append(kept, rs)
	}
	if total > browserMaxSpansPerRequest {
		r.count("rejected", total)
		return nil, nil, http.StatusRequestEntityTooLarge, nil
	}
	r.count("rejected", rejected)
	if !r.takeBrowserTokens(total-rejected, time.Now()) {
		r.count("rejected", total-rejected)
		return nil, nil, http.StatusTooManyRequests, nil
	}
	request.ResourceSpans = kept
	chunks, counts, err := r.chunkTraces(&request, false)
	return chunks, counts, 0, err
}

// takeBrowserTokens is a token bucket of spansPerMinute, refilled continuously.
func (r *relay) takeBrowserTokens(spans int, now time.Time) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	capacity := float64(r.browser.SpansPerMinute)
	if r.browserRefill.IsZero() {
		r.browserTokens = capacity
	} else {
		r.browserTokens = min(capacity, r.browserTokens+now.Sub(r.browserRefill).Minutes()*capacity)
	}
	r.browserRefill = now
	if float64(spans) > r.browserTokens {
		return false
	}
	r.browserTokens -= float64(spans)
	return true
}

func (r *relay) chunkTraces(request *collectortrace.ExportTraceServiceRequest, addHost bool) ([][]byte, []int, error) {
	var chunks [][]byte
	var counts []int
	var emit func(group []*tracepb.ResourceSpans, spans int) error
	emit = func(group []*tracepb.ResourceSpans, spans int) error {
		encoded, err := encodeOTLP(&collectortrace.ExportTraceServiceRequest{ResourceSpans: group})
		if err != nil {
			return err
		}
		if len(encoded) > relayChunkBytes && spans > 1 {
			first, second, firstSpans := halveSpans(group)
			if err := emit(first, firstSpans); err != nil {
				return err
			}
			return emit(second, spans-firstSpans)
		}
		if len(encoded) > relayChunkBytes {
			r.count("rejected", spans) // one span alone above the gateway body limit
			return nil
		}
		chunks = append(chunks, encoded)
		counts = append(counts, spans)
		return nil
	}
	var current []*tracepb.ResourceSpans
	currentSpans := 0
	flush := func() error {
		if currentSpans == 0 {
			current = nil
			return nil
		}
		err := emit(current, currentSpans)
		current, currentSpans = nil, 0
		return err
	}
	for _, rs := range request.ResourceSpans {
		resource := rs.Resource
		if addHost {
			resource = r.withHostID(rs.Resource)
		}
		for _, ss := range rs.ScopeSpans {
			for start := 0; start < len(ss.Spans); {
				room := relayChunkSpans - currentSpans
				end := min(len(ss.Spans), start+room)
				current = append(current, &tracepb.ResourceSpans{Resource: resource, SchemaUrl: rs.SchemaUrl,
					ScopeSpans: []*tracepb.ScopeSpans{{Scope: ss.Scope, SchemaUrl: ss.SchemaUrl, Spans: ss.Spans[start:end]}}})
				currentSpans += end - start
				start = end
				if currentSpans == relayChunkSpans {
					if err := flush(); err != nil {
						return nil, nil, err
					}
				}
			}
		}
	}
	if err := flush(); err != nil {
		return nil, nil, err
	}
	return chunks, counts, nil
}

// halveSpans splits a group of single-scope resource spans into two halves.
func halveSpans(group []*tracepb.ResourceSpans) ([]*tracepb.ResourceSpans, []*tracepb.ResourceSpans, int) {
	var flat []*tracepb.ResourceSpans
	for _, rs := range group {
		for _, ss := range rs.ScopeSpans {
			for _, span := range ss.Spans {
				flat = append(flat, &tracepb.ResourceSpans{Resource: rs.Resource, SchemaUrl: rs.SchemaUrl,
					ScopeSpans: []*tracepb.ScopeSpans{{Scope: ss.Scope, SchemaUrl: ss.SchemaUrl, Spans: []*tracepb.Span{span}}}})
			}
		}
	}
	half := len(flat) / 2
	return flat[:half], flat[half:], half
}

func (r *relay) metricChunks(body []byte, mediaType string) ([][]byte, []int, error) {
	var request collectormetrics.ExportMetricsServiceRequest
	if err := decodeOTLP(body, mediaType, &request); err != nil {
		return nil, nil, err
	}
	var chunks [][]byte
	var counts []int
	for _, rm := range request.ResourceMetrics {
		resource := r.withHostID(rm.Resource)
		for _, sm := range rm.ScopeMetrics {
			for start := 0; start < len(sm.Metrics); start += relayChunkMetrics {
				end := min(len(sm.Metrics), start+relayChunkMetrics)
				encoded, err := encodeOTLP(&collectormetrics.ExportMetricsServiceRequest{ResourceMetrics: []*metricspb.ResourceMetrics{{
					Resource: resource, SchemaUrl: rm.SchemaUrl,
					ScopeMetrics: []*metricspb.ScopeMetrics{{Scope: sm.Scope, SchemaUrl: sm.SchemaUrl, Metrics: sm.Metrics[start:end]}}}}})
				if err != nil {
					return nil, nil, err
				}
				chunks = append(chunks, encoded)
				counts = append(counts, 0)
			}
		}
	}
	return chunks, counts, nil
}

// runtimeOf maps a process command name to the runtime it runs (#381).
var pythonCommand = regexp.MustCompile(`^python[0-9.]*$`)

func runtimeOf(comm string) string {
	switch {
	case comm == "java":
		return "java"
	case pythonCommand.MatchString(comm), comm == "gunicorn", comm == "uwsgi", comm == "celery", comm == "uvicorn":
		return "python"
	}
	return ""
}
