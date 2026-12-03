package main

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"io"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

// Database integrations (#380). Read-only and low impact: a fixed set of
// catalog/statistics queries defined in this package, never business tables,
// with a connect and statement deadline, one short connection per collection
// and a configurable interval. Authentication prefers the local socket (peer /
// unix_socket, no password); a remote database reads its password from a
// separate protected file. Passwords, addresses and driver errors never reach
// samples or logs: failures become coverage states and requirements.

const (
	maxDatabaseInstances  = 8
	maxDatabasesPerServer = 32
	defaultDBEverySeconds = 60
	dbStatementTimeout    = 2 * time.Second
	dbConnectTimeout      = 3 * time.Second
)

type databaseConfig struct {
	Name         string `json:"name"`
	Engine       string `json:"engine"` // postgresql | mysql (MariaDB uses mysql)
	Socket       string `json:"socket,omitempty"`
	Host         string `json:"host,omitempty"`
	Port         int    `json:"port,omitempty"`
	User         string `json:"user"`
	Database     string `json:"database,omitempty"`
	PasswordFile string `json:"passwordFile,omitempty"`
	TLS          string `json:"tls,omitempty"` // "" | disable | verify
	CAFile       string `json:"caFile,omitempty"`
	EverySeconds int    `json:"everySeconds,omitempty"`
}

var (
	dbInstanceName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$`)
	dbIdentifier   = regexp.MustCompile(`^[A-Za-z0-9_][A-Za-z0-9_$.@-]{0,62}$`)
)

// Requirements name exactly what the operator must grant or fix; the UI and
// check-db explain each one. They are enumerations, never free text.
const (
	reqPgMonitor         = "pg_monitor"         // GRANT pg_monitor
	reqReplicationClient = "replication_client" // REPLICATION CLIENT / SLAVE MONITOR
	reqAuthentication    = "authentication"     // role/user, peer map or password
	reqDatabaseAccess    = "database_access"    // CONNECT on the configured database
	reqPasswordFile      = "password_file"      // missing, unreadable or unprotected
)

func (d *databaseConfig) remote() bool {
	if d.Socket != "" {
		return false
	}
	ip := net.ParseIP(d.Host)
	return d.Host != "localhost" && (ip == nil || !ip.IsLoopback())
}

func validateDatabases(list []databaseConfig) error {
	if len(list) > maxDatabaseInstances {
		return errors.New("at most 8 database instances per agent")
	}
	seen := map[string]bool{}
	for i := range list {
		d := &list[i]
		if d.Engine == "mariadb" {
			d.Engine = "mysql"
		}
		if !dbInstanceName.MatchString(d.Name) || seen[d.Name] {
			return errors.New("each database needs a unique name of letters, digits, '.', '_' or '-'")
		}
		seen[d.Name] = true
		if d.Engine != "postgresql" && d.Engine != "mysql" {
			return errors.New("database engine must be postgresql, mysql or mariadb")
		}
		if !dbIdentifier.MatchString(d.User) || (d.Database != "" && !dbIdentifier.MatchString(d.Database)) {
			return errors.New("database user and database names must be plain identifiers")
		}
		if (d.Socket == "") == (d.Host == "") {
			return errors.New("each database needs either socket or host")
		}
		if d.Socket != "" && (!filepath.IsAbs(d.Socket) || d.Port != 0 && d.Engine == "mysql") {
			return errors.New("database socket must be an absolute path")
		}
		if d.Host != "" && (d.Port < 1 || d.Port > 65535 || strings.ContainsAny(d.Host, "/ ")) {
			return errors.New("database host needs a port 1..65535")
		}
		if d.PasswordFile != "" && !filepath.IsAbs(d.PasswordFile) {
			return errors.New("passwordFile must be an absolute path")
		}
		if d.CAFile != "" && !filepath.IsAbs(d.CAFile) {
			return errors.New("database caFile must be an absolute path")
		}
		switch d.TLS {
		case "":
			d.TLS = "disable"
			if d.remote() {
				d.TLS = "verify"
			}
		case "disable", "verify":
		default:
			return errors.New("database tls must be disable or verify")
		}
		// A password never travels in clear text beyond this host.
		if d.remote() && d.TLS != "verify" {
			return errors.New("a database on another host requires tls verify")
		}
		if d.EverySeconds == 0 {
			d.EverySeconds = defaultDBEverySeconds
		}
		if d.EverySeconds < 30 || d.EverySeconds > 3600 {
			return errors.New("database everySeconds must be 30..3600")
		}
	}
	return nil
}

// dbResult is one collection of one instance.
type dbResult struct {
	status       string
	requirements []string
	samples      []sample
}

// dbQuerier is the only way engines reach a server, so tests can verify the
// exact statements issued.
type dbQuerier interface {
	query(ctx context.Context, statement string) ([][]any, error)
}

type dbEngine interface {
	connect(ctx context.Context, d databaseConfig, password string) (dbQuerier, func(), error)
	collect(ctx context.Context, q dbQuerier, d databaseConfig) dbResult
	classify(err error) (status string, requirement string)
}

var dbEngines = map[string]dbEngine{}

// readDBPassword reads a protected single-line password file (0600 owned by
// the agent, or an equivalent ACL on Windows).
func readDBPassword(file string) (string, error) {
	if file == "" {
		return "", nil
	}
	data, err := readPrivate(file, 1024)
	if err != nil {
		return "", err
	}
	password := strings.TrimRight(string(data), "\r\n")
	if password == "" || strings.ContainsAny(password, "\r\n\x00") {
		return "", errors.New("invalid password file")
	}
	return password, nil
}

func dbTLSConfig(d databaseConfig) (*tls.Config, error) {
	if d.TLS != "verify" {
		return nil, nil
	}
	c := &tls.Config{MinVersion: tls.VersionTLS12, ServerName: d.Host}
	if d.CAFile != "" {
		f, err := os.Open(d.CAFile)
		if err != nil {
			return nil, err
		}
		defer f.Close()
		pem, err := io.ReadAll(io.LimitReader(f, 256*1024+1))
		if err != nil || len(pem) > 256*1024 {
			return nil, errors.New("database CA unreadable")
		}
		pool, err := x509.SystemCertPool()
		if err != nil {
			pool = x509.NewCertPool()
		}
		if !pool.AppendCertsFromPEM(pem) {
			return nil, errors.New("invalid database CA")
		}
		c.RootCAs = pool
	}
	return c, nil
}

func collectDatabase(ctx context.Context, d databaseConfig) dbResult {
	engine := dbEngines[d.Engine]
	if engine == nil {
		return dbResult{status: statusUnsupported}
	}
	password, err := readDBPassword(d.PasswordFile)
	if err != nil {
		return dbResult{status: statusMisconfigured, requirements: []string{reqPasswordFile}}
	}
	q, closeConn, err := engine.connect(ctx, d, password)
	if err != nil {
		status, requirement := engine.classify(err)
		r := dbResult{status: status}
		if requirement != "" {
			r.requirements = []string{requirement}
		}
		return r
	}
	defer closeConn()
	return engine.collect(ctx, q, d)
}

// dbScheduler runs each instance at its own interval and keeps the last
// coverage so cycles in between still report the instance.
type dbScheduler struct {
	mu   sync.Mutex
	last map[string]time.Time
}

var databaseScheduler = &dbScheduler{last: map[string]time.Time{}}

func (s *dbScheduler) due(name string, every time.Duration, now time.Time) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	if last, ok := s.last[name]; ok && now.Sub(last) < every {
		return false
	}
	s.last[name] = now
	return true
}

// databaseSamples tags a result with its instance and engine.
func databaseSamples(d databaseConfig, r dbResult) []sample {
	tag := func(s sample) sample {
		attrs := map[string]string{"db.instance": d.Name, "db.system.name": d.Engine}
		for k, v := range s.Attributes {
			attrs[k] = v
		}
		s.Attributes = attrs
		return s
	}
	out := make([]sample, 0, len(r.samples)+len(r.requirements)+1)
	for _, s := range r.samples {
		out = append(out, tag(s))
	}
	for _, req := range r.requirements {
		out = append(out, tag(sample{Name: "kua.integration.requirement", Unit: "1", Value: 1,
			Attributes: map[string]string{"kua.integration": d.Engine, "kua.requirement": req}}))
	}
	return append(out, tag(integrationStatus(d.Engine, r.status)))
}

func collectDatabases(ctx context.Context, list []databaseConfig, now time.Time) []sample {
	results := make([][]sample, len(list))
	var wg sync.WaitGroup
	for i, d := range list {
		if !databaseScheduler.due(d.Name, time.Duration(d.EverySeconds)*time.Second, now) {
			continue
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			dbCtx, cancel := context.WithTimeout(ctx, integrationTimeout)
			defer cancel()
			r := collectDatabase(dbCtx, d)
			if r.status == statusOK && dbCtx.Err() != nil {
				r.status = statusPartial
			}
			results[i] = databaseSamples(d, r)
		}()
	}
	wg.Wait()
	out := []sample{}
	for _, r := range results {
		out = append(out, r...)
	}
	return out
}
