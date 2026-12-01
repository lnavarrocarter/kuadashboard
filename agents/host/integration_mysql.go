package main

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"strconv"
	"strings"

	"github.com/go-sql-driver/mysql"
)

// The only statements the MariaDB/MySQL integration runs: global status
// counters, two server variables and the replica status. No schema, table or
// query text is read. SHOW GLOBAL STATUS needs no privilege beyond login.
const (
	mysqlQueryStatus = `SHOW GLOBAL STATUS WHERE Variable_name IN ('Uptime', 'Threads_connected', 'Threads_running',
 'Max_used_connections', 'Questions', 'Slow_queries', 'Aborted_connects', 'Aborted_clients',
 'Innodb_buffer_pool_read_requests', 'Innodb_buffer_pool_reads', 'Innodb_row_lock_waits')`
	mysqlQueryVariables = `SELECT @@max_connections, @@version`
	mysqlQueryReplica   = `SHOW REPLICA STATUS`
)

var mysqlAllowedStatements = []string{mysqlQueryStatus, mysqlQueryVariables, mysqlQueryReplica}

var mysqlStatusMetrics = map[string]string{
	"Uptime":                           "mysql.uptime",
	"Threads_connected":                "mysql.threads.connected",
	"Threads_running":                  "mysql.threads.running",
	"Max_used_connections":             "mysql.connection.max_used",
	"Questions":                        "mysql.questions",
	"Slow_queries":                     "mysql.slow_queries",
	"Aborted_connects":                 "mysql.aborted_connects",
	"Aborted_clients":                  "mysql.aborted_clients",
	"Innodb_buffer_pool_read_requests": "mysql.buffer_pool.read_requests",
	"Innodb_buffer_pool_reads":         "mysql.buffer_pool.reads",
	"Innodb_row_lock_waits":            "mysql.row_lock_waits",
}

type mysqlEngine struct{}

func init() { dbEngines["mysql"] = mysqlEngine{} }

type mysqlQuerier struct{ db *sql.DB }

func (q mysqlQuerier) query(ctx context.Context, statement string) ([][]any, error) {
	rows, err := q.db.QueryContext(ctx, statement)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	columns, err := rows.Columns()
	if err != nil {
		return nil, err
	}
	out := [][]any{}
	for rows.Next() {
		raw := make([]sql.RawBytes, len(columns))
		ptrs := make([]any, len(columns))
		for i := range raw {
			ptrs[i] = &raw[i]
		}
		if err := rows.Scan(ptrs...); err != nil {
			return nil, err
		}
		row := make([]any, len(columns))
		for i, value := range raw {
			if value != nil {
				row[i] = string(value)
			}
		}
		out = append(out, row)
	}
	return out, rows.Err()
}

func mysqlConfig(d databaseConfig, password string) (*mysql.Config, error) {
	c := mysql.NewConfig()
	c.User = d.User
	c.Passwd = password
	c.DBName = d.Database
	if d.Socket != "" {
		c.Net, c.Addr = "unix", d.Socket
	} else {
		c.Net, c.Addr = "tcp", net.JoinHostPort(d.Host, strconv.Itoa(d.Port))
	}
	c.Timeout = dbConnectTimeout
	c.ReadTimeout = dbStatementTimeout
	c.WriteTimeout = dbStatementTimeout
	c.AllowNativePasswords = true
	c.Params = map[string]string{}
	tlsConfig, err := dbTLSConfig(d)
	if err != nil {
		return nil, err
	}
	if tlsConfig != nil {
		c.TLS = tlsConfig
	}
	return c, nil
}

func (mysqlEngine) connect(ctx context.Context, d databaseConfig, password string) (dbQuerier, func(), error) {
	c, err := mysqlConfig(d, password)
	if err != nil {
		return nil, nil, err
	}
	connector, err := mysql.NewConnector(c)
	if err != nil {
		return nil, nil, errors.New("invalid mysql settings")
	}
	db := sql.OpenDB(connector)
	db.SetMaxOpenConns(1)
	db.SetMaxIdleConns(0)
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, nil, err
	}
	return mysqlQuerier{db}, func() { db.Close() }, nil
}

func (mysqlEngine) classify(err error) (string, string) {
	var myErr *mysql.MySQLError
	if errors.As(err, &myErr) {
		switch myErr.Number {
		case 1045, 1698: // access denied (password / plugin)
			return statusForbidden, reqAuthentication
		case 1044: // access denied to database
			return statusForbidden, reqDatabaseAccess
		case 1049: // unknown database
			return statusMisconfigured, reqDatabaseAccess
		}
		return statusMisconfigured, ""
	}
	var netErr net.Error
	if errors.As(err, &netErr) || errors.Is(err, context.DeadlineExceeded) || strings.Contains(err.Error(), "connection refused") {
		return statusUnreachable, ""
	}
	return statusMisconfigured, ""
}

func (mysqlEngine) collect(ctx context.Context, q dbQuerier, d databaseConfig) dbResult {
	r := dbResult{status: statusOK}
	rows, err := q.query(ctx, mysqlQueryStatus)
	if err != nil {
		return dbResult{status: statusMisconfigured}
	}
	for _, row := range rows {
		if len(row) != 2 {
			continue
		}
		name, _ := row[0].(string)
		metric, known := mysqlStatusMetrics[name]
		text, _ := row[1].(string)
		value, err := strconv.ParseFloat(text, 64)
		if !known || err != nil {
			continue
		}
		unit := "1"
		if name == "Uptime" {
			unit = "s"
		}
		r.samples = append(r.samples, sample{Name: metric, Unit: unit, Value: value})
	}
	if vars, err := q.query(ctx, mysqlQueryVariables); err == nil && len(vars) == 1 && len(vars[0]) == 2 {
		if text, ok := vars[0][0].(string); ok {
			if value, err := strconv.ParseFloat(text, 64); err == nil {
				r.samples = append(r.samples, sample{Name: "mysql.connection.max", Unit: "{connection}", Value: value})
			}
		}
	} else {
		r.status = statusPartial
	}
	// Replica status needs REPLICATION CLIENT (MySQL) or SLAVE MONITOR (MariaDB).
	replica, err := q.query(ctx, mysqlQueryReplica)
	var myErr *mysql.MySQLError
	switch {
	case errors.As(err, &myErr) && (myErr.Number == 1227 || myErr.Number == 1142):
		r.requirements = append(r.requirements, reqReplicationClient)
	case err == nil && len(replica) > 0:
		r.samples = append(r.samples, sample{Name: "mysql.replica.configured", Unit: "1", Value: 1})
	}
	return r
}
