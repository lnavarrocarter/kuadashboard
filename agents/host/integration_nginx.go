package main

import (
	"context"
	"crypto/tls"
	"errors"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
)

// collectNginx reads the stub_status page the operator exposes (for example
// `location = /nginx_status { stub_status; allow 127.0.0.1; deny all; }`).
// The URL is never logged nor sent: only the metrics and a coverage status.
func collectNginx(ctx context.Context, c nginxConfig) integrationResult {
	u, err := statusURL(c.StatusURL)
	if err != nil {
		return integrationResult{status: statusMisconfigured}
	}
	client := &http.Client{
		Timeout: integrationTimeout,
		Transport: &http.Transport{
			Proxy:                  nil,
			TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12},
			DialContext:            (&net.Dialer{Timeout: integrationTimeout}).DialContext,
			MaxResponseHeaderBytes: 16 * 1024,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirect") },
	}
	defer client.CloseIdleConnections()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return integrationResult{status: statusMisconfigured}
	}
	res, err := client.Do(req)
	if err != nil {
		return integrationResult{status: statusUnreachable}
	}
	defer res.Body.Close()
	switch {
	case res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden:
		return integrationResult{status: statusForbidden}
	case res.StatusCode != http.StatusOK:
		return integrationResult{status: statusMisconfigured}
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 4096+1))
	if err != nil || len(body) > 4096 {
		return integrationResult{status: statusMisconfigured}
	}
	s, err := parseStubStatus(string(body))
	if err != nil {
		return integrationResult{status: statusMisconfigured}
	}
	samples := []sample{
		{Name: "nginx.connections_accepted", Unit: "{connection}", Value: s.accepted},
		{Name: "nginx.connections_handled", Unit: "{connection}", Value: s.handled},
		{Name: "nginx.requests", Unit: "{request}", Value: s.requests},
	}
	for state, value := range map[string]float64{"active": s.active, "reading": s.reading, "writing": s.writing, "waiting": s.waiting} {
		samples = append(samples, sample{Name: "nginx.connections_current", Unit: "{connection}", Value: value,
			Attributes: map[string]string{"state": state}})
	}
	return integrationResult{status: statusOK, samples: samples}
}

type stubStatus struct {
	active, accepted, handled, requests, reading, writing, waiting float64
}

// parseStubStatus parses ngx_http_stub_status_module output:
//
//	Active connections: 291
//	server accepts handled requests
//	 16630948 16630948 31070465
//	Reading: 6 Writing: 179 Waiting: 106
func parseStubStatus(text string) (stubStatus, error) {
	var s stubStatus
	bad := errors.New("unrecognized stub_status output")
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	if len(lines) < 4 {
		return s, bad
	}
	number := func(v string) (float64, bool) {
		n, err := strconv.ParseUint(v, 10, 64)
		return float64(n), err == nil
	}
	active := strings.TrimPrefix(strings.TrimSpace(lines[0]), "Active connections:")
	if active == strings.TrimSpace(lines[0]) {
		return s, bad
	}
	var ok bool
	if s.active, ok = number(strings.TrimSpace(active)); !ok {
		return s, bad
	}
	if strings.TrimSpace(lines[1]) != "server accepts handled requests" {
		return s, bad
	}
	counts := strings.Fields(lines[2])
	if len(counts) != 3 {
		return s, bad
	}
	for i, target := range []*float64{&s.accepted, &s.handled, &s.requests} {
		if *target, ok = number(counts[i]); !ok {
			return s, bad
		}
	}
	fields := strings.Fields(lines[3])
	if len(fields) != 6 || fields[0] != "Reading:" || fields[2] != "Writing:" || fields[4] != "Waiting:" {
		return s, bad
	}
	for i, target := range []*float64{&s.reading, &s.writing, &s.waiting} {
		if *target, ok = number(fields[2*i+1]); !ok {
			return s, bad
		}
	}
	return s, nil
}
