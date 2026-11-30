package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"syscall"
)

// collectDocker reads the Docker Engine API over its local socket, read-only
// (GET only). It sends container names, short IDs, states and runtime metrics;
// never images, labels, environment, commands, mounts or ports. Access to the
// socket is an explicit operator decision (install-linux.sh grant-docker).
func collectDocker(ctx context.Context, c dockerConfig) integrationResult {
	if dockerUnsupported {
		return integrationResult{status: statusUnsupported}
	}
	client := dockerClient(c.Socket)
	defer client.CloseIdleConnections()
	var containers []dockerContainer
	if status := dockerGet(ctx, client, "/containers/json?all=true", &containers); status != statusOK {
		return integrationResult{status: status}
	}
	sort.Slice(containers, func(i, j int) bool { return containers[i].ID < containers[j].ID })
	counts := map[string]int{}
	running := []dockerContainer{}
	for _, item := range containers {
		state := dockerState(item.State)
		counts[state]++
		if state == "running" {
			running = append(running, item)
		}
	}
	samples := []sample{}
	for state, count := range counts {
		samples = append(samples, sample{Name: "kua.docker.containers", Unit: "{container}", Value: float64(count),
			Attributes: map[string]string{"status": state}})
	}
	status := statusOK
	if len(running) > c.MaxContainers {
		running = running[:c.MaxContainers]
		status = statusPartial
	}
	results := make([][]sample, len(running))
	failed := make([]bool, len(running))
	sem := make(chan struct{}, dockerStatsConcurrency)
	var wg sync.WaitGroup
	for i, item := range running {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			name, id, ok := containerIdentity(item)
			if !ok {
				failed[i] = true
				return
			}
			var stats dockerStats
			if dockerGet(ctx, client, "/containers/"+url.PathEscape(item.ID)+"/stats?stream=false&one-shot=true", &stats) != statusOK {
				failed[i] = true
				return
			}
			results[i] = containerSamples(name, id, stats)
		}()
	}
	wg.Wait()
	for i := range running {
		if failed[i] {
			status = statusPartial
			continue
		}
		samples = append(samples, results[i]...)
	}
	return integrationResult{status: status, samples: samples}
}

type dockerContainer struct {
	ID    string   `json:"Id"`
	Names []string `json:"Names"`
	State string   `json:"State"`
}

type dockerStats struct {
	CPU struct {
		Usage struct {
			Total uint64 `json:"total_usage"`
		} `json:"cpu_usage"`
	} `json:"cpu_stats"`
	Memory struct {
		Usage uint64            `json:"usage"`
		Limit uint64            `json:"limit"`
		Stats map[string]uint64 `json:"stats"`
	} `json:"memory_stats"`
	Networks map[string]struct {
		RX uint64 `json:"rx_bytes"`
		TX uint64 `json:"tx_bytes"`
	} `json:"networks"`
}

func dockerState(state string) string {
	switch state {
	case "running", "exited", "paused", "restarting", "created", "dead", "removing":
		return state
	}
	return "other"
}

func containerIdentity(c dockerContainer) (string, string, bool) {
	if len(c.ID) < 12 || strings.Trim(c.ID[:12], "0123456789abcdef") != "" || len(c.Names) == 0 {
		return "", "", false
	}
	name := strings.TrimPrefix(c.Names[0], "/")
	if !containerNamePattern.MatchString(name) {
		return "", "", false
	}
	return name, c.ID[:12], true
}

// containerSamples follows `docker stats`: memory excludes the page cache
// (inactive_file on cgroup v2, cache on v1).
func containerSamples(name, id string, s dockerStats) []sample {
	attrs := func(extra ...string) map[string]string {
		a := map[string]string{"container.name": name, "container.id": id}
		for i := 0; i+1 < len(extra); i += 2 {
			a[extra[i]] = extra[i+1]
		}
		return a
	}
	used := s.Memory.Usage
	cache := s.Memory.Stats["inactive_file"]
	if cache == 0 {
		cache = s.Memory.Stats["cache"]
	}
	if cache < used {
		used -= cache
	}
	var rx, tx uint64
	for _, n := range s.Networks {
		rx += n.RX
		tx += n.TX
	}
	out := []sample{
		{Name: "container.cpu.time", Unit: "s", Value: float64(s.CPU.Usage.Total) / 1e9, Attributes: attrs()},
		{Name: "container.memory.usage", Unit: "By", Value: float64(used), Attributes: attrs()},
		{Name: "container.network.io", Unit: "By", Value: float64(rx), Attributes: attrs("network.io.direction", "receive")},
		{Name: "container.network.io", Unit: "By", Value: float64(tx), Attributes: attrs("network.io.direction", "transmit")},
	}
	if s.Memory.Limit > 0 {
		out = append(out, sample{Name: "container.memory.limit", Unit: "By", Value: float64(s.Memory.Limit), Attributes: attrs()})
	}
	return out
}

func dockerClient(socket string) *http.Client {
	return &http.Client{
		Timeout: integrationTimeout,
		Transport: &http.Transport{
			Proxy: nil,
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{Timeout: integrationTimeout}).DialContext(ctx, "unix", socket)
			},
			MaxConnsPerHost:        dockerStatsConcurrency,
			MaxResponseHeaderBytes: 16 * 1024,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return errors.New("redirect") },
	}
}

// dockerGet maps socket and HTTP failures to coverage states; it never returns
// the socket path or response bodies.
func dockerGet(ctx context.Context, client *http.Client, path string, target any) string {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "http://docker"+path, nil)
	if err != nil {
		return statusMisconfigured
	}
	res, err := client.Do(req)
	if err != nil {
		switch {
		case errors.Is(err, os.ErrPermission) || errors.Is(err, syscall.EACCES):
			return statusForbidden
		case errors.Is(err, os.ErrNotExist) || errors.Is(err, syscall.ENOENT):
			return statusNotInstalled
		}
		return statusUnreachable
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusUnauthorized || res.StatusCode == http.StatusForbidden {
		return statusForbidden
	}
	if res.StatusCode != http.StatusOK {
		return statusMisconfigured
	}
	body, err := io.ReadAll(io.LimitReader(res.Body, integrationBodyLimit+1))
	if err != nil || len(body) > integrationBodyLimit || json.Unmarshal(body, target) != nil {
		return statusMisconfigured
	}
	return statusOK
}
