package main

import (
	"context"
	"errors"
	"net/url"
	"path/filepath"
	"regexp"
	"sync"
	"time"
)

// Application integrations (#376). Each one is opt-in, read-only, and reports
// its own coverage as kua.integration.status so KUA can show what is missing
// (permission, configuration, software) instead of silently showing nothing.
// Endpoints and credentials never appear in samples or logs.

const (
	integrationTimeout     = 3 * time.Second
	integrationBodyLimit   = 1024 * 1024
	defaultDockerSocket    = "/var/run/docker.sock"
	defaultMaxContainers   = 50
	maxContainersLimit     = 200
	maxIISInstances        = 64
	dockerStatsConcurrency = 4
)

// Coverage states, mapped by the UI to the action the operator needs.
const (
	statusOK            = "ok"            // collected
	statusPartial       = "partial"       // collected, but some items were skipped
	statusForbidden     = "forbidden"     // permission missing (socket group, counters, HTTP 401/403)
	statusUnreachable   = "unreachable"   // configured target did not answer
	statusMisconfigured = "misconfigured" // target answered something unusable (wrong URL/format)
	statusNotInstalled  = "not_installed" // software absent on this host
	statusUnsupported   = "unsupported"   // integration not available on this platform
)

type integrationsConfig struct {
	Docker    *dockerConfig    `json:"docker,omitempty"`
	Nginx     *nginxConfig     `json:"nginx,omitempty"`
	IIS       *iisConfig       `json:"iis,omitempty"`
	Databases []databaseConfig `json:"databases,omitempty"`
	OTLPRelay *otlpRelayConfig `json:"otlpRelay,omitempty"`
}

type dockerConfig struct {
	Enabled       bool   `json:"enabled"`
	Socket        string `json:"socket,omitempty"`
	MaxContainers int    `json:"maxContainers,omitempty"`
}

type nginxConfig struct {
	Enabled   bool   `json:"enabled"`
	StatusURL string `json:"statusUrl"`
}

type iisConfig struct {
	Enabled bool `json:"enabled"`
}

var containerNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)

func validateIntegrations(c *integrationsConfig) error {
	if err := validateDatabases(c.Databases); err != nil {
		return err
	}
	if err := validateRelay(c.OTLPRelay); err != nil {
		return err
	}
	if d := c.Docker; d != nil {
		if d.Socket == "" {
			d.Socket = defaultDockerSocket
		}
		if d.MaxContainers == 0 {
			d.MaxContainers = defaultMaxContainers
		}
		if !filepath.IsAbs(d.Socket) || d.MaxContainers < 1 || d.MaxContainers > maxContainersLimit {
			return errors.New("docker integration requires an absolute socket path and maxContainers 1..200")
		}
	}
	if n := c.Nginx; n != nil && n.Enabled {
		if _, err := statusURL(n.StatusURL); err != nil {
			return err
		}
	}
	return nil
}

// statusURL accepts an http(s) URL without credentials or fragment. Credentials
// belong in the reverse proxy's allow rules, not in the agent configuration.
func statusURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.Fragment != "" || u.Opaque != "" {
		return nil, errors.New("nginx statusUrl must be an http(s) URL without credentials or fragment")
	}
	return u, nil
}

type integrationResult struct {
	name    string
	status  string
	samples []sample
}

func integrationStatus(name, status string) sample {
	return sample{Name: "kua.integration.status", Unit: "1", Value: 1,
		Attributes: map[string]string{"kua.integration": name, "status": status}}
}

// collectIntegrations runs the enabled integrations concurrently, each with its
// own deadline, and always reports one status sample per enabled integration.
func collectIntegrations(ctx context.Context, c integrationsConfig) []sample {
	type job struct {
		name string
		run  func(context.Context) integrationResult
	}
	jobs := []job{}
	if c.Docker != nil && c.Docker.Enabled {
		d := *c.Docker
		jobs = append(jobs, job{"docker", func(ctx context.Context) integrationResult { return collectDocker(ctx, d) }})
	}
	if c.Nginx != nil && c.Nginx.Enabled {
		n := *c.Nginx
		jobs = append(jobs, job{"nginx", func(ctx context.Context) integrationResult { return collectNginx(ctx, n) }})
	}
	if c.IIS != nil && c.IIS.Enabled {
		jobs = append(jobs, job{"iis", collectIIS})
	}
	results := make([]integrationResult, len(jobs))
	// Databases run alongside the other integrations, each with its own deadline.
	var databases []sample
	var wg sync.WaitGroup
	if len(c.Databases) > 0 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			databases = collectDatabases(ctx, c.Databases, time.Now())
		}()
	}
	for i, j := range jobs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			jobCtx, cancel := context.WithTimeout(ctx, integrationTimeout)
			defer cancel()
			r := j.run(jobCtx)
			r.name = j.name
			if r.status == statusOK && jobCtx.Err() != nil {
				r.status = statusPartial
			}
			results[i] = r
		}()
	}
	wg.Wait()
	out := []sample{}
	for _, r := range results {
		out = append(out, r.samples...)
		out = append(out, integrationStatus(r.name, r.status))
	}
	return append(out, databases...)
}

// IIS site and application pool names as KUA accepts them.
var iisNamePattern = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$`)
