package main

import (
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func protectTestDir(t *testing.T, dir string) {
	t.Helper()
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
}

func TestPrivateFilesRejectWorldReadableAndSymlinks(t *testing.T) {
	dir := testDir(t)
	file := filepath.Join(dir, "secret")
	os.WriteFile(file, []byte("secret"), 0644)
	if _, err := readPrivate(file, 100); err == nil {
		t.Fatal("world-readable credential accepted")
	}
	os.Chmod(file, 0600)
	link := filepath.Join(dir, "link")
	os.Symlink(file, link)
	if _, err := readPrivate(link, 100); err == nil {
		t.Fatal("symlink credential accepted")
	}
	os.WriteFile(filepath.Join(dir, "queue.json"), []byte("{"), 0600)
	if _, _, err := loadQueue(dir, testConfig(), time.Now()); err == nil {
		t.Fatal("corrupt queue silently discarded")
	}
}

func TestServiceInventoryIsBoundedAndDropsNames(t *testing.T) {
	rows := strings.Repeat("private.service loaded active running private description\n", 600)
	counts, limited, err := parseServices(rows)
	if err != nil || !limited || counts["running"] != 512 {
		t.Fatal("service inventory not bounded")
	}
	if _, _, err := parseServices("private.service missing-fields"); err == nil {
		t.Fatal("incomplete service output reported as healthy zero counts")
	}
	out := boundedOutput{}
	if _, err := out.Write(make([]byte, 65537)); err == nil || len(out.data) > 65536 {
		t.Fatal("service output buffer not bounded")
	}
}

func TestKernelThreadParsing(t *testing.T) {
	cases := []struct {
		stat           string
		kthread, valid bool
	}{
		{"2 (kthreadd) S 0 0 0 0 -1 2129984 0 0 0 0 0 0", true, true},
		{"1234 (my (odd) proc) S 1 1234 1234 0 -1 4194560 120 0 0 0", false, true},
		{"77 (bash) S 1 77 77 34816 77", false, false},
		{"garbage", false, false},
	}
	for _, tc := range cases {
		kthread, ok := kernelThread(tc.stat)
		if kthread != tc.kthread || ok != tc.valid {
			t.Fatalf("%q: got kthread=%v ok=%v", tc.stat, kthread, ok)
		}
	}
}

func TestProcessSampleSkipsKernelThreads(t *testing.T) {
	pids, limited, err := processIDs(t.Context(), maxProcessScan)
	if err != nil {
		t.Fatal(err)
	}
	self := int32(os.Getpid())
	foundSelf := false
	for _, pid := range pids {
		if pid == 2 {
			t.Fatal("kthreadd (PID 2) is in the process sample")
		}
		foundSelf = foundSelf || pid == self
	}
	if !limited && !foundSelf {
		t.Fatal("the test process is missing from a complete process sample")
	}
}

func TestUptimeComesFromProcUptime(t *testing.T) {
	if got, err := parseUptime("144.21 287.03\n"); err != nil || got != 144.21 {
		t.Fatalf("got %v, %v", got, err)
	}
	for _, bad := range []string{"", "abc 1", "-5 1", "NaN 1"} {
		if _, err := parseUptime(bad); err == nil {
			t.Fatalf("accepted %q", bad)
		}
	}
	if _, err := systemUptime(t.Context()); err != nil {
		t.Fatal(err)
	}
}

// fakeDocker serves the Docker Engine API over a Unix socket.
func fakeDocker(t *testing.T, handler http.Handler) string {
	t.Helper()
	socket := filepath.Join(t.TempDir(), "docker.sock")
	listener, err := net.Listen("unix", socket)
	if err != nil {
		t.Fatal(err)
	}
	server := &httptest.Server{Listener: listener, Config: &http.Server{Handler: handler}}
	server.Start()
	t.Cleanup(server.Close)
	return socket
}

func TestDockerIntegrationOverUnixSocket(t *testing.T) {
	id := func(c byte) string { return strings.Repeat(string(c), 64) }
	var mu sync.Mutex
	var methods []string
	socket := fakeDocker(t, http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		mu.Lock()
		methods = append(methods, req.Method)
		mu.Unlock()
		switch {
		case req.URL.Path == "/containers/json":
			io.WriteString(w, `[{"Id":"`+id('a')+`","Names":["/web"],"State":"running","Image":"secret/image:tag","Labels":{"token":"x"}},
				{"Id":"`+id('b')+`","Names":["/worker"],"State":"running"},
				{"Id":"`+id('c')+`","Names":["/old"],"State":"exited"},
				{"Id":"`+id('d')+`","Names":["/broken"],"State":"running"}]`)
		case strings.Contains(req.URL.Path, id('d')):
			w.WriteHeader(http.StatusInternalServerError)
		case strings.HasSuffix(req.URL.Path, "/stats"):
			if req.URL.Query().Get("stream") != "false" {
				t.Error("stats must not stream")
			}
			io.WriteString(w, `{"cpu_stats":{"cpu_usage":{"total_usage":1000000000}},"memory_stats":{"usage":2048,"limit":4096,"stats":{"inactive_file":1024}},"networks":{"eth0":{"rx_bytes":5,"tx_bytes":6}}}`)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	samples := collectIntegrations(t.Context(), integrationsConfig{Docker: &dockerConfig{Enabled: true, Socket: socket, MaxContainers: 10}})
	if got := statusOf(t, samples, "docker"); got != statusPartial {
		t.Fatalf("a failed stats read must make coverage partial, got %s", got)
	}
	names, counts := map[string]bool{}, map[string]float64{}
	for _, s := range samples {
		if s.Name == "kua.docker.containers" {
			counts[s.Attributes["status"]] = s.Value
		}
		if s.Attributes["container.name"] != "" {
			names[s.Attributes["container.name"]] = true
		}
	}
	if counts["running"] != 3 || counts["exited"] != 1 || !names["web"] || !names["worker"] || names["old"] || names["broken"] {
		t.Fatalf("counts %v names %v", counts, names)
	}
	encoded, _ := json.Marshal(samples)
	for _, private := range []string{"secret/image", "token", socket} {
		if strings.Contains(string(encoded), private) {
			t.Fatalf("%q leaked into samples", private)
		}
	}
	for _, m := range methods {
		if m != http.MethodGet {
			t.Fatalf("docker integration sent %s", m)
		}
	}
	limited := collectIntegrations(t.Context(), integrationsConfig{Docker: &dockerConfig{Enabled: true, Socket: socket, MaxContainers: 1}})
	if statusOf(t, limited, "docker") != statusPartial {
		t.Fatal("container limit not reported as partial coverage")
	}
}

func TestDockerSocketPermissionAndAbsence(t *testing.T) {
	missing := collectIntegrations(t.Context(), integrationsConfig{Docker: &dockerConfig{Enabled: true, Socket: filepath.Join(t.TempDir(), "none.sock"), MaxContainers: 5}})
	if got := statusOf(t, missing, "docker"); got != statusNotInstalled {
		t.Fatalf("missing socket status %s", got)
	}
	if os.Geteuid() == 0 {
		t.Skip("root bypasses socket permissions")
	}
	socket := fakeDocker(t, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { io.WriteString(w, "[]") }))
	if err := os.Chmod(socket, 0); err != nil {
		t.Fatal(err)
	}
	denied := collectIntegrations(t.Context(), integrationsConfig{Docker: &dockerConfig{Enabled: true, Socket: socket, MaxContainers: 5}})
	if got := statusOf(t, denied, "docker"); got != statusForbidden {
		t.Fatalf("permission-denied socket status %s", got)
	}
}

func TestIISIsUnsupportedOnLinux(t *testing.T) {
	if got := statusOf(t, collectIntegrations(t.Context(), integrationsConfig{IIS: &iisConfig{Enabled: true}}), "iis"); got != statusUnsupported {
		t.Fatalf("status %s", got)
	}
}
