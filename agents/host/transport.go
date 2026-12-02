package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type gatewayError struct {
	Status int
	Retry  time.Duration
}

func (e *gatewayError) Error() string { return fmt.Sprintf("gateway HTTP %d", e.Status) }
func (e *gatewayError) permanent() bool {
	return e.Status >= 300 && e.Status < 500 && e.Status != 429 && e.Status != 408
}

// rejectsBatch: the gateway refused this payload itself (invalid, too large or
// unprocessable). Retrying it can never succeed, so only that batch is dropped.
func (e *gatewayError) rejectsBatch() bool {
	return e.Status == 400 || e.Status == 413 || e.Status == 422
}

// errOperatorAction marks a stop that a restart cannot fix (revoked or disabled
// identity, incompatible contract). Services must not restart in a loop on it.
var errOperatorAction = errors.New("operator action required")

type transport struct {
	client   *http.Client
	endpoint string
	token    string
}

func (t *transport) post(ctx context.Context, route string, payload []byte, enrollment bool) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, t.endpoint+route, bytes.NewReader(payload))
	if err != nil {
		return nil, errors.New("cannot construct gateway request")
	}
	req.Header.Set("Content-Type", "application/json")
	if enrollment {
		req.Header.Set("X-KUA-Enrollment-Token", t.token)
	} else {
		req.Header.Set("Authorization", "Bearer "+t.token)
	}
	res, err := t.client.Do(req)
	if err != nil {
		// Network/TLS errors can include URLs; neither credentials nor response bodies are logged.
		return nil, errors.New("gateway transport unavailable (network, TLS or forbidden redirect)")
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		retry := time.Duration(0)
		if seconds, err := strconv.Atoi(res.Header.Get("Retry-After")); err == nil && seconds > 0 {
			retry = time.Duration(min(seconds, 300)) * time.Second
		} else if at, err := http.ParseTime(res.Header.Get("Retry-After")); err == nil {
			retry = min(max(time.Until(at), 0), 5*time.Minute)
		}
		return nil, &gatewayError{Status: res.StatusCode, Retry: retry}
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, 64*1024+1))
	if err != nil || len(body) > 64*1024 {
		return nil, errors.New("gateway response exceeds limit or cannot be read")
	}
	return body, nil
}

func enroll(ctx context.Context, c config, dir, tokenFile string) error {
	lock, err := lockState(dir)
	if err != nil {
		return err
	}
	defer lock.Close()
	u, err := endpoint(c.Endpoint)
	if err != nil {
		return err
	}
	if !isLoopback(u) {
		return errors.New("enrollment must run on the gateway host using its numeric loopback URL")
	}
	file := filepath.Join(dir, "identity.json")
	if _, err := os.Lstat(file); !os.IsNotExist(err) {
		return errors.New("identity already exists; revoke the old identity before re-enrolling in a new state directory")
	}
	b, err := readPrivate(tokenFile, 1024)
	if err != nil {
		return err
	}
	token := strings.TrimSpace(string(b))
	if len(token) < 40 || len(token) > 128 || strings.ContainsAny(token, "\r\n") {
		return errors.New("invalid enrollment token file")
	}
	client, err := newClient(c)
	if err != nil {
		return err
	}
	defer client.CloseIdleConnections()
	t := transport{client: client, endpoint: c.Endpoint, token: token}
	request, _ := json.Marshal(map[string]any{
		// traces: spans relayed from instrumented applications on this host (#381).
		"contractVersion": 1, "name": c.Name, "agentVersion": version, "capabilities": []string{"metrics", "traces"},
	})
	response, err := t.post(ctx, "/enroll", request, true)
	if err != nil {
		return err
	}
	var result struct {
		AgentID         string `json:"agentId"`
		Token           string `json:"token"`
		ContractVersion int    `json:"contractVersion"`
	}
	if err := decode(response, &result); err != nil || result.ContractVersion != 1 || !validID(result.AgentID) || len(result.Token) < 40 || len(result.Token) > 128 {
		return errors.New("gateway returned an invalid enrolled identity")
	}
	hostID, err := newHostID()
	if err != nil {
		return err
	}
	return savePrivate(file, identity{AgentID: result.AgentID, Token: result.Token, HostID: hostID})
}

func heartbeatRoute(id string) string { return "/agents/" + url.PathEscape(id) + "/heartbeat" }
