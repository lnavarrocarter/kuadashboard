package main

import (
	"context"
	"errors"
	"fmt"
	"net"
	"strconv"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

// The only statements the PostgreSQL integration runs: server settings and the
// pg_stat_* statistics views. No user table, schema or query text is read
// (pg_stat_activity is counted by state only).
const (
	pgQueryServer = `SELECT current_setting('server_version_num')::int,
       EXTRACT(EPOCH FROM now() - pg_postmaster_start_time())::float8,
       current_setting('max_connections')::int,
       pg_is_in_recovery(),
       pg_has_role(current_user, 'pg_monitor', 'USAGE')`
	pgQueryConnections = `SELECT coalesce(state, 'unknown'), count(*)::int FROM pg_stat_activity
WHERE backend_type = 'client backend' GROUP BY 1`
	pgQueryDatabases = `SELECT datname,
       CASE WHEN has_database_privilege(datname, 'CONNECT') THEN pg_database_size(datname) END,
       xact_commit, xact_rollback, blks_hit, blks_read, deadlocks, numbackends
FROM pg_stat_database
WHERE datname IS NOT NULL AND datname NOT IN ('template0', 'template1')
ORDER BY datname LIMIT 32`
	pgQueryReplicationLag = `SELECT coalesce(EXTRACT(EPOCH FROM now() - pg_last_xact_replay_timestamp()), 0)::float8`
)

var pgAllowedStatements = []string{pgQueryServer, pgQueryConnections, pgQueryDatabases, pgQueryReplicationLag}

type postgresEngine struct{}

func init() { dbEngines["postgresql"] = postgresEngine{} }

type pgQuerier struct{ conn *pgx.Conn }

func (q pgQuerier) query(ctx context.Context, statement string) ([][]any, error) {
	rows, err := q.conn.Query(ctx, statement)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := [][]any{}
	for rows.Next() {
		values, err := rows.Values()
		if err != nil {
			return nil, err
		}
		out = append(out, values)
	}
	return out, rows.Err()
}

func pgQuote(value string) string {
	return "'" + strings.ReplaceAll(strings.ReplaceAll(value, `\`, `\\`), `'`, `\'`) + "'"
}

// pgConfig sets every connection key explicitly so PG* environment variables,
// ~/.pgpass and service files cannot change where or how the agent connects.
func pgConfig(d databaseConfig, password string) (*pgx.ConnConfig, error) {
	host, port := d.Host, d.Port
	if d.Socket != "" {
		host = d.Socket
		if port == 0 {
			port = 5432
		}
	}
	database := d.Database
	if database == "" {
		database = "postgres"
	}
	dsn := fmt.Sprintf("host=%s port=%d user=%s dbname=%s sslmode=disable passfile=/dev/null connect_timeout=%d",
		pgQuote(host), port, pgQuote(d.User), pgQuote(database), int(dbConnectTimeout.Seconds()))
	c, err := pgx.ParseConfig(dsn)
	if err != nil {
		return nil, errors.New("invalid postgresql settings")
	}
	tlsConfig, err := dbTLSConfig(d)
	if err != nil {
		return nil, err
	}
	c.TLSConfig = tlsConfig
	c.Fallbacks = nil
	c.Password = password
	c.RuntimeParams = map[string]string{
		"application_name":              "kua-host",
		"statement_timeout":             strconv.Itoa(int(dbStatementTimeout.Milliseconds())),
		"default_transaction_read_only": "on",
	}
	// The simple protocol avoids prepared statements on the server.
	c.DefaultQueryExecMode = pgx.QueryExecModeSimpleProtocol
	return c, nil
}

func (postgresEngine) connect(ctx context.Context, d databaseConfig, password string) (dbQuerier, func(), error) {
	c, err := pgConfig(d, password)
	if err != nil {
		return nil, nil, err
	}
	conn, err := pgx.ConnectConfig(ctx, c)
	if err != nil {
		return nil, nil, err
	}
	return pgQuerier{conn}, func() { conn.Close(context.Background()) }, nil
}

func (postgresEngine) classify(err error) (string, string) {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		switch pgErr.Code {
		case "28000", "28P01": // invalid authorization / password
			return statusForbidden, reqAuthentication
		case "3D000": // database does not exist
			return statusMisconfigured, reqDatabaseAccess
		case "42501": // insufficient privilege (CONNECT)
			return statusForbidden, reqDatabaseAccess
		}
		return statusMisconfigured, ""
	}
	var netErr net.Error
	if errors.As(err, &netErr) || errors.Is(err, context.DeadlineExceeded) {
		return statusUnreachable, ""
	}
	var connectErr *pgconn.ConnectError
	if errors.As(err, &connectErr) {
		return statusUnreachable, ""
	}
	return statusMisconfigured, ""
}

func asFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case int16:
		return float64(n), true
	case int32:
		return float64(n), true
	case int64:
		return float64(n), true
	case int:
		return float64(n), true
	case float32:
		return float64(n), true
	case float64:
		return n, true
	case uint64:
		return float64(n), true
	}
	return 0, false
}

func (postgresEngine) collect(ctx context.Context, q dbQuerier, d databaseConfig) dbResult {
	r := dbResult{status: statusOK}
	server, err := q.query(ctx, pgQueryServer)
	if err != nil || len(server) != 1 || len(server[0]) != 5 {
		return dbResult{status: statusMisconfigured}
	}
	row := server[0]
	version, _ := asFloat(row[0])
	uptime, _ := asFloat(row[1])
	maxConnections, _ := asFloat(row[2])
	inRecovery, _ := row[3].(bool)
	monitor, _ := row[4].(bool)
	r.samples = append(r.samples,
		sample{Name: "postgresql.version", Unit: "1", Value: version},
		sample{Name: "postgresql.uptime", Unit: "s", Value: uptime},
		sample{Name: "postgresql.connection.max", Unit: "{connection}", Value: maxConnections})
	if !monitor {
		// Without pg_monitor, other roles' sessions and database sizes are hidden.
		r.status = statusPartial
		r.requirements = append(r.requirements, reqPgMonitor)
	}
	if rows, err := q.query(ctx, pgQueryConnections); err == nil {
		for _, row := range rows {
			state, _ := row[0].(string)
			count, ok := asFloat(row[1])
			if !ok {
				continue
			}
			r.samples = append(r.samples, sample{Name: "postgresql.connection.count", Unit: "{connection}", Value: count,
				Attributes: map[string]string{"state": pgConnectionState(state)}})
		}
	} else {
		r.status = statusPartial
	}
	if rows, err := q.query(ctx, pgQueryDatabases); err == nil {
		for _, row := range rows {
			name, _ := row[0].(string)
			if !dbIdentifier.MatchString(name) {
				continue
			}
			attrs := func() map[string]string { return map[string]string{"db.namespace": name} }
			if size, ok := asFloat(row[1]); ok {
				r.samples = append(r.samples, sample{Name: "postgresql.db_size", Unit: "By", Value: size, Attributes: attrs()})
			}
			for i, metric := range []string{"postgresql.commits", "postgresql.rollbacks", "postgresql.blocks_hit", "postgresql.blocks_read", "postgresql.deadlocks", "postgresql.backends"} {
				if value, ok := asFloat(row[i+2]); ok {
					r.samples = append(r.samples, sample{Name: metric, Unit: "1", Value: value, Attributes: attrs()})
				}
			}
		}
		if len(rows) == maxDatabasesPerServer && r.status == statusOK {
			r.status = statusPartial
		}
	} else {
		r.status = statusPartial
	}
	if inRecovery {
		if rows, err := q.query(ctx, pgQueryReplicationLag); err == nil && len(rows) == 1 {
			if lag, ok := asFloat(rows[0][0]); ok {
				r.samples = append(r.samples, sample{Name: "postgresql.replication.lag", Unit: "s", Value: lag})
			}
		}
	}
	return r
}

// pg_stat_activity states, folded into the gateway's accepted values.
func pgConnectionState(state string) string {
	switch state {
	case "active", "idle":
		return state
	case "idle in transaction", "idle in transaction (aborted)":
		return "idle_in_transaction"
	}
	return "other"
}
