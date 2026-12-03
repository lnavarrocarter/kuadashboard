package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/go-sql-driver/mysql"
	"github.com/jackc/pgx/v5/pgconn"
)

// fakeQuerier answers statements from a table and records what was asked.
type fakeQuerier struct {
	answers map[string][][]any
	errors  map[string]error
	asked   []string
}

func (f *fakeQuerier) query(_ context.Context, statement string) ([][]any, error) {
	f.asked = append(f.asked, statement)
	if err := f.errors[statement]; err != nil {
		return nil, err
	}
	return f.answers[statement], nil
}

func metricValues(samples []sample, name string) []sample {
	out := []sample{}
	for _, s := range samples {
		if s.Name == name {
			out = append(out, s)
		}
	}
	return out
}

func TestDatabaseConfigurationIsValidated(t *testing.T) {
	good := []databaseConfig{
		{Name: "local-pg", Engine: "postgresql", Socket: "/var/run/postgresql", User: "kua-host"},
		{Name: "app.db", Engine: "mariadb", Socket: "/run/mysqld/mysqld.sock", User: "kua-host"},
		{Name: "remote", Engine: "postgresql", Host: "db.internal", Port: 5432, User: "kua_monitor", PasswordFile: "/etc/kua-host/db.secret"},
		{Name: "loop", Engine: "mysql", Host: "127.0.0.1", Port: 3306, User: "monitor", PasswordFile: "/etc/kua-host/m.secret"},
	}
	if err := validateDatabases(good); err != nil {
		t.Fatal(err)
	}
	if good[1].Engine != "mysql" || good[2].TLS != "verify" || good[3].TLS != "disable" || good[0].EverySeconds != defaultDBEverySeconds {
		t.Fatalf("defaults not applied: %+v", good)
	}
	bad := [][]databaseConfig{
		{{Name: "r", Engine: "postgresql", Host: "db.internal", Port: 5432, User: "u", TLS: "disable"}},
		{{Name: "x", Engine: "oracle", Socket: "/s", User: "u"}},
		{{Name: "x", Engine: "postgresql", User: "u"}},
		{{Name: "x", Engine: "postgresql", Socket: "/s", Host: "h", Port: 1, User: "u"}},
		{{Name: "x", Engine: "postgresql", Socket: "relative", User: "u"}},
		{{Name: "x", Engine: "postgresql", Host: "h", User: "u"}},
		{{Name: "x", Engine: "postgresql", Socket: "/s", User: "u; DROP"}},
		{{Name: "x", Engine: "postgresql", Socket: "/s", User: "u", Database: "a b"}},
		{{Name: "x", Engine: "postgresql", Socket: "/s", User: "u", PasswordFile: "secret.txt"}},
		{{Name: "x", Engine: "postgresql", Socket: "/s", User: "u", EverySeconds: 5}},
		{{Name: "x", Engine: "postgresql", Socket: "/s", User: "u", TLS: "prefer"}},
		{{Name: "dup", Engine: "postgresql", Socket: "/s", User: "u"}, {Name: "dup", Engine: "mysql", Socket: "/m", User: "u"}},
		{{Name: "../x", Engine: "postgresql", Socket: "/s", User: "u"}},
	}
	for _, list := range bad {
		if err := validateDatabases(list); err == nil {
			t.Fatalf("accepted %+v", list)
		}
	}
	nine := make([]databaseConfig, 9)
	for i := range nine {
		nine[i] = databaseConfig{Name: "db" + string(rune('a'+i)), Engine: "postgresql", Socket: "/s", User: "u"}
	}
	if validateDatabases(nine) == nil {
		t.Fatal("more than 8 instances accepted")
	}
}

// Every statement reads server settings or statistics views, never a user table.
func TestDatabaseStatementsOnlyReadStatistics(t *testing.T) {
	allowedFrom := regexp.MustCompile(`(?i)\bFROM\s+(\w+)`)
	for _, statement := range append(append([]string{}, pgAllowedStatements...), mysqlAllowedStatements...) {
		for _, idx := range allowedFrom.FindAllStringSubmatchIndex(statement, -1) {
			name := statement[idx[2]:idx[3]]
			if strings.HasPrefix(strings.TrimSpace(statement[idx[1]:]), "(") {
				continue // a function such as EXTRACT(EPOCH FROM now()), not a relation
			}
			if name != "pg_stat_activity" && name != "pg_stat_database" {
				t.Fatalf("statement reads %s: %s", name, statement)
			}
		}
		for _, forbidden := range []string{"INSERT", "UPDATE", "DELETE", "DROP", "ALTER", "CREATE", "GRANT", "query", "information_schema"} {
			if strings.Contains(statement, forbidden) {
				t.Fatalf("statement contains %s: %s", forbidden, statement)
			}
		}
	}
}

func TestPostgresCollectsStatisticsAndReportsMissingMonitorRole(t *testing.T) {
	q := &fakeQuerier{answers: map[string][][]any{
		pgQueryServer:      {{int32(160004), 3600.5, int32(100), true, false}},
		pgQueryConnections: {{"active", int32(2)}, {"idle", int32(5)}, {"idle in transaction", int32(1)}, {"unknown", int32(3)}},
		pgQueryDatabases: {
			{"app", int64(1 << 20), int64(10), int64(1), int64(90), int64(10), int64(0), int32(4)},
			{"restricted", nil, int64(1), int64(0), int64(0), int64(0), int64(0), int32(0)},
			{"bad name; x", int64(1), int64(1), int64(1), int64(1), int64(1), int64(1), int32(1)},
		},
		pgQueryReplicationLag: {{4.25}},
	}}
	r := postgresEngine{}.collect(context.Background(), q, databaseConfig{Name: "pg", Engine: "postgresql"})
	if r.status != statusPartial || len(r.requirements) != 1 || r.requirements[0] != reqPgMonitor {
		t.Fatalf("status %s requirements %v", r.status, r.requirements)
	}
	for _, statement := range q.asked {
		allowed := false
		for _, a := range pgAllowedStatements {
			allowed = allowed || statement == a
		}
		if !allowed {
			t.Fatalf("unexpected statement %q", statement)
		}
	}
	states := map[string]float64{}
	for _, s := range metricValues(r.samples, "postgresql.connection.count") {
		states[s.Attributes["state"]] = s.Value
	}
	if states["active"] != 2 || states["idle"] != 5 || states["idle_in_transaction"] != 1 || states["other"] != 3 {
		t.Fatalf("connection states %v", states)
	}
	sizes := metricValues(r.samples, "postgresql.db_size")
	if len(sizes) != 1 || sizes[0].Attributes["db.namespace"] != "app" {
		t.Fatalf("sizes %v", sizes)
	}
	if lag := metricValues(r.samples, "postgresql.replication.lag"); len(lag) != 1 || lag[0].Value != 4.25 {
		t.Fatal("replica lag missing")
	}
	for _, s := range r.samples {
		if s.Attributes["db.namespace"] == "bad name; x" {
			t.Fatal("unsafe database name sent")
		}
	}
}

func TestMySQLCollectsGlobalStatusAndOptionalReplicaPermission(t *testing.T) {
	q := &fakeQuerier{
		answers: map[string][][]any{
			mysqlQueryStatus:    {{"Uptime", "120"}, {"Threads_connected", "7"}, {"Questions", "1000"}, {"Unknown_var", "1"}, {"Slow_queries", "x"}},
			mysqlQueryVariables: {{"151", "11.4.2-MariaDB"}},
		},
		errors: map[string]error{mysqlQueryReplica: &mysql.MySQLError{Number: 1227, Message: "Access denied"}},
	}
	r := mysqlEngine{}.collect(context.Background(), q, databaseConfig{Name: "m", Engine: "mysql"})
	if r.status != statusOK || len(r.requirements) != 1 || r.requirements[0] != reqReplicationClient {
		t.Fatalf("status %s requirements %v", r.status, r.requirements)
	}
	names := map[string]float64{}
	for _, s := range r.samples {
		names[s.Name] = s.Value
	}
	if names["mysql.uptime"] != 120 || names["mysql.threads.connected"] != 7 || names["mysql.questions"] != 1000 || names["mysql.connection.max"] != 151 {
		t.Fatalf("samples %v", names)
	}
	if _, ok := names["mysql.slow_queries"]; ok {
		t.Fatal("unparsable value sent")
	}
	for _, statement := range q.asked {
		allowed := false
		for _, a := range mysqlAllowedStatements {
			allowed = allowed || statement == a
		}
		if !allowed {
			t.Fatalf("unexpected statement %q", statement)
		}
	}
}

func TestDatabaseErrorsBecomeCoverageStates(t *testing.T) {
	pg := postgresEngine{}
	for code, want := range map[string][2]string{
		"28P01": {statusForbidden, reqAuthentication}, "28000": {statusForbidden, reqAuthentication},
		"3D000": {statusMisconfigured, reqDatabaseAccess}, "42501": {statusForbidden, reqDatabaseAccess},
	} {
		status, req := pg.classify(&pgconn.PgError{Code: code})
		if status != want[0] || req != want[1] {
			t.Fatalf("pg %s: %s %s", code, status, req)
		}
	}
	my := mysqlEngine{}
	for number, want := range map[uint16][2]string{1045: {statusForbidden, reqAuthentication}, 1698: {statusForbidden, reqAuthentication},
		1044: {statusForbidden, reqDatabaseAccess}, 1049: {statusMisconfigured, reqDatabaseAccess}} {
		status, req := my.classify(&mysql.MySQLError{Number: number})
		if status != want[0] || req != want[1] {
			t.Fatalf("mysql %d: %s %s", number, status, req)
		}
	}
	if status, _ := my.classify(&net.OpError{Op: "dial", Err: errors.New("connection refused")}); status != statusUnreachable {
		t.Fatal("network error not unreachable")
	}
}

// A server that accepts TCP but never answers must not hang the agent.
func TestDatabaseConnectTimeoutIsBounded(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		for {
			c, err := listener.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
	}()
	port := listener.Addr().(*net.TCPAddr).Port
	for _, engine := range []string{"postgresql", "mysql"} {
		ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
		started := time.Now()
		r := collectDatabase(ctx, databaseConfig{Name: "slow", Engine: engine, Host: "127.0.0.1", Port: port, User: "u", TLS: "disable"})
		cancel()
		if time.Since(started) > 2*time.Second || r.status != statusUnreachable {
			t.Fatalf("%s: status %s after %s", engine, r.status, time.Since(started))
		}
	}
}

func TestPostgresSettingsIgnoreEnvironment(t *testing.T) {
	t.Setenv("PGHOST", "evil.example")
	t.Setenv("PGPORT", "1")
	t.Setenv("PGPASSWORD", "from-env")
	t.Setenv("PGSSLMODE", "disable")
	t.Setenv("PGSERVICEFILE", "/nonexistent")
	c, err := pgConfig(databaseConfig{Name: "p", Engine: "postgresql", Socket: "/var/run/postgresql", User: "kua-host"}, "")
	if err != nil {
		t.Fatal(err)
	}
	if c.Host != "/var/run/postgresql" || c.Port != 5432 || c.Password != "" || c.User != "kua-host" || c.Database != "postgres" || len(c.Fallbacks) != 0 {
		t.Fatalf("environment changed the connection: host=%s port=%d user=%s db=%s password set=%v", c.Host, c.Port, c.User, c.Database, c.Password != "")
	}
	if c.RuntimeParams["default_transaction_read_only"] != "on" || c.RuntimeParams["statement_timeout"] != "2000" {
		t.Fatalf("runtime params %v", c.RuntimeParams)
	}
}

type leakyEngine struct{ password *string }

func (e leakyEngine) connect(_ context.Context, d databaseConfig, password string) (dbQuerier, func(), error) {
	*e.password = password
	return nil, nil, errors.New("FATAL: password " + password + " rejected for " + d.Host)
}
func (leakyEngine) collect(context.Context, dbQuerier, databaseConfig) dbResult { return dbResult{} }
func (leakyEngine) classify(error) (string, string)                             { return statusForbidden, reqAuthentication }

func TestPasswordsNeverReachSamplesOrCheckOutput(t *testing.T) {
	dir := testDir(t)
	secret := filepath.Join(dir, "db.secret")
	if err := os.WriteFile(secret, []byte("s3cr3t-value\n"), 0600); err != nil {
		t.Fatal(err)
	}
	var seen string
	dbEngines["leaky"] = leakyEngine{&seen}
	defer delete(dbEngines, "leaky")
	d := databaseConfig{Name: "remote", Engine: "leaky", Host: "db.internal", Port: 5432, User: "monitor", PasswordFile: secret, EverySeconds: 60}
	r := collectDatabase(context.Background(), d)
	if seen != "s3cr3t-value" {
		t.Fatalf("password file not read as one trimmed line: %q", seen)
	}
	encoded, _ := json.Marshal(databaseSamples(d, r))
	if bytes.Contains(encoded, []byte("s3cr3t")) || bytes.Contains(encoded, []byte("db.internal")) {
		t.Fatal("password or address in samples")
	}
	var out bytes.Buffer
	checkDatabases(context.Background(), config{Integrations: integrationsConfig{Databases: []databaseConfig{d}}}, &out)
	if strings.Contains(out.String(), "s3cr3t") || !strings.Contains(out.String(), "remote (leaky): forbidden") {
		t.Fatalf("check-db output %q", out.String())
	}
	os.Chmod(secret, 0644)
	if r := collectDatabase(context.Background(), d); r.status != statusMisconfigured || r.requirements[0] != reqPasswordFile {
		t.Fatal("world-readable password file accepted")
	}
}

func TestCheckDBExplainsTheExactGrant(t *testing.T) {
	d := databaseConfig{Name: "local", Engine: "postgresql", Socket: "/var/run/postgresql", User: "kua-host"}
	help := strings.Join(requirementHelp(d, reqPgMonitor), "\n")
	if !strings.Contains(help, `GRANT pg_monitor TO "kua-host";`) {
		t.Fatal(help)
	}
	if !strings.Contains(strings.Join(requirementHelp(d, reqAuthentication), "\n"), "peer") {
		t.Fatal("socket authentication help does not mention peer")
	}
	m := databaseConfig{Name: "m", Engine: "mysql", Socket: "/run/mysqld/mysqld.sock", User: "kua-host"}
	if !strings.Contains(strings.Join(requirementHelp(m, reqAuthentication), "\n"), "unix_socket") {
		t.Fatal("mysql socket help does not mention unix_socket")
	}
}

func TestDatabasesRunAtTheirOwnInterval(t *testing.T) {
	s := &dbScheduler{last: map[string]time.Time{}}
	now := time.Now()
	if !s.due("a", time.Minute, now) || s.due("a", time.Minute, now.Add(30*time.Second)) || !s.due("a", time.Minute, now.Add(61*time.Second)) {
		t.Fatal("interval not honored")
	}
}

// One engine that never answers and one that does (#380): the healthy instance still
// reports its samples, each instance gets its own status, and the hung one is bounded.
type hangingEngine struct{}

func (hangingEngine) connect(ctx context.Context, _ databaseConfig, _ string) (dbQuerier, func(), error) {
	<-ctx.Done()
	return nil, nil, ctx.Err()
}
func (hangingEngine) collect(context.Context, dbQuerier, databaseConfig) dbResult { return dbResult{} }
func (hangingEngine) classify(error) (string, string)                             { return statusUnreachable, "" }

type healthyEngine struct{}

func (healthyEngine) connect(context.Context, databaseConfig, string) (dbQuerier, func(), error) {
	return nil, func() {}, nil
}
func (healthyEngine) collect(context.Context, dbQuerier, databaseConfig) dbResult {
	return dbResult{status: statusOK, samples: []sample{{Name: "db.client.connection.count", Unit: "{connection}", Value: 3}}}
}
func (healthyEngine) classify(error) (string, string) { return statusOK, "" }

func TestOneDatabaseFailingDoesNotStopTheOthers(t *testing.T) {
	dbEngines["hangs"] = hangingEngine{}
	dbEngines["healthy"] = healthyEngine{}
	defer delete(dbEngines, "hangs")
	defer delete(dbEngines, "healthy")
	list := []databaseConfig{
		{Name: "isolation-stuck", Engine: "hangs", Host: "127.0.0.1", Port: 1, User: "monitor", EverySeconds: 60},
		{Name: "isolation-ok", Engine: "healthy", Host: "127.0.0.1", Port: 2, User: "monitor", EverySeconds: 60},
	}
	started := time.Now()
	samples := collectDatabases(context.Background(), list, started)
	if elapsed := time.Since(started); elapsed > integrationTimeout+time.Second {
		t.Fatalf("a hung database held the cycle for %s", elapsed)
	}
	status := map[string]string{}
	metrics := 0
	for _, s := range samples {
		if s.Name == "kua.integration.status" {
			status[s.Attributes["db.instance"]] = s.Attributes["status"]
		}
		if s.Name == "db.client.connection.count" && s.Attributes["db.instance"] == "isolation-ok" {
			metrics++
		}
	}
	if status["isolation-ok"] != statusOK || status["isolation-stuck"] != statusUnreachable || metrics != 1 {
		t.Fatalf("statuses %v, healthy metrics %d", status, metrics)
	}
}
