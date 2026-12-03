package main

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const stubStatusPage = "Active connections: 291 \nserver accepts handled requests\n 16630948 16630947 31070465 \nReading: 6 Writing: 179 Waiting: 106 \n"

func statusOf(t *testing.T, samples []sample, integration string) string {
	t.Helper()
	for _, s := range samples {
		if s.Name == "kua.integration.status" && s.Attributes["kua.integration"] == integration {
			return s.Attributes["status"]
		}
	}
	t.Fatalf("no status sample for %s", integration)
	return ""
}

func TestStubStatusParsing(t *testing.T) {
	s, err := parseStubStatus(stubStatusPage)
	if err != nil || s.active != 291 || s.accepted != 16630948 || s.handled != 16630947 || s.requests != 31070465 ||
		s.reading != 6 || s.writing != 179 || s.waiting != 106 {
		t.Fatalf("parsed %+v, %v", s, err)
	}
	if _, err := parseStubStatus(strings.ReplaceAll(stubStatusPage, "\n", "\r\n")); err != nil {
		t.Fatal("CRLF output rejected")
	}
	for _, bad := range []string{"", "<html>404</html>", strings.Replace(stubStatusPage, "Waiting:", "Idle:", 1),
		strings.Replace(stubStatusPage, "31070465", "-1", 1), "Active connections: x\na\nb\nc"} {
		if _, err := parseStubStatus(bad); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
}

func TestNginxCoverageStatuses(t *testing.T) {
	cases := []struct {
		name    string
		handler http.HandlerFunc
		want    string
	}{
		{"ok", func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, stubStatusPage) }, statusOK},
		{"denied", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusForbidden) }, statusForbidden},
		{"wrong path", func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNotFound) }, statusMisconfigured},
		{"not stub_status", func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "<html>welcome to nginx</html>") }, statusMisconfigured},
		{"oversized", func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, strings.Repeat("x", 5000)) }, statusMisconfigured},
	}
	for _, tc := range cases {
		server := httptest.NewServer(tc.handler)
		samples := collectIntegrations(t.Context(), integrationsConfig{Nginx: &nginxConfig{Enabled: true, StatusURL: server.URL + "/nginx_status"}})
		server.Close()
		if got := statusOf(t, samples, "nginx"); got != tc.want {
			t.Fatalf("%s: status %s, want %s", tc.name, got, tc.want)
		}
		encoded, _ := json.Marshal(samples)
		if strings.Contains(string(encoded), "127.0.0.1") || strings.Contains(string(encoded), "nginx_status") {
			t.Fatalf("%s: endpoint leaked into samples", tc.name)
		}
		if tc.want == statusOK {
			if len(samples) != 8 {
				t.Fatalf("expected 7 nginx samples and a status, got %d", len(samples))
			}
		} else if len(samples) != 1 {
			t.Fatalf("%s: metrics emitted without a usable status page", tc.name)
		}
	}
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	if got := statusOf(t, collectIntegrations(t.Context(), integrationsConfig{Nginx: &nginxConfig{Enabled: true, StatusURL: closed.URL}}), "nginx"); got != statusUnreachable {
		t.Fatalf("closed port status %s", got)
	}
	hit := false
	target := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hit = true }))
	defer target.Close()
	redirect := httptest.NewServer(http.RedirectHandler(target.URL, http.StatusFound))
	defer redirect.Close()
	collectIntegrations(t.Context(), integrationsConfig{Nginx: &nginxConfig{Enabled: true, StatusURL: redirect.URL}})
	if hit {
		t.Fatal("nginx integration followed a redirect")
	}
}

func TestIntegrationsAreIndependentAndOptIn(t *testing.T) {
	if got := collectIntegrations(t.Context(), integrationsConfig{}); len(got) != 0 {
		t.Fatal("disabled integrations produced samples")
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, stubStatusPage) }))
	defer server.Close()
	samples := collectIntegrations(t.Context(), integrationsConfig{
		Nginx:  &nginxConfig{Enabled: true, StatusURL: server.URL},
		Docker: &dockerConfig{Enabled: true, Socket: filepath.Join(t.TempDir(), "missing.sock"), MaxContainers: 5},
		IIS:    &iisConfig{Enabled: false},
	})
	if statusOf(t, samples, "nginx") != statusOK {
		t.Fatal("a failing integration affected another one")
	}
	for _, s := range samples {
		if s.Name == "kua.integration.status" && s.Attributes["kua.integration"] == "iis" {
			t.Fatal("disabled integration reported")
		}
	}
}

func TestIntegrationConfigurationIsValidated(t *testing.T) {
	dir := testDir(t)
	write := func(body string) string {
		file := filepath.Join(dir, "config.json")
		if err := os.WriteFile(file, []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
		return file
	}
	base := `{"endpoint":"http://127.0.0.1:7190/api/observability/otlp","name":"h","integrations":%s}`
	good := write(strings.Replace(base, "%s", `{"docker":{"enabled":true},"nginx":{"enabled":true,"statusUrl":"http://127.0.0.1/nginx_status"},"iis":{"enabled":false}}`, 1))
	c, err := loadConfig(good)
	if err != nil || c.Integrations.Docker.Socket != defaultDockerSocket || c.Integrations.Docker.MaxContainers != defaultMaxContainers {
		t.Fatalf("valid integrations rejected or defaults missing: %v", err)
	}
	for _, bad := range []string{
		`{"docker":{"enabled":true,"socket":"docker.sock"}}`,
		`{"docker":{"enabled":true,"maxContainers":500}}`,
		`{"nginx":{"enabled":true,"statusUrl":"http://user:secret@127.0.0.1/nginx_status"}}`,
		`{"nginx":{"enabled":true,"statusUrl":"ftp://127.0.0.1/status"}}`,
		`{"nginx":{"enabled":true}}`,
		`{"redis":{"enabled":true}}`,
		`{"docker":{"enabled":true,"privileged":true}}`,
	} {
		if _, err := loadConfig(write(strings.Replace(base, "%s", bad, 1))); err == nil {
			t.Fatalf("accepted %s", bad)
		}
	}
}

func TestContainerSamplesExcludePageCacheAndPrivateFields(t *testing.T) {
	var stats dockerStats
	json.Unmarshal([]byte(`{"cpu_stats":{"cpu_usage":{"total_usage":2500000000}},
		"memory_stats":{"usage":300,"limit":1000,"stats":{"inactive_file":100}},
		"networks":{"eth0":{"rx_bytes":10,"tx_bytes":20},"eth1":{"rx_bytes":1,"tx_bytes":2}}}`), &stats)
	samples := containerSamples("web", "0123456789ab", stats)
	values := map[string]float64{}
	for _, s := range samples {
		key := s.Name + s.Attributes["network.io.direction"]
		values[key] = s.Value
		for attr := range s.Attributes {
			if attr != "container.name" && attr != "container.id" && attr != "network.io.direction" {
				t.Fatalf("unexpected attribute %s", attr)
			}
		}
	}
	if values["container.cpu.time"] != 2.5 || values["container.memory.usage"] != 200 || values["container.memory.limit"] != 1000 ||
		values["container.network.io"+"receive"] != 11 || values["container.network.io"+"transmit"] != 22 {
		t.Fatalf("unexpected values %v", values)
	}
	for _, c := range []dockerContainer{{ID: "short", Names: []string{"/a"}}, {ID: strings.Repeat("Z", 64), Names: []string{"/a"}},
		{ID: strings.Repeat("a", 64), Names: []string{"/bad name"}}, {ID: strings.Repeat("a", 64)}} {
		if _, _, ok := containerIdentity(c); ok {
			t.Fatalf("accepted identity %+v", c)
		}
	}
}

// #376: a failing integration says what is missing through its status, never by
// writing its socket path, status URL or anything it read to the agent's log.
func TestFailingIntegrationsWriteNothingSensitiveToTheLog(t *testing.T) {
	dir := testDir(t)
	socket := filepath.Join(dir, "private-docker-path.sock")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if strings.HasSuffix(req.URL.Path, "/heartbeat") {
			io.WriteString(w, `{"status":"active","contractVersion":1}`)
			return
		}
		io.WriteString(w, `{}`)
	}))
	defer server.Close()
	cfg := testConfig()
	cfg.Integrations = integrationsConfig{
		Docker: &dockerConfig{Enabled: true, Socket: socket},
		Nginx:  &nginxConfig{Enabled: true, StatusURL: "http://127.0.0.1:1/secret-status-path"},
	}
	client, err := newClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer client.CloseIdleConnections()
	var log bytes.Buffer
	var samples []sample
	r := runner{cfg: cfg, dir: dir, id: identity{AgentID: "host", HostID: "host", Token: strings.Repeat("t", 43)}, log: &log,
		collect: func(ctx context.Context, c config) []sample {
			samples = collectIntegrations(ctx, c.Integrations)
			return samples
		},
		transport: &transport{client: client, endpoint: server.URL}, hostAddresses: func() []string { return nil }}
	if err := r.cycle(t.Context(), time.Now()); err != nil {
		t.Fatal(err)
	}
	statuses := map[string]string{}
	for _, s := range samples {
		if s.Name == "kua.integration.status" {
			statuses[s.Attributes["kua.integration"]] = s.Attributes["status"]
		}
	}
	if statuses["docker"] == statusOK || statuses["nginx"] == statusOK || len(statuses) != 2 {
		t.Fatalf("failing integrations must report their status, got %v", statuses)
	}
	encoded, _ := json.Marshal(samples)
	for _, private := range []string{"private-docker-path", "secret-status-path", dir} {
		if strings.Contains(log.String(), private) || strings.Contains(string(encoded), private) {
			t.Fatalf("%q leaked: log=%q samples=%s", private, log.String(), encoded)
		}
	}
}
