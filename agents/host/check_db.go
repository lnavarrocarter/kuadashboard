package main

import (
	"context"
	"fmt"
	"io"
	"strings"
)

// checkDatabases tests every configured database once and prints its coverage
// and exactly what to grant or fix (#380). It prints no address or password.
func checkDatabases(ctx context.Context, cfg config, out io.Writer) error {
	if len(cfg.Integrations.Databases) == 0 {
		fmt.Fprintln(out, "No databases are configured under integrations.databases.")
		return nil
	}
	for _, d := range cfg.Integrations.Databases {
		dbCtx, cancel := context.WithTimeout(ctx, integrationTimeout)
		r := collectDatabase(dbCtx, d)
		cancel()
		fmt.Fprintf(out, "%s (%s): %s\n", d.Name, d.Engine, r.status)
		if r.status == statusOK && len(r.requirements) == 0 {
			fmt.Fprintln(out, "  All read-only checks are available.")
		}
		for _, req := range r.requirements {
			for _, line := range requirementHelp(d, req) {
				fmt.Fprintln(out, "  "+line)
			}
		}
		if r.status == statusUnreachable {
			fmt.Fprintln(out, "  The server did not answer: check that it is running and the socket or host/port.")
		}
	}
	return nil
}

// requirementHelp explains a requirement with the statements an administrator
// runs; identifiers are the configured, validated ones.
func requirementHelp(d databaseConfig, requirement string) []string {
	user := d.User
	switch d.Engine + "/" + requirement {
	case "postgresql/pg_monitor":
		return []string{"Missing pg_monitor: other sessions and database sizes are hidden.",
			fmt.Sprintf(`GRANT pg_monitor TO "%s";`, user)}
	case "postgresql/authentication":
		if d.Socket != "" {
			return []string{"The role cannot log in through the local socket (peer authentication).",
				fmt.Sprintf(`CREATE ROLE "%s" LOGIN; GRANT pg_monitor TO "%s";`, user, user),
				fmt.Sprintf("pg_hba.conf: local  all  %s  peer   (the OS user running the agent must be %s, or map it with pg_ident.conf)", user, user)}
		}
		return []string{"Password authentication failed.",
			fmt.Sprintf(`CREATE ROLE "%s" LOGIN PASSWORD '<password>'; GRANT pg_monitor TO "%s";`, user, user),
			"Store only the password, on one line, in passwordFile (0600, owned by the agent's account)."}
	case "postgresql/database_access":
		return []string{fmt.Sprintf("The role cannot connect to database %q (missing, or no CONNECT privilege).", databaseName(d))}
	case "mysql/authentication":
		if d.Socket != "" {
			return []string{"The user cannot log in through the local socket.",
				fmt.Sprintf("MariaDB: CREATE USER '%s'@'localhost' IDENTIFIED VIA unix_socket;", user),
				fmt.Sprintf("MySQL:   CREATE USER '%s'@'localhost' IDENTIFIED WITH auth_socket;", user)}
		}
		return []string{"Password authentication failed.",
			fmt.Sprintf("CREATE USER '%s'@'<agent host>' IDENTIFIED BY '<password>';", user),
			"Store only the password, on one line, in passwordFile (0600, owned by the agent's account)."}
	case "mysql/database_access":
		return []string{fmt.Sprintf("The user cannot use database %q; remove \"database\" from the configuration or grant USAGE on it.", databaseName(d))}
	case "mysql/replication_client":
		return []string{"Replica status is hidden (optional).",
			fmt.Sprintf("MariaDB 10.5+: GRANT SLAVE MONITOR ON *.* TO '%s'@'<host>';", user),
			fmt.Sprintf("MySQL:         GRANT REPLICATION CLIENT ON *.* TO '%s'@'<host>';", user)}
	}
	if requirement == reqPasswordFile {
		return []string{"passwordFile is missing, unreadable or readable by others: it must be 0600 and owned by the agent's account."}
	}
	return []string{"Requirement: " + strings.ReplaceAll(requirement, "_", " ")}
}

func databaseName(d databaseConfig) string {
	if d.Database != "" {
		return d.Database
	}
	if d.Engine == "postgresql" {
		return "postgres"
	}
	return "(none)"
}
