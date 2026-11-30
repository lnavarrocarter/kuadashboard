package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func testConfig() config {
	return config{Name: "test host", IntervalSeconds: 30, MaxBufferedBatches: 3, MaxBufferedBytes: maxPayloadBytes}
}

func testDir(t *testing.T) string {
	t.Helper()
	dir := t.TempDir()
	protectTestDir(t, dir)
	return dir
}

func TestEndpointAndRedirectPolicy(t *testing.T) {
	for _, raw := range []string{
		"http://example.com/api/observability/otlp",
		"http://localhost/api/observability/otlp",
		"https://user:secret@example.com/api/observability/otlp",
		"https://example.com/api/observability/otlp?token=secret",
		"https://example.com/api/observability/otlp#secret",
		"https://example.com/other",
	} {
		if _, err := endpoint(raw); err == nil {
			t.Errorf("accepted unsafe endpoint %q", raw)
		}
	}
	for _, raw := range []string{"http://127.0.0.1:7190/api/observability/otlp", "http://[::1]:7190/api/observability/otlp", "https://example.com/api/observability/otlp"} {
		if _, err := endpoint(raw); err != nil {
			t.Fatal(err)
		}
	}
	var leaked bool
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		leaked = true
	}))
	defer target.Close()
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Location", target.URL)
		w.WriteHeader(307)
	}))
	defer redirect.Close()
	client, err := newClient(testConfig())
	if err != nil {
		t.Fatal(err)
	}
	defer client.CloseIdleConnections()
	tr := transport{client: client, endpoint: redirect.URL, token: strings.Repeat("x", 43)}
	if _, err := tr.post(t.Context(), "/v1/metrics", []byte("{}"), false); err == nil || leaked {
		t.Fatal("redirect followed or reported as successful")
	}
}

func TestEnrollmentAndIdentityPersistence(t *testing.T) {
	const secret = "abcdefghijklmnopqrstuvwxyz_0123456789-abcdefgh"
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/observability/otlp/enroll" || r.Header.Get("X-KUA-Enrollment-Token") != secret {
			t.Error("enrollment contract mismatch")
		}
		var body map[string]any
		json.NewDecoder(r.Body).Decode(&body)
		if body["contractVersion"] != float64(1) || body["capabilities"].([]any)[0] != "metrics" {
			t.Error("unexpected enrollment capabilities")
		}
		json.NewEncoder(w).Encode(map[string]any{"agentId": "test-agent", "token": secret, "contractVersion": 1})
	}))
	defer server.Close()
	dir := testDir(t)
	tokenFile := filepath.Join(dir, "enrollment")
	if err := os.WriteFile(tokenFile, []byte(secret), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := testConfig()
	cfg.Endpoint = server.URL + "/api/observability/otlp"
	if err := enroll(t.Context(), cfg, dir, tokenFile); err != nil {
		t.Fatal(err)
	}
	first, err := loadIdentity(dir)
	if err != nil {
		t.Fatal(err)
	}
	if err := enroll(t.Context(), cfg, dir, tokenFile); err == nil {
		t.Fatal("replaced existing identity")
	}
	second, err := loadIdentity(dir)
	if err != nil || first.HostID != second.HostID || first.Token != second.Token {
		t.Fatal("identity did not survive reload")
	}
}

func TestQueueCapacityRetentionAndRestart(t *testing.T) {
	dir := testDir(t)
	cfg := testConfig()
	var q queue
	now := time.Now().Truncate(time.Millisecond)
	for i := 0; i < 10; i++ {
		if err := q.push(cfg, now.Add(time.Duration(i)*time.Second), []byte(`{"resourceMetrics":[]}`)); err != nil {
			t.Fatal(err)
		}
	}
	if len(q.Batches) != 3 || q.Dropped != 7 {
		t.Fatal("queue count limit not applied")
	}
	if err := savePrivate(filepath.Join(dir, "queue.json"), q); err != nil {
		t.Fatal(err)
	}
	reloaded, discarded, err := loadQueue(dir, cfg, now.Add(10*time.Second))
	if err != nil || discarded != 0 || len(reloaded.Batches) != 3 || reloaded.Dropped != 7 {
		t.Fatal("restart lost buffered samples")
	}
	reloaded.trim(cfg, now.Add(25*time.Hour))
	if len(reloaded.Batches) != 0 || reloaded.Dropped != 10 {
		t.Fatal("old samples not expired")
	}
	large, _ := json.Marshal(strings.Repeat("x", maxPayloadBytes-10))
	for i := 0; i < 3; i++ {
		if err := reloaded.push(cfg, now, large); err != nil {
			t.Fatal(err)
		}
	}
	if len(reloaded.Batches) != 1 {
		t.Fatal("queue byte limit not applied")
	}
}

func TestOfflineReplayBackpressureAndRevocation(t *testing.T) {
	dir := testDir(t)
	cfg := testConfig()
	var mode, metrics, requests atomic.Int32
	mode.Store(503)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		requests.Add(1)
		if req.Header.Get("Authorization") != "Bearer "+strings.Repeat("t", 43) {
			t.Error("missing agent authentication")
		}
		status := int(mode.Load())
		if status != 200 {
			if status == 429 {
				w.Header().Set("Retry-After", "90")
			}
			w.WriteHeader(status)
			io.WriteString(w, `{"error":"secret-that-must-not-be-logged"}`)
			return
		}
		if strings.HasSuffix(req.URL.Path, "/metrics") {
			metrics.Add(1)
			io.WriteString(w, "{}")
		} else {
			io.WriteString(w, `{"status":"active","contractVersion":1}`)
		}
	}))
	defer server.Close()
	client, err := newClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer client.CloseIdleConnections()
	var log bytes.Buffer
	r := runner{cfg: cfg, dir: dir, id: identity{AgentID: "test-agent", HostID: "host", Token: strings.Repeat("t", 43)},
		log: &log, collect: func(context.Context, config) []sample {
			return []sample{{Name: "system.memory.usage", Unit: "By", Value: 12}}
		}, transport: &transport{client: client, endpoint: server.URL, token: strings.Repeat("t", 43)}}
	now := time.Now().Truncate(time.Millisecond)
	if err := r.cycle(t.Context(), now); err != nil || len(r.queue.Batches) != 1 || metrics.Load() != 0 {
		t.Fatal("offline sample not buffered")
	}
	mode.Store(429)
	if err := r.cycle(t.Context(), now.Add(30*time.Second)); err != nil || requests.Load() != 2 || len(r.queue.Batches) != 2 {
		t.Fatal("backoff did not preserve samples or attempt bounded retry")
	}
	mode.Store(200)
	if err := r.cycle(t.Context(), now.Add(60*time.Second)); err != nil || requests.Load() != 2 {
		t.Fatal("Retry-After was not honored")
	}
	if err := r.cycle(t.Context(), now.Add(121*time.Second)); err != nil || len(r.queue.Batches) != 0 || metrics.Load() != 3 {
		t.Fatal("recovery did not replay the retained bounded queue")
	}
	mode.Store(401)
	if err := r.cycle(t.Context(), now.Add(151*time.Second)); err == nil || !r.id.Disabled || len(r.queue.Batches) != 0 {
		t.Fatal("authorization failure did not stop sending and purge the queue")
	}
	id, err := loadIdentity(dir)
	if err != nil || !id.Disabled {
		t.Fatal("authorization stop was not durable")
	}
	if strings.Contains(log.String(), "secret-that") || strings.Contains(log.String(), r.id.Token) {
		t.Fatal("logs contain response bodies or credentials")
	}
	if err := runAgent(t.Context(), cfg, dir); !errors.Is(err, errOperatorAction) {
		t.Fatal("disabled identity restarted or was not marked for the operator")
	}
}

func TestCollectorOptInsAndBoundedPayload(t *testing.T) {
	cfg := testConfig()
	stateFilesystem = testDir(t)
	c := collector{}
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	samples := c.collect(ctx, cfg)
	hasMemory, hasSelf := false, false
	for _, s := range samples {
		hasMemory = hasMemory || s.Name == "system.memory.usage"
		hasSelf = hasSelf || s.Name == "kua.agent.memory.usage"
		if strings.Contains(s.Name, "process_sample") || s.Name == "system.service.count" {
			t.Fatal("disabled process/service collection ran")
		}
	}
	if !hasMemory || !hasSelf {
		t.Fatal("host/self measurements absent")
	}
	b, err := encodeMetrics(identity{HostID: "private-random-id"}, time.Now(), samples)
	if err != nil || len(b) > maxPayloadBytes {
		t.Fatal("unbounded sample")
	}
	for _, forbidden := range []string{"process.command", "process.executable", "cmdline", "environ", "mountpoint", "password", "Authorization"} {
		if bytes.Contains(b, []byte(forbidden)) {
			t.Fatalf("private field %s in sample", forbidden)
		}
	}
	pids, _, err := processIDs(ctx, 3)
	if err != nil || len(pids) > 3 {
		t.Fatal("process enumeration not bounded")
	}
}

func TestConfigurationRejectsUnsafeLimitsAndUnknownFields(t *testing.T) {
	dir := testDir(t)
	file := filepath.Join(dir, "config.json")
	for _, contents := range []string{
		`{"endpoint":"http://127.0.0.1:7190/api/observability/otlp","name":"host","intervalSeconds":1}`,
		`{"endpoint":"http://127.0.0.1:7190/api/observability/otlp","name":"host","maxBufferedBytes":999999999}`,
		`{"endpoint":"http://127.0.0.1:7190/api/observability/otlp","name":"host","collectEnvironment":true}`,
		`{"endpoint":"http://127.0.0.1:7190/api/observability/otlp","name":"host"} {}`,
	} {
		if err := os.WriteFile(file, []byte(contents), 0600); err != nil {
			t.Fatal(err)
		}
		if _, err := loadConfig(file); err == nil {
			t.Fatal("invalid configuration accepted")
		}
	}
}

func TestStateCannotBeUsedByTwoAgents(t *testing.T) {
	dir := testDir(t)
	lock, err := lockState(dir)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if second, err := lockState(dir); err == nil {
		second.Close()
		t.Fatal("two agents acquired the same state directory")
	}
}

func TestEphemeralAndInaccessibleProcessesRemainPartial(t *testing.T) {
	seen, unavailable, memory := summarizeProcesses(t.Context(), []int32{1, 2, 3}, func(_ context.Context, pid int32) (uint64, error) {
		if pid != 1 {
			return 0, errors.New("process exited or permission denied")
		}
		return 4096, nil
	})
	if seen != 1 || unavailable != 2 || memory != 4096 {
		t.Fatal("missing process evidence became zero-valued measurements")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	seen, unavailable, _ = summarizeProcesses(ctx, []int32{1, 2}, func(context.Context, int32) (uint64, error) {
		t.Fatal("sampled processes after cancellation")
		return 0, nil
	})
	if seen != 0 || unavailable != 2 {
		t.Fatal("canceled sample was not marked partial")
	}
}

func TestPartialMetricsAcknowledgmentDoesNotDiscardSamples(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasSuffix(req.URL.Path, "/heartbeat") {
			io.WriteString(w, `{"status":"active","contractVersion":1}`)
		} else {
			io.WriteString(w, `{"partialSuccess":{"rejectedDataPoints":"1","errorMessage":"private response"}}`)
		}
	}))
	defer server.Close()
	cfg := testConfig()
	client, err := newClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer client.CloseIdleConnections()
	var log bytes.Buffer
	r := runner{cfg: cfg, dir: testDir(t), id: identity{AgentID: "host", HostID: "host", Token: strings.Repeat("t", 43)},
		log: &log, collect: func(context.Context, config) []sample { return nil },
		transport: &transport{client: client, endpoint: server.URL}}
	err = r.cycle(t.Context(), time.Now())
	if err == nil || len(r.queue.Batches) != 1 || strings.Contains(err.Error()+log.String(), "private response") {
		t.Fatal("rejected metrics were discarded or private response was exposed")
	}
}

func TestRejectedBatchIsDroppedAndSendingContinues(t *testing.T) {
	dir := testDir(t)
	cfg := testConfig()
	var metrics, rejected atomic.Int32
	rejected.Store(1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if !strings.HasSuffix(req.URL.Path, "/metrics") {
			io.WriteString(w, `{"status":"active","contractVersion":1}`)
			return
		}
		if rejected.Add(-1) >= 0 {
			w.WriteHeader(http.StatusBadRequest)
			io.WriteString(w, `{"error":"INVALID_ATTRIBUTES"}`)
			return
		}
		metrics.Add(1)
		io.WriteString(w, "{}")
	}))
	defer server.Close()
	client, err := newClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer client.CloseIdleConnections()
	var log bytes.Buffer
	token := strings.Repeat("t", 43)
	r := runner{cfg: cfg, dir: dir, id: identity{AgentID: "test-agent", HostID: "host", Token: token}, log: &log,
		collect: func(context.Context, config) []sample {
			return []sample{{Name: "system.memory.usage", Unit: "By", Value: 1}}
		},
		transport: &transport{client: client, endpoint: server.URL, token: token}}
	now := time.Now().Truncate(time.Millisecond)
	// Two buffered batches: the gateway rejects the first, the second must still be sent.
	if err := r.queue.push(cfg, now.Add(-time.Second), []byte(`{"resourceMetrics":[]}`)); err != nil {
		t.Fatal(err)
	}
	if err := r.cycle(t.Context(), now); err != nil {
		t.Fatalf("a rejected batch stopped the agent: %v", err)
	}
	if len(r.queue.Batches) != 0 || r.queue.Dropped != 1 || metrics.Load() != 1 {
		t.Fatalf("rejected batch not dropped or later batch not sent: queued=%d dropped=%d sent=%d", len(r.queue.Batches), r.queue.Dropped, metrics.Load())
	}
	if !strings.Contains(log.String(), "HTTP 400") || strings.Contains(log.String(), "INVALID_ATTRIBUTES") {
		t.Fatal("rejection not logged, or gateway response body logged")
	}
	reloaded, _, err := loadQueue(dir, cfg, now)
	if err != nil || len(reloaded.Batches) != 0 || reloaded.Dropped != 1 {
		t.Fatal("dropped batch was not persisted")
	}
}

func TestBatchesFromAFutureClockAreDroppedInsteadOfBlockingStart(t *testing.T) {
	dir := testDir(t)
	cfg := testConfig()
	now := time.Now().Truncate(time.Millisecond)
	q := queue{Batches: []batch{
		{At: now.Add(-time.Minute).UnixMilli(), Payload: json.RawMessage(`{"resourceMetrics":[]}`)},
		{At: now.Add(3 * time.Hour).UnixMilli(), Payload: json.RawMessage(`{"resourceMetrics":[]}`)},
		{At: now.Add(-2 * time.Minute).UnixMilli(), Payload: json.RawMessage(`{"resourceMetrics":[]}`)},
		{At: now.Add(-30 * time.Second).UnixMilli(), Payload: json.RawMessage(`{"resourceMetrics":[]}`)},
	}, Dropped: 2}
	if err := savePrivate(filepath.Join(dir, "queue.json"), q); err != nil {
		t.Fatal(err)
	}
	loaded, discarded, err := loadQueue(dir, cfg, now)
	if err != nil || discarded != 1 || loaded.Dropped != 3 || len(loaded.Batches) != 3 {
		t.Fatalf("future batch blocked start or was not counted: err=%v discarded=%d dropped=%d kept=%d", err, discarded, loaded.Dropped, len(loaded.Batches))
	}
	for i := 1; i < len(loaded.Batches); i++ {
		if loaded.Batches[i].At < loaded.Batches[i-1].At {
			t.Fatal("kept batches are not in replay order")
		}
	}
}

func TestOperatorStopsAreDistinguishedFromRetryableFailures(t *testing.T) {
	for _, tc := range []struct {
		status   int
		operator bool
	}{{401, true}, {403, true}, {404, true}, {409, true}, {429, false}, {503, false}} {
		r := runner{dir: testDir(t), log: io.Discard}
		err := r.handleError(&gatewayError{Status: tc.status}, time.Now())
		if got := errors.Is(err, errOperatorAction); got != tc.operator {
			t.Fatalf("HTTP %d: operator stop = %v, want %v (err=%v)", tc.status, got, tc.operator, err)
		}
	}
	for _, status := range []int{400, 413, 422} {
		if !(&gatewayError{Status: status}).rejectsBatch() {
			t.Fatalf("HTTP %d does not drop the rejected batch", status)
		}
	}
	if (&gatewayError{Status: 401}).rejectsBatch() || (&gatewayError{Status: 409}).rejectsBatch() {
		t.Fatal("authorization or contract failures must not be treated as one bad batch")
	}
}

func TestCheckDoesNotCreateTheStateDirectory(t *testing.T) {
	dir := testDir(t)
	configFile := filepath.Join(dir, "config.json")
	if err := os.WriteFile(configFile, []byte(`{"endpoint":"http://127.0.0.1:7190/api/observability/otlp","name":"check host"}`), 0600); err != nil {
		t.Fatal(err)
	}
	missing := filepath.Join(dir, "never-created")
	if err := execute(t.Context(), []string{"check", "-config", configFile, "-state-dir", missing}); err == nil {
		t.Fatal("check accepted a state directory that does not exist")
	}
	if _, err := os.Lstat(missing); !os.IsNotExist(err) {
		t.Fatal("check created the state directory")
	}
}
