---
description: "Set up credentials in KUA: AWS profiles, SSO and temporary credentials, gcloud configurations and service accounts, Vercel tokens, MySQL connections and kubeconfigs, encrypted on your computer."
---

# Credential setup

KuaDashboard stores named cloud profiles in its encrypted credential store. Open **Env Manager**, create a profile, select the provider, and enter the fields described below. Never commit credentials to the repository.

## Vercel

1. Create a token in [Vercel Account Tokens](https://vercel.com/account/tokens).
2. Create a Vercel profile in Env Manager.
3. Set `VERCEL_API_TOKEN` to the generated token.
4. For a team account, optionally set `VERCEL_TEAM_ID`. You can find the team ID in **Team Settings > General**.

The token must have access to the projects or team you want to manage. Vercel OAuth is also available in the Electron app.

Official reference: [Vercel access tokens](https://vercel.com/docs/rest-api/reference/welcome#authentication)

## GCP

Use a service account for stored profiles or a local `gcloud` configuration.

1. Create a service account in [Google Cloud IAM](https://console.cloud.google.com/iam-admin/serviceaccounts).
2. Grant only the roles required for the resources KuaDashboard will inspect or operate.
3. Create a JSON key and download it once.
4. Set `GCP_PROJECT_ID` and paste the full JSON into `GCP_SERVICE_ACCOUNT_JSON`.

Alternatively, run `gcloud auth login` and select the local configuration in KuaDashboard. Official references: [Create service account keys](https://cloud.google.com/iam/docs/keys-create-delete) and [IAM roles](https://cloud.google.com/iam/docs/understanding-roles).

## AWS

Prefer temporary credentials through IAM Identity Center (SSO) or a local AWS CLI profile. Run `aws configure sso` and `aws sso login --profile PROFILE`, then select the detected profile.

For a manual profile, set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, and `AWS_DEFAULT_REGION`. Temporary STS credentials also require `AWS_SESSION_TOKEN`.

Grant least-privilege permissions. Official references: [AWS CLI authentication](https://docs.aws.amazon.com/cli/latest/userguide/cli-chap-authentication.html) and [IAM best practices](https://docs.aws.amazon.com/IAM/latest/UserGuide/best-practices.html).

## Kubernetes

KuaDashboard reads kubeconfig from `KUBECONFIG`, `~/.kube/config`, imported YAML, or registered local paths.

1. Obtain a kubeconfig from your cluster administrator or cloud provider.
2. Verify it with `kubectl config get-contexts` and `kubectl auth can-i get pods --all-namespaces`.
3. Import the YAML or register its path from KuaDashboard.
4. Use a dedicated identity with the minimum RBAC permissions needed. Avoid embedding cluster-admin credentials.

Official references: [Organizing cluster access with kubeconfig](https://kubernetes.io/docs/concepts/configuration/organize-cluster-access-kubeconfig/) and [RBAC good practices](https://kubernetes.io/docs/concepts/security/rbac-good-practices/).
## MySQL

The **Databases** plugin connects MySQL, MariaDB, PostgreSQL, Redis, MongoDB, SQLite, DynamoDB and Firestore; this section covers MySQL (MySQL 8 and MariaDB 10.6+). It reads the structure and health of a server and never the rows of a table. Turn it on in **Plugins**, then open the **Databases** tab and click **+** to open **Connect to a server**. Give the connection a name and, optionally, a group such as `Prod/EU`: the connection list is ordered by group. **Test** checks the connection without saving it and shows the server's version, the latency, whether `performance_schema` is on and the user's grants. **Connect** tests, saves and opens the connection, and saves nothing if the test fails. The pencil button edits the selected connection; a stored password stays when its field is left blank.

1. Create a user that can see the structure but not the data:

   ```sql
   CREATE USER 'kua_ro'@'%' IDENTIFIED BY '…';
   GRANT PROCESS ON *.* TO 'kua_ro'@'%';
   GRANT SELECT ON performance_schema.* TO 'kua_ro'@'%';
   -- One per schema KUA shows: REFERENCES reveals its structure, not its rows.
   GRANT REFERENCES ON shop.* TO 'kua_ro'@'%';
   ```

2. In the **Main** tab, fill in the host, the port (3306 by default), the user and the password, or turn on **Use a connection string** and paste a URL such as `mysql://kua_ro@db.example.lan:3306/shop?ssl-mode=VERIFY_IDENTITY` (`mariadb://` too). The URL fills the fields. A **socket path** such as `/var/run/mysqld/mysqld.sock` replaces the host and port and connects without TLS. The password is kept in this computer's keychain.
3. Choose how TLS is checked:
   - **Verify certificate** checks the certificate and the host name. Paste the server's CA in `MYSQL_CA_PEM` if a CA this computer does not trust issued it, such as MySQL's own generated certificate (`ca.pem` in the data directory).
   - **Verify CA only** checks the certificate against the CA you paste, but not the host name. Use it when the certificate was issued to another name, such as MySQL's auto-generated one, or for a server reached by IP address through a tunnel.
   - **No TLS** only belongs on a trusted network. MySQL 8 users with `caching_sha2_password` need TLS: KUA does not fetch the server's key over a plain connection.
4. If the server is not reachable from this computer, use the **SSH tunnel**, **SOCKS proxy** or **HTTP proxy** tab and turn on **Connect through…**. The host and port of the **Main** tab are then the database as the SSH server or the proxy sees it, for example `10.0.0.5:3306` or `db.internal`.
   - **SSH tunnel**: server, port (22), user, and a password or a private key (OpenSSH or PEM, with its passphrase). The first **Test** shows the server's host key (`SHA256:…`). Compare it with `ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub` on the server, then click **Trust this key and test again**. KUA refuses to connect while the key is not pinned, and if the key changes later.
   - **SOCKS proxy** (SOCKS5) and **HTTP proxy** (CONNECT): host, port (1080 or 3128) and, optionally, a user and a password.
   - KUA opens the tunnel on `127.0.0.1` only, while the connection is in use, and closes it after a minute idle. TLS is still checked against the database's own host name. Passwords and keys stay in the keychain, and an error says whether the tunnel, the proxy or the database failed.
5. In the **AI agents** tab, choose the environment and what AI agents may do with the connection (off by default; raising it only works from the desktop app). For level 2 (read), grant `SELECT` on what agents may read, for example `GRANT SELECT ON shop.* TO 'kua_ro'@'%';`. Optionally limit the schemas agents read rows from (`MYSQL_AGENT_SCHEMAS`) and add column-name parts to mask (`MYSQL_MASK_COLUMNS`). See [AI agents](../features/ai-agents.md#reading-mysql-from-an-agent).
6. For level 3 (changes you approve), add a second user under **Changes approved in KUA** (`MYSQL_WRITE_USER`, `MYSQL_WRITE_PASSWORD`, kept in the keychain) with only the write grants your changes need, for example `GRANT SELECT, INSERT, UPDATE, DELETE, TRIGGER ON shop.* TO 'kua_rw'@'%';` (`TRIGGER` lets KUA see the tables' triggers). It reads only to compare the rows a change touches: what a change reads is checked with the read user. See [Proposing MySQL changes](../features/ai-agents.md#proposing-mysql-changes).

Official references: [MySQL privileges](https://dev.mysql.com/doc/refman/8.4/en/privileges-provided.html) and [encrypted connections](https://dev.mysql.com/doc/refman/8.4/en/using-encrypted-connections.html).

## PostgreSQL

PostgreSQL connections (PostgreSQL 13+, Amazon RDS and Aurora PostgreSQL, Cloud SQL) use the same **Databases** tab and **Connect to a server** dialog: choose **PostgreSQL** as the server type. KUA reads the structure (schemas, tables, materialized views, columns, indexes with their expressions and conditions, foreign keys, sizes and dead rows) and the health (connections against `max_connections`, sessions waiting for a lock and what blocks them, and the slowest statements), never the rows of a table nor the text of a running statement. For now a PostgreSQL connection offers agent levels 0 and 1; reading rows, changes approved in KUA and the advisor arrive in a later step of #546.

1. Create a user that reads the catalogs and statistics but not the data:

   ```sql
   CREATE ROLE kua_ro LOGIN PASSWORD '…';
   -- Other sessions' activity, lock waits and pg_stat_statements; no access to the tables' rows.
   GRANT pg_monitor TO kua_ro;
   GRANT CONNECT ON DATABASE shop TO kua_ro;
   GRANT USAGE ON SCHEMA public TO kua_ro;
   ```

2. Fill in the host, the port (5432 by default), the user, the password and the **database** (`postgres` when left blank: a PostgreSQL connection reads one database, and its schemas appear as the schemas of the view). A connection string such as `postgresql://kua_ro@db.example.lan:5432/shop?sslmode=verify-full` fills the fields. For a Unix socket, put its directory (`/var/run/postgresql`) in the socket field, or write it as `postgresql://kua_ro@/shop?host=/var/run/postgresql`.
3. TLS works as for MySQL: `sslmode=verify-full` is **Verify certificate**, `verify-ca` is **Verify CA only** and `disable` is **No TLS**. KUA always checks the certificate, so `require` is read as **Verify certificate**: for a server with a self-signed certificate, paste its CA and choose **Verify CA only**. SSH tunnels and proxies work the same way.
4. The slowest statements come from the `pg_stat_statements` extension when it is installed (`shared_preload_libraries = 'pg_stat_statements'`, then `CREATE EXTENSION pg_stat_statements;` in the database). KUA reads only statements whose values PostgreSQL replaced by `$1`, `$2`…: utility commands such as `ALTER ROLE … PASSWORD` are never read.

Official references: [predefined roles](https://www.postgresql.org/docs/current/predefined-roles.html), [SSL support](https://www.postgresql.org/docs/current/libpq-ssl.html) and [pg_stat_statements](https://www.postgresql.org/docs/current/pgstatstatements.html).

## SQL Server

SQL Server connections (SQL Server 2016 and later, Azure SQL Database and Managed Instance, Amazon RDS for SQL Server, Cloud SQL for SQL Server) use the same **Databases** tab: choose **SQL Server** as the server type. KUA reads the structure, the health and the plan cache (statements grouped by query hash, their literals replaced by `?`), never the text of a running statement.

1. Create a login and a user that read the catalogs and the dynamic management views:

   ```sql
   -- In master (on Azure SQL Database, create a contained user in the database instead).
   CREATE LOGIN kua_ro WITH PASSWORD = '…';
   GRANT VIEW SERVER STATE TO kua_ro;          -- health, workload, advisor (SQL Server 2022: VIEW SERVER PERFORMANCE STATE is enough)

   -- In the database.
   CREATE USER kua_ro FOR LOGIN kua_ro;
   GRANT VIEW DEFINITION, VIEW DATABASE STATE TO kua_ro;
   GRANT SHOWPLAN TO kua_ro;                   -- EXPLAIN in the editor and explain_query
   GRANT SELECT ON SCHEMA::dbo TO kua_ro;      -- level 2 and the data viewer, only the schemas you choose
   ```

2. Fill in the host, the port (1433 by default) or a **named instance**, the user, the password and the **database** (the login's default database when left blank). A connection string fills the fields: `Server=tcp:shop.database.windows.net,1433;Database=shop;User ID=kua_ro;Encrypt=True`, `jdbc:sqlserver://db.example.lan\SQLEXPRESS;databaseName=shop` or `sqlserver://kua_ro@db.example.lan:1433/shop`. Windows integrated security (`Integrated Security=SSPI`) is not accepted: KUA signs in as the user you type.
3. **Sign-in:** a SQL login; **Windows (NTLM)** with the user's domain; **Entra ID password** for an Azure SQL user without MFA; or **Entra ID app**, with the app's client id as the user, its secret as the password and the tenant.
4. TLS is on and the certificate checked by default. `TrustServerCertificate=True` is read as **Verify CA only**: paste the server's CA. A named instance behind an SSH tunnel or a proxy needs its port, because the SQL Browser (UDP 1434) cannot be reached through it.
5. For your edits and approved changes, a write user needs `SELECT`, `INSERT`, `UPDATE` and `DELETE` on the tables. To undo the deletion of a row with an identity column, KUA writes its old id back with `SET IDENTITY_INSERT`, which needs `ALTER` on that table.

Official references: [permissions of the dynamic management views](https://learn.microsoft.com/sql/relational-databases/system-dynamic-management-views/system-dynamic-management-views), [connection encryption](https://learn.microsoft.com/sql/database-engine/configure-windows/configure-sql-server-encryption) and [Microsoft Entra authentication for Azure SQL](https://learn.microsoft.com/azure/azure-sql/database/authentication-aad-overview).

## Workspace

**Databases → Workspace** is the first section of the tab: every database connection in one tree on the left, and what you open in tabs on the right.

- **Tree:** connections by group, then schemas (system schemas last), then tables and views with their estimated rows. A connection is read only when you open it; the dot says whether it answered (green) or failed (red, with the reason and a retry). The filter at the top finds tables in every connection already opened.
- **Tabs:** a click on a table opens its data in the viewer, fixed to that table. Right-click a table for its structure, a new query on it or to copy its name; a schema for a new query or its ER diagram; a connection for a new query, its health, a refresh or to edit it. Double-click a connection to start a query. The open tabs, the one in front and the expanded tree are kept on this computer and come back when you open KUA again; each query tab keeps its own draft.
- **Shortcuts:** Ctrl+P finds a table in any loaded connection (Enter opens the data, Shift+Enter the structure), Ctrl+S reviews the pending changes of the data tab in front, Ctrl+W closes the tab and Ctrl+Tab moves to the next one. A tab with pending changes asks before it closes.

Pending changes live only in the open tab: they are not kept when KUA quits. In the desktop app, quitting with pending changes (from the menu, the tray, installing an update or closing the window when it does not go to the tray) asks first: **Stay** keeps KUA running, **Quit and discard** quits. Hiding the window to the tray never asks, because nothing is lost.

## Data viewer

**Databases → Data** shows the rows of a table, for MySQL, MariaDB and PostgreSQL connections. Choose a schema and a table. The grid pages through the rows (50 to 500 per page) in key order. Click a column to sort by it, click it again to reverse the order. Add filters per column (`=`, `≠`, `<`, `>`, contains, starts with, is NULL). Click a cell to see its whole value, with JSON laid out. Long text is cut at 2,000 characters and binary values are shown as short hex. **CSV** and **JSON** export the page you see.

- Rows are shown only in the KUA desktop app, and only to you. An AI agent never reads rows through the viewer, whatever its connection's level. Agents read rows only with `run_read_query`, held to the connection's level.
- KUA reads the rows as the connection's write user when it has one, otherwise as its read user, always in a read-only transaction. The read user recommended above cannot read rows, by design. Add a write user in the **AI agents** tab, or grant the read user `SELECT` on the tables you want to see.
- The audit log records which table you viewed and how many rows, never their values.
- A table without a primary or unique key can be read, but the order of its rows between pages is not guaranteed.

### Editing rows

When the connection has a write user and the table has a primary or unique key, the grid can be edited. Nothing is written until you apply.

- **Double-click** a cell, or select it and press **Enter**, to edit it in place. **Tab** moves to the next cell, **Esc** cancels. Long text, values with several lines and JSON open in the editor below the grid; JSON is checked before it is kept. **NULL** sets the selected cell to NULL. **Form** shows the selected row as fields.
- **+ Row** adds a row; the columns you leave empty take their default, and auto-increment and identity columns are filled by the server. **Delete** marks the selected rows (click the row number, Ctrl to add more). **Revert** takes back the selected cell or rows, **Ctrl+Z** the last change.
- Edited cells are yellow, new rows green, deleted rows red and struck through. The bar at the bottom counts the rows with pending changes; paging, sorting and filtering wait until you apply or discard them.
- **Review and apply** (or **Ctrl+S**) shows the exact statements with their values. KUA runs them in one transaction as the write user. Each update and delete checks that the row still holds what you saw (text, numbers, dates and JSON, compared exactly); if someone changed it in between, nothing is applied and you can discard and reload.
- On a connection marked as production, you type the table name to apply.
- **Undo** in the confirmation puts the rows back as they were, deleted rows included, whole. The undo is kept encrypted on your computer for 30 days.
- A long value is loaded whole before you edit it, so a cut value is never written back. Binary and generated columns, and tables without a key, stay read-only.
- Editing is for you in the desktop app only: AI agents never write rows through the viewer. The audit log records the table and how many rows were updated, added and deleted, never their values. A refusal from the database (a foreign key, a duplicate value) is shown to you with the database's own message.

## SQL editor

**Databases → SQL** runs your own statements on a MySQL, MariaDB or PostgreSQL connection, in the KUA desktop app.

- Choose the schema: names without a schema resolve there (MySQL `USE`, PostgreSQL `search_path`).
- **Ctrl+Enter** runs the statement under the cursor, or the selected text. **Ctrl+Shift+Enter** runs every statement in order and stops at the first error, with one result tab each. Results show in a grid with the row count and the time; click a cell to see its whole value, and export the result to CSV or JSON.
- Completion (as you type, or **Ctrl+Space**) offers the schema's tables, the columns of the tables in the statement (also after an alias: `o.`), keywords and snippets: `sel`, `selw`, `cnt`, `grp`, `joi`, `exp`. **Shift+Alt+F** formats the SQL, **Ctrl+/** comments lines.
- The text you are writing and a history of the last 100 statements are kept per connection on this computer only. **History** lists them with their result; click one to load it.
- Reads run as written: `SELECT`, `WITH`, `SHOW`, `DESCRIBE`, `EXPLAIN` (and `TABLE`, `VALUES` on PostgreSQL), one statement at a time, in a read-only transaction with the viewer's user and time limit, up to 500 rows.
- **Writes are reviewed first.** One `INSERT`, `UPDATE` or `DELETE` on one table with a primary or unique key opens a review instead of running:
  - KUA locks and reads the rows the statement touches, runs it as the connection's write user and rolls it back. The review shows how many rows change, the rows before and after (changed cells marked), the rows deleted or inserted, and warns when there is no `WHERE`.
  - **Apply** runs it again and keeps it only if it touches as many rows as the review showed; otherwise nothing changes and you review it again. On a production connection you type the table name, as in the viewer.
  - **Undo** puts the rows back exactly, with the viewer's checks: a row someone changed since is not overwritten. An `INSERT` can be undone when KUA knows the new keys (PostgreSQL always; MySQL when the key is in the values, or for one row with an auto-increment key); otherwise the review says there is no undo.
  - Not accepted, because KUA could not undo them exactly: joins and several tables, `UPDATE … FROM`, `DELETE … USING`, `ORDER BY`/`LIMIT` in a write, upserts (`ON DUPLICATE KEY`, `ON CONFLICT`), `REPLACE`, `IGNORE`, changing a key column, and more than 500 rows. DDL, `CALL` and `LOAD` run from another client.
  - **Run all** stops at a write: run it on its own with **Ctrl+Enter**. The snippets `ins`, `upd` and `del` start one.
  - The preview really runs the statement, so triggers fire and sequences or auto-increment counters may advance even though the rows are rolled back.
- On PostgreSQL, KUA also refuses the functions a read-only transaction does not stop, such as `pg_terminate_backend`, `pg_sleep`, `pg_advisory_lock`, `pg_read_file` and `dblink`. A function written by the database's users still runs, and the transaction still refuses its writes.
- AI agents never run statements here. The audit log records the kind of statement, the row count and the time, never the SQL or the values.
