package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestLocalDatabasesOnlyListThisHostWithoutSecrets(t *testing.T) {
	got := localDatabases([]databaseConfig{
		{Name: "orders", Engine: "postgresql", Socket: "/run/postgresql", User: "kua", PasswordFile: "/etc/kua/pw"},
		{Name: "shop", Engine: "mysql", Host: "127.0.0.1", Port: 3307},
		{Name: "local-name", Engine: "mysql", Host: "localhost"},
		{Name: "remote", Engine: "postgresql", Host: "db.internal", Port: 5432},
		{Name: "bad name!", Engine: "mysql"},
	})
	want := []heartbeatDatabase{{"postgresql", 5432, "orders"}, {"mysql", 3307, "shop"}, {"mysql", 3306, "local-name"}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("local databases = %#v, want %#v", got, want)
	}
}

func TestHostAddressesKeepReachableUnicastOnly(t *testing.T) {
	ifaces := []net.Interface{
		{Index: 1, Name: "lo", Flags: net.FlagUp | net.FlagLoopback},
		{Index: 2, Name: "eth0", Flags: net.FlagUp},
		{Index: 3, Name: "eth1", Flags: 0},
		{Index: 4, Name: "broken", Flags: net.FlagUp},
	}
	addrs := map[string][]net.Addr{
		"lo":   {&net.IPNet{IP: net.ParseIP("127.0.0.1")}},
		"eth0": {&net.IPNet{IP: net.ParseIP("10.0.3.14")}, &net.IPNet{IP: net.ParseIP("fe80::1")}, &net.IPNet{IP: net.ParseIP("2001:db8::14")}, &net.IPAddr{IP: net.ParseIP("10.0.3.14")}},
		"eth1": {&net.IPNet{IP: net.ParseIP("10.9.9.9")}},
	}
	got := hostAddresses(func() ([]net.Interface, error) { return ifaces, nil }, func(i net.Interface) ([]net.Addr, error) {
		if i.Name == "broken" {
			return nil, errors.New("no addresses")
		}
		return addrs[i.Name], nil
	})
	if want := []string{"10.0.3.14", "2001:db8::14"}; !reflect.DeepEqual(got, want) {
		t.Fatalf("addresses = %v, want %v", got, want)
	}
	if got := hostAddresses(func() ([]net.Interface, error) { return nil, errors.New("denied") }, nil); len(got) != 0 {
		t.Fatalf("an unreadable interface list must give no addresses, got %v", got)
	}
}

func TestHeartbeatCarriesAddressesAndLocalDatabases(t *testing.T) {
	var body []byte
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if !strings.HasSuffix(req.URL.Path, "/heartbeat") {
			io.WriteString(w, `{}`)
			return
		}
		body, _ = io.ReadAll(req.Body)
		io.WriteString(w, `{"status":"active","contractVersion":1}`)
	}))
	defer server.Close()
	cfg := testConfig()
	cfg.Integrations.Databases = []databaseConfig{{Name: "orders", Engine: "postgresql", Socket: "/run/postgresql", User: "kua", PasswordFile: "/etc/kua/secret-pw"}}
	client, err := newClient(cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer client.CloseIdleConnections()
	r := runner{cfg: cfg, dir: testDir(t), id: identity{AgentID: "host", HostID: "host", Token: strings.Repeat("t", 43)},
		log: io.Discard, collect: func(context.Context, config) []sample { return nil },
		transport: &transport{client: client, endpoint: server.URL}, hostAddresses: func() []string { return []string{"10.0.3.14"} }}
	if err := r.cycle(t.Context(), time.Now()); err != nil {
		t.Fatal(err)
	}
	var sent struct {
		Addresses []string            `json:"addresses"`
		Databases []heartbeatDatabase `json:"databases"`
	}
	if err := json.Unmarshal(body, &sent); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(sent.Addresses, []string{"10.0.3.14"}) || !reflect.DeepEqual(sent.Databases, []heartbeatDatabase{{"postgresql", 5432, "orders"}}) {
		t.Fatalf("heartbeat = %s", body)
	}
	if strings.Contains(string(body), "secret-pw") || strings.Contains(string(body), "kua\"") || strings.Contains(string(body), "/run/postgresql") {
		t.Fatalf("heartbeat leaked configuration: %s", body)
	}
}
