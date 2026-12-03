package main

import (
	"bytes"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"time"
)

const maxPayloadBytes = 128 * 1024

type config struct {
	Endpoint           string             `json:"endpoint"`
	Name               string             `json:"name"`
	CAFile             string             `json:"caFile,omitempty"`
	IntervalSeconds    int                `json:"intervalSeconds"`
	MaxBufferedBatches int                `json:"maxBufferedBatches"`
	MaxBufferedBytes   int                `json:"maxBufferedBytes"`
	CollectProcesses   bool               `json:"collectProcesses"`
	CollectServices    bool               `json:"collectServices"`
	Integrations       integrationsConfig `json:"integrations"`
}

type identity struct {
	AgentID  string `json:"agentId"`
	Token    string `json:"token"`
	HostID   string `json:"hostId"`
	Disabled bool   `json:"disabled,omitempty"`
}

func endpoint(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" ||
		u.Opaque != "" || u.RawPath != "" || u.Path != "/api/observability/otlp" {
		return nil, errors.New("endpoint must be an OTLP gateway base URL without credentials, query or fragment")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && isLoopback(u)) {
		return nil, errors.New("endpoint requires HTTPS outside a numeric loopback address")
	}
	return u, nil
}

func isLoopback(u *url.URL) bool {
	ip := net.ParseIP(u.Hostname())
	return ip != nil && ip.IsLoopback()
}

func readPrivate(file string, limit int64) ([]byte, error) {
	info, err := os.Lstat(file)
	if err != nil || !info.Mode().IsRegular() {
		return nil, errors.New("protected file is missing or not a regular file")
	}
	if err := checkPrivate(file, info); err != nil {
		return nil, err
	}
	f, err := os.Open(file)
	if err != nil {
		return nil, errors.New("cannot open protected file")
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil || int64(len(data)) > limit {
		return nil, errors.New("protected file exceeds size limit or cannot be read")
	}
	return data, nil
}

func decode(data []byte, target any) error {
	d := json.NewDecoder(bytes.NewReader(data))
	d.DisallowUnknownFields()
	if err := d.Decode(target); err != nil {
		return errors.New("invalid JSON configuration or state")
	}
	if d.Decode(new(any)) != io.EOF {
		return errors.New("unexpected trailing JSON")
	}
	return nil
}

func loadConfig(file string) (config, error) {
	c := config{IntervalSeconds: 30, MaxBufferedBatches: 60, MaxBufferedBytes: 1024 * 1024}
	b, err := readPrivate(file, 16*1024)
	if err != nil {
		return c, err
	}
	if err := decode(b, &c); err != nil {
		return c, err
	}
	if _, err := endpoint(c.Endpoint); err != nil {
		return c, err
	}
	if c.Name == "" || len(c.Name) > 120 || c.IntervalSeconds < 10 || c.IntervalSeconds > 3600 ||
		c.MaxBufferedBatches < 1 || c.MaxBufferedBatches > 120 ||
		c.MaxBufferedBytes < maxPayloadBytes || c.MaxBufferedBytes > 8*1024*1024 {
		return c, errors.New("invalid name, interval (10..3600s) or buffer limits (1..120 batches, 128KiB..8MiB)")
	}
	if err := validateIntegrations(&c.Integrations); err != nil {
		return c, err
	}
	return c, nil
}

// existingPrivateDir validates a state directory without creating it, for
// commands that must not change the host (check).
func existingPrivateDir(dir string) error {
	if !filepath.IsAbs(dir) {
		return errors.New("state directory must be absolute")
	}
	if _, err := os.Lstat(dir); err != nil {
		return errors.New("state directory does not exist; check does not create it")
	}
	return privateDir(dir)
}

func privateDir(dir string) error {
	if !filepath.IsAbs(dir) {
		return errors.New("state directory must be absolute")
	}
	if err := os.MkdirAll(dir, 0700); err != nil {
		return errors.New("cannot create state directory")
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return errors.New("state directory must not be a symlink")
	}
	return checkPrivate(dir, info)
}

func savePrivate(file string, value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return errors.New("cannot encode state")
	}
	f, err := os.CreateTemp(filepath.Dir(file), ".kua-write-")
	if err != nil {
		return errors.New("cannot create state file")
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Sync()
	}
	closeErr := f.Close()
	if err != nil || closeErr != nil {
		return errors.New("cannot persist state file")
	}
	if err = os.Rename(f.Name(), file); err != nil {
		return errors.New("cannot replace state file")
	}
	return nil
}

func loadIdentity(dir string) (identity, error) {
	var id identity
	b, err := readPrivate(filepath.Join(dir, "identity.json"), 4096)
	if err != nil {
		return id, err
	}
	if err = decode(b, &id); err != nil {
		return id, err
	}
	if !validID(id.AgentID) || !validID(id.HostID) || len(id.Token) < 40 || len(id.Token) > 128 {
		return id, errors.New("invalid enrolled identity")
	}
	for _, c := range id.Token {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '_' || c == '-') {
			return id, errors.New("invalid enrolled token")
		}
	}
	return id, nil
}

func validID(s string) bool {
	if len(s) < 1 || len(s) > 128 {
		return false
	}
	for _, c := range s {
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '.') {
			return false
		}
	}
	return true
}

func newHostID() (string, error) {
	b := make([]byte, 16)
	if _, err := rand.Read(b); err != nil {
		return "", errors.New("cannot generate host identity")
	}
	return hex.EncodeToString(b), nil
}

func newClient(c config) (*http.Client, error) {
	tlsConfig := &tls.Config{MinVersion: tls.VersionTLS12}
	if c.CAFile != "" {
		file, err := os.Open(c.CAFile)
		if err != nil {
			return nil, errors.New("cannot open CA certificate")
		}
		defer file.Close()
		pem, err := io.ReadAll(io.LimitReader(file, 256*1024+1))
		if err != nil || len(pem) > 256*1024 {
			return nil, errors.New("cannot read CA certificate (256KiB maximum)")
		}
		roots, err := x509.SystemCertPool()
		if err != nil {
			return nil, errors.New("cannot load system certificate authorities")
		}
		if !roots.AppendCertsFromPEM(pem) {
			return nil, errors.New("invalid CA certificate")
		}
		tlsConfig.RootCAs = roots
	}
	return &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig: tlsConfig,
			DialContext:     (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
			MaxConnsPerHost: 1, MaxIdleConnsPerHost: 1, IdleConnTimeout: 30 * time.Second,
			MaxResponseHeaderBytes: 16 * 1024,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return errors.New("gateway redirects are forbidden")
		},
	}, nil
}
