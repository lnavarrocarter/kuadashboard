package main

import (
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	collectortrace "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonpb "go.opentelemetry.io/proto/otlp/common/v1"
	resourcepb "go.opentelemetry.io/proto/otlp/resource/v1"
	tracepb "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

type forwarded struct {
	mu     sync.Mutex
	routes []string
	bodies [][]byte
	fail   error
}

func (f *forwarded) forward(_ context.Context, route string, payload []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.fail != nil {
		return f.fail
	}
	f.routes = append(f.routes, route)
	f.bodies = append(f.bodies, payload)
	return nil
}

func traceRequest(spans int, attrBytes int) *collectortrace.ExportTraceServiceRequest {
	list := make([]*tracepb.Span, spans)
	for i := range list {
		traceID := bytes.Repeat([]byte{0xab}, 16)
		spanID := []byte{0, 0, 0, 0, 0, 0, byte(i >> 8), byte(i)}
		span := &tracepb.Span{TraceId: traceID, SpanId: spanID, Name: "GET /orders", Kind: tracepb.Span_SPAN_KIND_SERVER,
			StartTimeUnixNano: 1_700_000_000_000_000_000, EndTimeUnixNano: 1_700_000_000_100_000_000,
			Status: &tracepb.Status{Code: tracepb.Status_STATUS_CODE_ERROR}}
		if i > 0 {
			span.ParentSpanId = []byte{0, 0, 0, 0, 0, 0, 0, 0}
		}
		if attrBytes > 0 {
			span.Attributes = []*commonpb.KeyValue{{Key: "http.route", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: strings.Repeat("x", attrBytes)}}}}
		}
		list[i] = span
	}
	return &collectortrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{
		Resource:   &resourcepb.Resource{Attributes: []*commonpb.KeyValue{{Key: "service.name", Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: "orders-java"}}}}},
		ScopeSpans: []*tracepb.ScopeSpans{{Spans: list}},
	}}}
}

func postRelay(t *testing.T, r *relay, path, contentType string, body []byte, headers map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, bytes.NewReader(body))
	req.Header.Set("Content-Type", contentType)
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	return w
}

func TestRelayConvertsProtobufToGatewayJSONWithHexIDsAndHost(t *testing.T) {
	f := &forwarded{}
	r := newRelay(f.forward, "host-abc", false)
	body, _ := proto.Marshal(traceRequest(2, 0))
	w := postRelay(t, r, "/v1/traces", "application/x-protobuf", body, nil)
	if w.Code != http.StatusOK || w.Header().Get("Content-Type") != "application/x-protobuf" {
		t.Fatalf("status %d", w.Code)
	}
	if err := proto.Unmarshal(w.Body.Bytes(), &collectortrace.ExportTraceServiceResponse{}); err != nil {
		t.Fatal("response is not an OTLP protobuf response")
	}
	if len(f.bodies) != 1 || f.routes[0] != "/v1/traces" {
		t.Fatalf("forwarded %d chunks", len(f.bodies))
	}
	var sent struct {
		ResourceSpans []struct {
			Resource struct {
				Attributes []struct {
					Key   string            `json:"key"`
					Value map[string]string `json:"value"`
				} `json:"attributes"`
			} `json:"resource"`
			ScopeSpans []struct {
				Spans []map[string]any `json:"spans"`
			} `json:"scopeSpans"`
		} `json:"resourceSpans"`
	}
	if err := json.Unmarshal(f.bodies[0], &sent); err != nil {
		t.Fatal(err)
	}
	span := sent.ResourceSpans[0].ScopeSpans[0].Spans[1]
	if span["traceId"] != strings.Repeat("ab", 16) || span["spanId"] != "0000000000000001" || span["parentSpanId"] != "0000000000000000" {
		t.Fatalf("ids not hex: %v", span)
	}
	if span["kind"] != "SPAN_KIND_SERVER" || span["status"].(map[string]any)["code"] != "STATUS_CODE_ERROR" {
		t.Fatalf("kind/status not in the gateway's names: %v", span)
	}
	hostID := ""
	for _, attr := range sent.ResourceSpans[0].Resource.Attributes {
		if attr.Key == "host.id" {
			hostID = attr.Value["stringValue"]
		}
	}
	if hostID != "host-abc" {
		t.Fatal("host.id not added to the resource")
	}
}

func TestRelayAcceptsOTLPJSONAndGzip(t *testing.T) {
	f := &forwarded{}
	r := newRelay(f.forward, "h", false)
	body := `{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"py"}},{"key":"host.id","value":{"stringValue":"own-host"}}]},
		"scopeSpans":[{"spans":[{"traceId":"` + strings.Repeat("0f", 16) + `","spanId":"00000000000000aa","name":"GET /","kind":2,"startTimeUnixNano":"1","endTimeUnixNano":"2"}]}]}]}`
	var gz bytes.Buffer
	zw := gzip.NewWriter(&gz)
	zw.Write([]byte(body))
	zw.Close()
	w := postRelay(t, r, "/v1/traces", "application/json", gz.Bytes(), map[string]string{"Content-Encoding": "gzip"})
	if w.Code != http.StatusOK || w.Body.String() != "{}" {
		t.Fatalf("status %d body %q", w.Code, w.Body.String())
	}
	if !bytes.Contains(f.bodies[0], []byte(strings.Repeat("0f", 16))) || !bytes.Contains(f.bodies[0], []byte(`"00000000000000aa"`)) {
		t.Fatal("JSON ids changed")
	}
	if bytes.Contains(f.bodies[0], []byte(`"h"`)) || !bytes.Contains(f.bodies[0], []byte("own-host")) {
		t.Fatal("an existing host.id must be kept")
	}
}

func TestRelaySplitsToGatewayLimits(t *testing.T) {
	f := &forwarded{}
	r := newRelay(f.forward, "h", false)
	body, _ := proto.Marshal(traceRequest(450, 0))
	if w := postRelay(t, r, "/v1/traces", "application/x-protobuf", body, nil); w.Code != http.StatusOK {
		t.Fatalf("status %d", w.Code)
	}
	if len(f.bodies) != 3 {
		t.Fatalf("expected 3 chunks of at most 200 spans, got %d", len(f.bodies))
	}
	big := &forwarded{}
	r = newRelay(big.forward, "h", false)
	body, _ = proto.Marshal(traceRequest(40, 20*1024))
	if w := postRelay(t, r, "/v1/traces", "application/x-protobuf", body, nil); w.Code != http.StatusOK {
		t.Fatalf("status %d", w.Code)
	}
	for _, chunk := range big.bodies {
		if len(chunk) > relayChunkBytes {
			t.Fatalf("chunk of %d bytes exceeds the gateway body budget", len(chunk))
		}
	}
	if r.counts["forwarded"] != 40 {
		t.Fatalf("forwarded %v spans", r.counts["forwarded"])
	}
}

func TestRelayMapsGatewayFailuresForTheSDK(t *testing.T) {
	body, _ := proto.Marshal(traceRequest(3, 0))
	unavailable := &forwarded{fail: &gatewayError{Status: 503}}
	r := newRelay(unavailable.forward, "h", false)
	r.listening = true
	w := postRelay(t, r, "/v1/traces", "application/x-protobuf", body, nil)
	if w.Code != http.StatusServiceUnavailable || w.Header().Get("Retry-After") == "" {
		t.Fatalf("gateway outage must ask the SDK to retry: %d", w.Code)
	}
	if got := statusOf(t, r.samples(), "otlp_relay"); got != statusUnreachable {
		t.Fatalf("status %s", got)
	}
	forbidden := &forwarded{fail: &gatewayError{Status: 403}}
	r = newRelay(forbidden.forward, "h", false)
	r.listening = true
	postRelay(t, r, "/v1/traces", "application/x-protobuf", body, nil)
	if got := statusOf(t, r.samples(), "otlp_relay"); got != statusForbidden {
		t.Fatalf("an agent without the traces capability must report forbidden, got %s", got)
	}
	rejected := &forwarded{fail: &gatewayError{Status: 400}}
	r = newRelay(rejected.forward, "h", false)
	if w := postRelay(t, r, "/v1/traces", "application/x-protobuf", body, nil); w.Code != http.StatusOK || r.counts["rejected"] != 3 {
		t.Fatalf("a rejected batch must not be retried forever: %d %v", w.Code, r.counts)
	}
}

func TestRelayRejectsWhatIsNotOTLP(t *testing.T) {
	f := &forwarded{}
	r := newRelay(f.forward, "h", false)
	if w := postRelay(t, r, "/v1/traces", "text/plain", []byte("x"), nil); w.Code != http.StatusUnsupportedMediaType {
		t.Fatalf("content type %d", w.Code)
	}
	if w := postRelay(t, r, "/v1/metrics", "application/json", []byte("{}"), nil); w.Code != http.StatusNotFound {
		t.Fatalf("metrics are off by default: %d", w.Code)
	}
	if w := postRelay(t, r, "/v1/logs", "application/json", []byte("{}"), nil); w.Code != http.StatusNotFound {
		t.Fatalf("logs %d", w.Code)
	}
	if w := postRelay(t, r, "/v1/traces", "application/x-protobuf", []byte("not protobuf"), nil); w.Code != http.StatusBadRequest {
		t.Fatalf("garbage %d", w.Code)
	}
	if w := postRelay(t, r, "/v1/traces", "application/json", []byte(`{"resourceSpans":[{"scopeSpans":[{"spans":[{"traceId":"zz","spanId":"00"}]}]}]}`), nil); w.Code != http.StatusBadRequest {
		t.Fatalf("invalid ids %d", w.Code)
	}
	if w := postRelay(t, r, "/v1/traces", "application/json", bytes.Repeat([]byte(" "), relayBodyLimit+10), nil); w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized %d", w.Code)
	}
	req := httptest.NewRequest(http.MethodGet, "/v1/traces", nil)
	w := httptest.NewRecorder()
	r.ServeHTTP(w, req)
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET %d", w.Code)
	}
	if len(f.bodies) != 0 {
		t.Fatal("invalid requests were forwarded")
	}
	metrics := newRelay(f.forward, "h", true)
	if w := postRelay(t, metrics, "/v1/metrics", "application/json", []byte(`{"resourceMetrics":[{"scopeMetrics":[{"metrics":[{"name":"jvm.memory.used","gauge":{"dataPoints":[{"asDouble":1}]}}]}]}]}`), nil); w.Code != http.StatusOK || len(f.bodies) != 1 {
		t.Fatalf("metrics when enabled: %d", w.Code)
	}
}

func TestRelayListensOnLoopbackOnly(t *testing.T) {
	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := probe.Addr().(*net.TCPAddr).Port
	probe.Close()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	r := newRelay((&forwarded{}).forward, "h", false)
	if err := r.listen(ctx, port); err != nil {
		t.Fatal(err)
	}
	conn, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(port))
	if err != nil {
		t.Fatal("relay not reachable on loopback")
	}
	conn.Close()
	if addrs, _ := net.InterfaceAddrs(); len(addrs) > 0 {
		for _, addr := range addrs {
			ip, _, _ := net.ParseCIDR(addr.String())
			if ip == nil || ip.IsLoopback() || ip.To4() == nil {
				continue
			}
			if c, err := net.Dial("tcp", net.JoinHostPort(ip.String(), strconv.Itoa(port))); err == nil {
				c.Close()
				t.Fatalf("relay reachable on %s", ip)
			}
		}
	}
	busy := newRelay((&forwarded{}).forward, "h", false)
	if err := busy.listen(ctx, port); err == nil {
		t.Fatal("second relay bound the same port")
	}
	if got := statusOf(t, busy.samples(), "otlp_relay"); got != statusMisconfigured {
		t.Fatalf("unbound relay status %s", got)
	}
}

func TestRuntimeNames(t *testing.T) {
	for comm, want := range map[string]string{"java": "java", "python3": "python", "python3.12": "python", "gunicorn": "python",
		"uvicorn": "python", "javac": "", "pythonista": "", "bash": ""} {
		if got := runtimeOf(comm); got != want {
			t.Fatalf("%s: %q want %q", comm, got, want)
		}
	}
}

func browserRequest(service string, kinds ...tracepb.Span_SpanKind) []byte {
	spans := make([]*tracepb.Span, len(kinds))
	for i, kind := range kinds {
		spans[i] = &tracepb.Span{TraceId: bytes.Repeat([]byte{0x11}, 16), SpanId: []byte{0, 0, 0, 0, 0, 0, 0, byte(i + 1)}, Name: "GET /api/order",
			Kind: kind, StartTimeUnixNano: 1, EndTimeUnixNano: 2}
	}
	str := func(k, v string) *commonpb.KeyValue {
		return &commonpb.KeyValue{Key: k, Value: &commonpb.AnyValue{Value: &commonpb.AnyValue_StringValue{StringValue: v}}}
	}
	body, _ := proto.Marshal(&collectortrace.ExportTraceServiceRequest{ResourceSpans: []*tracepb.ResourceSpans{{
		Resource: &resourcepb.Resource{Attributes: []*commonpb.KeyValue{str("service.name", service), str("telemetry.sdk.language", "webjs"),
			str("cloud.resource_id", "arn:aws:lambda:us-east-1:1:function:payments"), str("host.id", "spoofed"), str("k8s.pod.uid", "x")}},
		ScopeSpans: []*tracepb.ScopeSpans{{Spans: spans}},
	}}})
	return body
}

func TestBrowserRouteAcceptsOnlyListedServicesAndClientSpans(t *testing.T) {
	f := &forwarded{}
	r := newRelay(f.forward, "agent-host", false)
	if w := postRelay(t, r, "/browser/v1/traces", "application/x-protobuf", browserRequest("shop-web", tracepb.Span_SPAN_KIND_CLIENT), nil); w.Code != http.StatusNotFound {
		t.Fatalf("browser route must be off unless configured: %d", w.Code)
	}
	r.browser = &browserRelayConfig{Enabled: true, Services: []string{"shop-web"}, SpansPerMinute: 600}
	w := postRelay(t, r, "/browser/v1/traces", "application/x-protobuf",
		browserRequest("shop-web", tracepb.Span_SPAN_KIND_CLIENT, tracepb.Span_SPAN_KIND_INTERNAL, tracepb.Span_SPAN_KIND_SERVER, tracepb.Span_SPAN_KIND_CONSUMER), nil)
	if w.Code != http.StatusOK || len(f.bodies) != 1 || f.routes[0] != "/v1/traces" {
		t.Fatalf("status %d, forwarded %d", w.Code, len(f.bodies))
	}
	sent := string(f.bodies[0])
	if strings.Count(sent, `"spanId"`) != 2 || strings.Contains(sent, "SPAN_KIND_SERVER") || strings.Contains(sent, "SPAN_KIND_CONSUMER") {
		t.Fatalf("server/consumer spans from a browser were forwarded: %s", sent)
	}
	for _, claim := range []string{"cloud.resource_id", "k8s.pod.uid", "spoofed", "agent-host"} {
		if strings.Contains(sent, claim) {
			t.Fatalf("browser resource kept %q", claim)
		}
	}
	if !strings.Contains(sent, "shop-web") || r.counts["rejected"] != 2 {
		t.Fatalf("service missing or rejections not counted: %v", r.counts)
	}
	f.bodies = nil
	if w := postRelay(t, r, "/browser/v1/traces", "application/x-protobuf", browserRequest("admin-api", tracepb.Span_SPAN_KIND_CLIENT), nil); w.Code != http.StatusOK || len(f.bodies) != 0 {
		t.Fatal("a service outside the allowlist was forwarded")
	}
}

func TestBrowserRouteIsRateAndSizeLimited(t *testing.T) {
	f := &forwarded{}
	r := newRelay(f.forward, "h", false)
	r.browser = &browserRelayConfig{Enabled: true, Services: []string{"shop-web"}, SpansPerMinute: 3}
	two := browserRequest("shop-web", tracepb.Span_SPAN_KIND_CLIENT, tracepb.Span_SPAN_KIND_CLIENT)
	if w := postRelay(t, r, "/browser/v1/traces", "application/x-protobuf", two, nil); w.Code != http.StatusOK {
		t.Fatalf("first batch %d", w.Code)
	}
	w := postRelay(t, r, "/browser/v1/traces", "application/x-protobuf", two, nil)
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" || len(f.bodies) != 1 {
		t.Fatalf("rate limit not applied: %d", w.Code)
	}
	r.browserRefill = r.browserRefill.Add(-time.Minute)
	if w := postRelay(t, r, "/browser/v1/traces", "application/x-protobuf", two, nil); w.Code != http.StatusOK {
		t.Fatalf("bucket did not refill: %d", w.Code)
	}
	many := make([]tracepb.Span_SpanKind, browserMaxSpansPerRequest+1)
	for i := range many {
		many[i] = tracepb.Span_SPAN_KIND_CLIENT
	}
	r.browser.SpansPerMinute = 6000
	if w := postRelay(t, r, "/browser/v1/traces", "application/x-protobuf", browserRequest("shop-web", many...), nil); w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized browser batch %d", w.Code)
	}
	if w := postRelay(t, r, "/browser/v1/traces", "application/json", bytes.Repeat([]byte(" "), browserBodyLimit+1), nil); w.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("browser body limit %d", w.Code)
	}
}

func TestBrowserRelayConfigurationIsValidated(t *testing.T) {
	for _, bad := range []*otlpRelayConfig{
		{Enabled: true, Browser: &browserRelayConfig{Enabled: true}},
		{Enabled: true, Browser: &browserRelayConfig{Enabled: true, Services: []string{"bad name"}}},
		{Enabled: true, Browser: &browserRelayConfig{Enabled: true, Services: []string{"web"}, SpansPerMinute: 10000}},
	} {
		if validateRelay(bad) == nil {
			t.Fatalf("accepted %+v", bad.Browser)
		}
	}
	good := &otlpRelayConfig{Enabled: true, Browser: &browserRelayConfig{Enabled: true, Services: []string{"shop-web"}}}
	if err := validateRelay(good); err != nil || good.Browser.SpansPerMinute != defaultBrowserSpansMinute {
		t.Fatalf("default rate not applied: %v", err)
	}
}
