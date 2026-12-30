---
title: "AI Agents and MCP Server for Kubernetes, AWS and GCP"
description: "Connect Claude Code, Codex CLI, Claude Desktop, Cursor and other AI agents to KUA through its local MCP server: Advisor findings, log intelligence and KUA Applications, with changes only after you approve."
---

# AI Agents

KUA already finds problems with deterministic checks: the **Advisor** in every overview and the **log intelligence** of cached CloudWatch log groups. These two features hand those findings to a coding agent (Claude Code, Codex, ChatGPT, Cursor…) so it can fix them in your code and infrastructure.

Neither one uses AI inside KUA or calls a cloud provider: they reuse data KUA already has, so they cost nothing.

## Agent briefs

The Advisor (AWS, GCP and Kubernetes overviews, and the product lens in KUApps) and the log intelligence recommendations have two buttons:

- **Copy for AI agent**: copies a Markdown brief to the clipboard.
- **Download brief (.md)**: saves the same brief as a file.

The brief is a self-contained task, written in the app language:

| Section | Content |
| --- | --- |
| Context | Provider, account, profile, region, project, namespace, Kubernetes context or log group |
| Your task | Working rules for the agent: verify the current state first, fix by severity and root cause, change infrastructure as code instead of the console, ask before destructive or billed operations, never expose secrets, finish with a report |
| Findings / Recommendations | Severity, rule, affected resources and docs. For logs: activity, anomalies against the previous 7 days, sanitized error signatures, sensitive data found, Logs Insights queries and code snippets |
| How to verify | How to confirm the fix in KUA and with the provider CLI |

Paste it into any agent or chat. It works with every model because it is plain Markdown.

## MCP server

The KUA MCP server lets agents that support the [Model Context Protocol](https://modelcontextprotocol.io) ask KUA directly instead of pasting briefs. It runs on your machine over stdio and reads the KUA API, so **KuaDashboard must be open**.

### Tools

All tools read, except `apply_application_change`, which applies a KUApps change you approved (see Changing KUApps from an agent).

| Tool | What it returns |
| --- | --- |
| `list_profiles` | AWS, GCP and Vercel profiles (id, name, provider). When KUA has no AWS or GCP profile, it also lists the AWS CLI profiles (`~/.aws/config`) and gcloud configurations of this computer as `local:<name>`. Credentials are never returned |
| `check_profile` | Read-only access check for AWS, GCP, Vercel or a Kubernetes context. Reports connection, tested read permissions and a safe next step without returning credentials or raw provider errors |
| `aws_advisor` (Pro) | AWS Advisor findings for a profile (cached 15 min, `refresh` scans again with free APIs) |
| `gcp_advisor` (Pro) | GCP Advisor findings from the stored overview; pass `refresh: true` to force a new inventory and scan. Reports whether the snapshot is fresh, cached or stale |
| `vercel_advisor` (Pro) | Vercel Advisor findings for a profile's account or team (cached 15 min, `refresh` scans again with free Vercel API reads). Env var values are never read |
| `kubernetes_advisor` (Pro) | Kubernetes Advisor findings for the current context (optional `namespace`) |
| `list_log_groups` | CloudWatch log groups cached by KUA for a profile |
| `log_intelligence` | Brief of a cached log group: error rates, anomalies, similar errors, signatures, recommendations, queries |
| `search_logs` | Recurring errors of the cached log groups found by meaning, in any language (needs Local ML enabled in KUA); `provider: "kubernetes"` searches cached Kubernetes workloads, `provider: "docker"` with `host` cached Docker containers |
| `list_kube_log_workloads` | Kubernetes workloads whose pod logs KUA caches for the current context |
| `kube_log_intelligence` | Brief of a cached Kubernetes workload: error rates, anomalies, similar errors, recommendations, queries |
| `list_docker_log_containers` (logs) | Containers of a Docker host whose logs KUA caches |
| `docker_log_intelligence` (logs) | Brief of a cached Docker container: error rates, anomalies, similar errors, recommendations, queries |
| `list_kubernetes_contexts` | Local Kubernetes contexts (context and cluster names; no API-server addresses or credentials) |
| `kubernetes_architecture` | Read-only live inventory of workloads, Pods, Services, Ingresses, PVCs/PVs and Nodes, with health and relationships. Filter by context, namespace, resource type and limit; Secret values and event messages are omitted |
| `cloud_resource_inventory` | Read-only live inventory for AWS, GCP or Vercel using a selected profile. Search by text, filter by resource type, and use `nextCursor` to page through the same five-minute snapshot without rescanning. AWS supports region and CloudFormation stack filters, verifies the account through STS, and accepts `scan_limit` (500 by default, up to 5,000); the estimate reports the cap and source truncation. AWS regional queries skip slow IAM role-policy expansion (architecture-map previews retain it). Never changes resources or downloads Lambda code |
| `list_applications` | KUApps applications |
| `product_advisor` (Pro) | Product findings of a KUApps application |
| `get_application` | One KUA Application as KUApps shows it: identity, revision, scopes with whether this computer has a verified profile for each (never the profile itself), architecture views, resources counted by signal state and relationships by status, and warnings |
| `list_application_resources` | Its resources: portable identity, provider scope, sources, signal state (`current`, `stale`, `partial`, `no_data`, `disabled`, `error`, `no_connection`, `unsupported`) with the time of the latest data, and relationships. Filters `state` and `provider`; at most 500 (default 100), with `truncated` |
| `search_resources` | What an AWS account, GCP project or Kubernetes context holds, to attach it: by type, text, ARN (AWS) or full resource name (GCP). AWS: EC2, EBS, S3, DynamoDB, SQS, SNS, SES, Glue, Step Functions, load balancers and target groups, Route 53, CloudFront, RDS, API Gateway, EKS, ECS, EventBridge, Lambda. GCP: VMs, disks, GKE, Cloud SQL, buckets, Pub/Sub, Cloud Run, Functions, Firestore, Memorystore, Workflows, Scheduler, Tasks, BigQuery. Kubernetes: workloads, CronJobs, Jobs, Services, Ingresses, PVCs, PVs (with their EBS volume or disk) and Nodes (with their instance). Each item has the exact `attach` input. List/Describe only, no cost |
| `recommend_application_resources` | What else belongs to an application, with evidence and confidence: Step Functions definitions, Lambda environment, load balancer target groups, EC2 volumes, and for Kubernetes the EKS cluster, node instances and workload → PVC → PV → volume. Released volumes are flagged to review. Nothing is attached |
| `preview_application_change` | What a change to a KUA Application would do, as a plan to approve |
| `apply_application_change` | Applies an approved plan (needs Allow agents to change KUApps) |
| `get_application_change` | The outcome of a plan, for a lost response |
| `get_architecture_graph` | One architecture view of the application (default the first): nodes, hidden nodes, relationships with status, confidence, human decision and evidence kinds. It is the stored view at its revision, not a live read |
| `list_database_connections` | MySQL, MariaDB, PostgreSQL, SQL Server and Redis connections (id, name) with the level you allow agents, whether they are production, and the schemas agents may read rows from. No server is contacted |
| `describe_database` (level 1) | Schemas and tables with sizes; with `schema`, its columns, indexes and foreign keys (`table` keeps one table). Never rows |
| `database_health` (level 1) | Connections, processes (never their statement text), lock waits and the slowest normalized statements |
| `list_redis_keys` (level 1) | Redis and Valkey: one page of key names with type, TTL and size, by `SCAN` (never `KEYS`), never values |
| `read_redis_value` (level 2) | Redis and Valkey: the value of one key, cut to a size, with sensitive keys and fields masked |
| `database_advisor` (level 1) | The MySQL advisor's findings with their evidence and suggested statements (see [MySQL advisor](advisor.md#mysql-advisor)) |
| `database_workload` (level 1) | The workload KUA recorded while open: load, connections and the normalized statements that cost most |
| `explain_query` (level 2) | The plan of one SELECT, as the classic EXPLAIN table |
| `run_read_query` (level 2) | One checked SELECT, SHOW, DESCRIBE or EXPLAIN: read-only, row and size limits, sensitive columns masked |
| `preview_database_change` (level 3) | Proposes one change: KUA rehearses it, rolls it back, and waits for you to approve it in the desktop app |
| `get_database_change` | The state of a proposed change: pending, applied, aborted, failed, rejected, expired, cancelled (its connection was deleted) or unknown |
| `list_docker_hosts` | Docker and Podman hosts (id, name, transport) with what you allow agents: `off`, `inventory` (default), `logs` or `actions`, each including the ones before. Never credentials |
| `docker_inventory` (inventory) | A host's engine and totals, containers, Compose projects, images, volumes or networks (`section`, `filter`) |
| `docker_container` (inventory, logs) | One container's configuration with sensitive env values masked; with `logs: true` and a host that allows logs, its last log lines and a stats sample |
| `docker_advisor` (Pro, inventory) | Docker Advisor findings for a host (see [Docker advisor](advisor.md#docker-advisor)), cached 5 min |
| `request_docker_action` (Pro, actions) | Requests start, stop, restart or remove of a container, or a cleanup of stopped containers, untagged images and unused volumes, with a reason. Nothing runs: you approve or reject it in the desktop app (see [Docker hosts](docker.md#requests-from-ai-agents)) |
| `get_docker_action` | The state of a requested action: pending, applied, partial (a cleanup skipped items used again), failed, rejected, expired or cancelled; without an id, the host's requests |

Advisor and log tools accept `format` (`markdown` by default, or `json` for the raw data) and `lang` (`en` or `es`). `profile` takes a KUA profile id or name, or the name of an AWS CLI profile or gcloud configuration of this computer (for example `prod`), so the agent can work before the profile is added to KUA. It can be omitted when there is only one profile of that provider.

### Turning agents off

**AI agent access (MCP)** turns agents on or off on this computer, from the KUA tray icon or **Connect an AI agent**. It is on by default. Off, KUA refuses every request from the MCP server (`AGENTS_DISABLED`, except discovery through `/api/health`) and the agent tells you where to turn it back on. The switch is stored on this computer, and an agent cannot change it. The tray panel also shows when the last agent request arrived.

### What only the desktop app does

KUA's local API has no sign-in: any program that runs as you on this computer can call it. So actions that widen what agents may do, or that hand out secrets, are taken only by the KUA desktop app:

- turning **AI agent access (MCP)** on, or letting agents change KUApps;
- raising what agents may do on a MySQL connection: a higher level, **DDL in production**, more or all schemas, fewer masked columns, production to another environment, or changing the host, users, passwords or TLS of a connection agents may use. This holds for the connection form, `.env` imports and imports from AWS or GCP secrets;
- widening what agents may do on a Docker host (from nothing to the inventory, to logs, to requesting actions), and running or approving a Docker action;
- exporting a profile with its secrets;
- undoing a MySQL change.

The desktop app makes a new random token each time it starts. It gives the token to its own window and to the KUA server through Electron's process channel, never in the environment, where other programs could read it. Without it (the browser build, `curl`, an agent with a shell) these actions answer `DESKTOP_REQUIRED`. Lowering is always allowed: turning agents off, a lower level, fewer schemas, more masked columns.

What the token does and does not stop: it stops an agent that reaches KUA only through MCP or HTTP, and any program that calls the API without the desktop app. A program that can run any code as you can still start its own copy of the KUA server on your data, or read your files, as you can. Nothing in KUA stops that; your operating system's accounts do. Raising the level of a connection also accepts whatever its settings are at that moment, even ones changed while it was at level 0: check them in the form before raising it.

### Plugins that are off

The tools of a provider whose plugin is off in **Plugins/Connections** (Vercel, Databases and Docker today) are not offered to agents: `vercel_advisor` and the MySQL tools leave the tool list and `vercel` leaves the provider choices of `list_profiles` and `cloud_resource_inventory`. Calling them anyway answers `PLUGIN_DISABLED` with where to turn the plugin on. If KUA cannot say which plugins are on, the whole list is offered, as before.

### Reading MySQL from an agent

Each MySQL connection has a level for agents, chosen in the **AI agents** tab of the connect dialog or in **Databases → Overview**, and off (0) by default. Only you change it; an agent that needs more is refused with the level it needs, and told not to retry until you raise it.

| Level | The agent may | Plan |
| --- | --- | --- |
| 0 · Off | Nothing | Every plan |
| 1 · Structure | `describe_database`, `database_health`, `database_advisor`, `database_workload`: no values | Every plan, Free included |
| 2 · Read | Also `explain_query` and `run_read_query` | Pro and Team |
| 3 · Request writes | Also `preview_database_change`: changes you approve in KUA (see [Proposing MySQL changes](#proposing-mysql-changes)) | Pro and Team |

**Plans.** On Free, agents work at level 1 on every connection: they see the structure, health, advisor and recorded workload, never values. A connection set to 2 or 3 keeps that setting, and `list_database_connections` tells the agent it is limited to 1 (`agentLevelLimit`). Reading rows, `EXPLAIN` and requesting changes answer `PLAN_REQUIRED`, and the agent is told to tell you instead of retrying. You read and edit rows yourself in the [data viewer](../guide/credentials.md#data-viewer) and the SQL editor on every plan. Other agent tools still need Pro or Team.

A read goes through several layers, so none of them has to be perfect:

1. **The MySQL user.** Its grants are the hard limit. For level 1 it needs `REFERENCES` on a schema; for level 2, `SELECT` on what agents may read. Do not grant `EXECUTE` on functions that run as a more powerful definer: a read-only transaction does not stop `SET GLOBAL` or temporary tables.
2. **The session.** KUA opens a `READ ONLY` transaction with a 10-second limit and closes it after each call, so a function that writes fails. The driver refuses several statements.
3. **The statement.** KUA accepts only `SELECT`, `WITH … SELECT`, `SHOW`, `DESCRIBE` and `EXPLAIN`, one per call. It refuses block comments (MySQL runs `/*! … */` and `/*+ … */` as code), `INTO`, `LOAD_FILE`, `SLEEP`, `BENCHMARK`, `GET_LOCK`, `FOR UPDATE`/`FOR SHARE`, sequences, writes, the statements of other sessions (`PROCESSLIST`, `SHOW ENGINE`, `SHOW PROFILE`) and the `performance_schema`, `sys` and `mysql` schemas. The session's `sql_mode` is set so MySQL reads quotes and backslashes as KUA's checker does.
4. **The answer.** At most 500 rows (100 by default; KUA writes the `LIMIT` the server applies) and about 256 KiB. Columns whose name looks sensitive (email, password, token, rut, card, phone, address, birth date…) come as `[masked]`, plus the name parts you add in **More columns to mask**. With **Schemas agents may read rows from**, a statement that names another schema is refused (every table is written with its schema, since none is selected). A server error that could carry a value, such as an `EXTRACTVALUE` error, comes back as its code only.

**PostgreSQL at level 2.** `run_read_query` and `explain_query` work on PostgreSQL connections, with their own checks. They are the SQL editor's guard, which knows PostgreSQL strings (`E''`, `$tag$`) and nested comments, plus three layers for agents:
- A schema written before a dot that is not in **Schemas agents may read** is refused before anything runs. Unqualified names resolve only in those schemas (the transaction's `search_path`).
- Every column of the answer is traced to its table by OID. A column from a schema outside the list, or from `pg_catalog` or `information_schema`, refuses the whole answer. Sensitive columns are masked by their own name and by the name of the column they come from, so an alias does not unmask them.
- `SELECT`s read through a cursor, so the server stops after the rows asked for.

A read-only transaction does not stop every function with an effect, so `pg_terminate_backend`, `pg_cancel_backend`, `pg_sleep`, advisory locks, `pg_read_*`, `dblink`, `set_config` and `nextval` are refused by name. A view in an allowed schema still reads what its owner wrote it to read.

**PostgreSQL at level 3.** `preview_database_change` takes one `INSERT`, `UPDATE` or `DELETE` on one PostgreSQL table, with the same approval as MySQL: the request waits in **Requests** until a person approves it in the desktop app. The write is the SQL editor's:
- The table needs a primary or unique key, and the change touches at most 500 rows.
- Its rows are locked and read whole first.
- It cannot change a key column, and `RETURNING`, `ON CONFLICT` and DDL are refused.

On top of that, for agents:
- The table is written with its schema.
- Every schema the statement names, and every schema a foreign key cascades into, must be in **Schemas agents may read**.
- A subquery is refused. The read user must be able to read the table with the same `WHERE`, so a change never reads what a level-2 read could not.

The rehearsal runs with the write user in a transaction that rolls back, triggers and cascades included, and shows up to 5 rows before and after, masked. Approving checks the statement again. It aborts if the rows changed since the rehearsal, if an `UPDATE` would give other values, or if it touches another number of rows. Applied changes keep an undo, sealed like the data viewer's. The undo is a new request, and it aborts if those rows were written again since.

**Redis and Valkey at levels 1 to 3.** Redis and Valkey connections offer every level. A connection can be one server or a master behind Sentinel: the connect dialog takes the first sentinel's host and port, more sentinels, the master's name and the sentinels' own user and password. KUA asks the sentinels where the master is and connects to it. A connection can also be a Redis Cluster: the dialog takes one node and, optionally, more. KUA asks them for the masters and their slots, reads every master for the overview, health and advisor (memory checks look at the fullest master), walks the keys master by master, and sends each value read and approved change to the master that owns the key. A cluster has database 0 only. Sentinel and Cluster connections cannot use an SSH tunnel or a proxy yet.

**SQL Server at levels 1 to 3.** A SQL Server connection (engine `mssql`: SQL Server, Azure SQL, RDS or Cloud SQL for SQL Server) works like PostgreSQL. At level 1 agents get its structure, health, advisor and recorded workload, never values. At level 2, `run_read_query` takes one `SELECT` or `WITH … SELECT` with T-SQL checks: no `SELECT INTO`, `EXEC`, `OPENROWSET`, `OPENQUERY`, `xp_` or `sp_` procedures, lock hints, `WAITFOR`, `NEXT VALUE FOR`, variables or temporary tables. It runs in a transaction KUA rolls back, with `SET ROWCOUNT`. Three-part names (another database), `sys` and `INFORMATION_SCHEMA` are refused, and so is any column whose real origin, as `sys.dm_exec_describe_first_result_set` reports it, is outside the schemas the connection lets agents read. Sensitive columns are masked by their name and their origin's. `explain_query` returns the estimated plan of `SHOWPLAN_TEXT`, one line per operator, without running the query. At level 3, `preview_database_change` takes one `INSERT`, `UPDATE` or `DELETE` on a keyed table named `schema.table`, without subqueries, `TOP`, `OUTPUT`, table hints or `MERGE`. KUA locks its rows with `UPDLOCK, HOLDLOCK` and rehearses it as the write user, triggers and cascades included. The request lists those triggers and refuses a cascade into a schema agents may not use. You approve it under **Requests** and can undo it.

**RDS and Aurora: import and IAM sign-in.** The connect dialog's **Import from AWS** lists the RDS instances and Aurora or DocumentDB clusters an AWS profile sees in a region. It uses `DescribeDBInstances` and `DescribeDBClusters`, which AWS does not bill. Picking one fills the engine, host, port, database, name, group (`AWS/<profile>/<region>`) and TLS; nothing is created in AWS, and the person still picks the user. Aurora members are reached through their cluster's endpoint. MySQL, MariaDB and PostgreSQL connections can sign in with **AWS IAM** (`DB_AUTH=aws-iam`, `DB_AWS_PROFILE`, optional `DB_AWS_REGION`). Instead of a stored password, KUA signs a 15-minute token for each session with the profile, locally and at no cost, and keeps it for 10 minutes. The token travels as the password, so TLS cannot be off; the write user signs in the same way. If the server refuses the token, the error says the profile needs `rds-db:connect` on that user and how to set the user up for IAM. RDS, Aurora and DocumentDB certificates are signed by Amazon's own CAs: KUA verifies those host names with Amazon's global bundle (`lib/databases/certs/rds-global-bundle.pem`) unless the connection brings its own CA; China and GovCloud regions need their own bundle pasted as the CA. A private database is reached through an SSH tunnel or through **AWS Systems Manager** (`DB_TRANSPORT=ssm`, `DB_SSM_TARGET`): KUA starts a Session Manager port-forwarding session (`AWS-StartPortForwardingSessionToRemoteHost`) through an instance with the SSM agent, using the connection's AWS profile (the one that signs IAM tokens), and hands the data channel to AWS's `session-manager-plugin`, which must be installed. The plugin listens on 127.0.0.1 while the connection is in use and the session ends after a minute idle; TLS and IAM tokens still use the database's own host name. The profile needs `ssm:StartSession` on the instance and the document; Session Manager has no charge per session. **Cloud SQL:** **Import from GCP** lists the Cloud SQL instances of a GCP profile's project (stored service account or local gcloud configuration) with `sqladmin instances.list`, which Google does not bill, and fills the address (public IP, else private), port, name, group (`GCP/<project>/<region>`) and the instance's own server CA. Its certificate names the instance rather than the address, so TLS is `verify-ca`. MySQL and PostgreSQL connections can sign in with **GCP IAM** (`DB_AUTH=gcp-iam`, `DB_GCP_PROFILE`): the profile's OAuth access token is the password of an IAM database user (the account must be added to the instance and hold `roles/cloudsql.instanceUser`; a service account's user name drops `.gserviceaccount.com`), always over TLS. **Managed caches:** in a Redis connection, Import from AWS lists ElastiCache replication groups and serverless caches (Redis OSS and Valkey) and MemoryDB clusters, and Import from GCP lists Memorystore for Redis instances, with free Describe and list calls; a service the profile cannot list (MemoryDB is not in every region) is skipped without hiding the others. Picking one fills the endpoint (the configuration endpoint for cluster mode), port, cluster mode, group and TLS; Memorystore's private IP verifies against the instance's own CA (`verify-ca`). KUA never reads an AUTH token or password: the dialog says whether to type an AUTH token or an ACL user. **Cloud SQL Auth Proxy:** a MySQL or PostgreSQL connection can reach Cloud SQL through Google's proxy (`DB_TRANSPORT=cloudsql-proxy`, `DB_CLOUDSQL_INSTANCE` = the connection name, `DB_GCP_PROFILE`, optional `DB_CLOUDSQL_PRIVATE_IP`) with no authorized network, client certificate or CA. KUA runs `cloud-sql-proxy` v2 (listed in System tools) on 127.0.0.1 only while the connection is in use, gives it the profile's access token in its environment (never in its arguments) and restarts it with a fresh token after 45 minutes; the proxy encrypts the hop, so the local link is plain. With GCP IAM sign-in the proxy signs in for KUA (`--auto-iam-authn`) and no password is sent. The profile needs `roles/cloudsql.client`. IAM sign-in for ElastiCache comes in a later step of #551.

**ElastiCache and MemoryDB: IAM sign-in.** A Redis or Valkey connection to ElastiCache (node-based or serverless) or MemoryDB can sign in with **AWS IAM** instead of a password. It uses `DB_AUTH=aws-iam` with `DB_AWS_PROFILE`, an optional `DB_AWS_REGION`, and `DB_CACHE_NAME` and `DB_CACHE_KIND`: the replication group, serverless cache or cluster name, and its kind (`elasticache`, `serverless` or `memorydb`).

For each session KUA signs a 15-minute token with that profile and keeps it for 10 minutes. The token is a SigV4 presigned `connect` request, signed on this computer at no cost, and it is never stored. TLS stays on.

The user must be an IAM-enabled user of the cache's user group, with the same user id and user name. The profile needs `elasticache:Connect` (or `memorydb:Connect`) on the cache and on the user. A refused sign-in says so.

Importing a cache from AWS fills the name, the kind, the profile and the region. Approved changes sign in as the write user with their own token. Sentinel has no IAM sign-in, since ElastiCache has no Sentinel.

**Linked to KUApps:** a connection imported from AWS or GCP remembers the resource it came from (`DB_CLOUD_RESOURCE`: the ARN of the RDS instance, of the Aurora cluster and its instances, of the ElastiCache or MemoryDB cache, or the Cloud SQL key `projects/<project>/instances/<name>`). The resource inspector of a KUApps application that holds that resource offers **Open in Databases**, which opens the connection. The dialog shows the link and can remove it; nothing else changes on the connection or the application. Agents never import: the route answers only the person's dialog.

**MongoDB, Atlas and DocumentDB at levels 1 to 3.** MongoDB connections (engine `mongo`) offer every level: structure at 1, documents at 2 and approved changes at 3. A connection is one host, a replica set (more hosts and its name) or a `mongodb+srv` name; the user authenticates against `admin` unless the connection names another database. Through an SSH tunnel or a proxy a connection reaches one host directly. At level 1 agents see:

- **Overview:** the server (MongoDB, Atlas or DocumentDB, version, standalone, replica set or sharded), connections, memory, the WiredTiger cache, operation counters, the replica set members with their lag, and the databases with their size.
- **Structure** (`describe_database` with a database name): each collection's documents, sizes and indexes with how often each was used since the server started, and the field paths and types of 20 sampled documents of the largest 30 collections. The server turns each sampled document into its field names and types (`$sample` and `$project`), so no value leaves it.
- **Health:** the operations running now (kind, collection, duration, plan, never their command) and, where the profiler is on, its slow entries with the field names of their filter, never the values. KUA's own reads are left out.
- **Advisor:** unused and redundant indexes, big collections with the `_id` index only, `COLLSCAN` queries, filters that come back often with no index starting with their fields, queries that examine far more documents than they return, long operations, connections near the limit, a dirty cache, queued operations, replica set members down or lagging, and a production database on one server. The query checks need the profiler on (`db.setProfilingLevel(1, { slowms: 100 })`); without it they say so.
- **Documents (level 2, Pro or Team):** `find_documents` reads one collection with a filter, projection, sort, skip and limit (at most 100), or a pipeline of read-only stages, in relaxed Extended JSON, cut to about 256 KiB. Fields whose names look sensitive (password, token, email…, plus the names the user adds in the connection) come back as `[masked]`. As with MySQL, agents may filter and sort by them (a filter still tells whether a value matches), but not copy them under another name, such as `{ $project: { x: '$password' } }` or a `$group` on them, since the copy would come out unmasked. The admin, config and local databases, `system.*` collections and databases outside the connection's list are refused. Each read stops after 10 seconds and is recorded in the audit log.
- **Changes (level 3, Pro or Team):** `preview_database_change` takes one `insertOne("db", "collection", {…})`, `updateOne("db", "collection", {"_id": …}, {"$set": {…}, "$unset": {…}, "$inc": {…}})` or `deleteOne("db", "collection", {"_id": …})`, in Extended JSON. Updates take only those three operators, with no upsert and no change to `_id`. KUA adds an ObjectId `_id` to an insert that has none, so the approved text names the exact document. The connection's write user (give it `readWrite` on the databases agents may change, and nothing more) reads the document, and the request shows it before and as KUA expects it after, with sensitive fields masked. The person approves it in the desktop app (Databases → Requests). The write then matches only the exact document that was shown (`$expr` on `$$ROOT`), so a document written in between aborts the change and nothing is written. Each applied change keeps the document before and after in the sealed undo store (up to 1 MiB) and can be undone, unless the document was written again since.

KUA refuses writes, `$out`, `$merge`, `$lookup`, JavaScript (`$where`, `$function`, `$accumulator`) and administration commands before sending them. A user with `clusterMonitor` and `read` on the databases (or `readAnyDatabase`) reads everything at level 1:

```js
db.getSiblingDB('admin').createUser({ user: 'kua_ro', pwd: '…', roles: ['clusterMonitor', 'readAnyDatabase'] })
```

**SQLite files at levels 1 to 3.** A SQLite connection (engine `sqlite`) is a database file on this computer, chosen with the desktop app's file picker or typed as an absolute path; it has no server, user, TLS or tunnel. KUA opens it read-only in a separate process: nothing changes the file, its journal or its WAL, a file another program is writing is read as of its last commit, and a statement that runs past the time limit ends with that process. KUA checks the file is SQLite by its header and never opens its own databases (`KUA_DATA_DIR` or `~/.kuadashboard`). Agents get every level. At level 3 (Pro or Team), `preview_database_change` takes one INSERT, UPDATE or DELETE on a keyed table of `main`, as on PostgreSQL: no subqueries, no `INSERT OR …`, at most 500 rows. The writer rehearses it in a transaction that rolls back, triggers included, and the request lists those triggers and any foreign keys that cascade from the table. The person approves it in the desktop app under Requests. KUA copies the file before applying the change or its undo, and the change aborts when the rows changed since. Only a connection that allows changes to its file can apply one; otherwise the request shows the rows it would touch, counted by the reader. The person may change the file from the data viewer and the SQL editor when its connection allows changes (off by default): each change is reviewed like on the other engines, runs in a separate writable process inside `BEGIN IMMEDIATE`, and can be undone; before applying it KUA copies the file with `VACUUM INTO` to `sqlite-backups` in its data folder, keeping the last five copies of each file (files over 2 GiB are changed without a copy, and the answer says so). The SQL editor also refuses `ATTACH`, `PRAGMA`, `INSERT OR …`, upserts and file functions such as `readfile`. At level 2 (Pro or Team), `run_read_query` runs one statement that reads rows (SELECT, WITH … SELECT, a read-only PRAGMA) and `explain_query` shows SQLite's query plan. The reader, not a parser, decides what runs: it refuses any statement SQLite does not report as read-only, and several statements at once. Answers stop at the row limit and about 256 KiB, and columns whose names, or the table columns they come from, look sensitive are masked, aliases included. At level 1 agents see:

- **Structure** (`describe_database` with schema `main`): tables and views, columns with their keys, indexes (partial ones with their condition) and foreign keys. Row counts come from `ANALYZE` statistics when the file has them; KUA never counts rows.
- **Health:** the file's size, pages, free pages, journal mode, WAL size, auto vacuum and encoding.
- **Advisor:** foreign keys with no index on the child's columns, redundant indexes, tables without a primary key, free pages over a quarter of the file, a WAL larger than the file, and missing `ANALYZE` statistics.

In the desktop app the person also browses rows in the data viewer and runs `SELECT`, `WITH`, `VALUES` and `EXPLAIN` in the SQL editor; KUA checks each statement reads rows and changes nothing before running it.

**Firestore databases at levels 1 to 3.** A Firestore connection (engine `firestore`) shows one Firestore database of a GCP profile KUA already has: one stored in Profiles, or `local:<config>` from gcloud. The project is the profile's unless the connection names another, and the database is `(default)` unless it names another. It asks for no new credentials, and it takes no tunnel. For local work it also connects to the Firestore emulator on this computer (`localhost:<port>`, with a project id), which needs no profile. KUA never reads a document at level 1. Agents see at level 1:

- **Structure** (`describe_database`): without `schema`, the database settings (type, location, edition, point-in-time recovery, delete protection), its root collections, composite indexes (fields, scope and state) and TTL policies. With `schema` set to a collection id, that collection group's indexes and TTL policies.
- **Health:** the settings and the composite indexes that are not ready.
- **Advisor:** point-in-time recovery off, production databases without delete protection, indexes that need repair or are still building, redundant indexes, the composite index limit (200 without billing, 1,000 with it) and TTL policies that need repair. Usage and query costs need Cloud Monitoring or Query Insights, which the advisor does not read.

**Cost:** the settings, indexes and TTL policies come from the Admin API, which Google's pricing does not list as billed. Root collections come from `listCollectionIds`, which Firestore bills as one document read per page of up to 300 collections: $0.03 per 100,000 reads in us-central1, so about $0.0000003 per read of the overview. Each answer carries the reads it made and their cost. The Cloud Datastore Viewer role (`roles/datastore.viewer`) covers every level-1 read. That role can also read documents; KUA does not at level 1. The emulator costs nothing, and it has no Admin API, so it shows collections only.

**Level 2 (Pro or Team): documents.** `read_firestore_documents` reads documents. KUA builds each request from a few checked fields:

- `get`: one document by path, nested ones included (`users/u1/notes/n1`);
- `query`: documents of one collection, or of every collection with that id (`group`), with `where` filters (`==`, `!=`, `<`, `<=`, `>`, `>=`, `array-contains`, `in`, `not-in`, `array-contains-any`), `orderBy`, `select` and `limit` (default 20, at most 100); a sealed `cursor` reads the next page;
- `count`: how many documents match, without reading them;
- `collections`: the subcollections of a document.

Fields whose names look sensitive come back `[masked]`, nested ones too, and so do the names in the connection's masked fields. **These reads are billed by Google:** one document read per document returned, and one per query that returns nothing; a count costs one read per 1,000 index entries, and listing subcollections one per page. That is $0.03 per 100,000 reads in us-central1. Each answer and the audit log carry the reads and their cost.

**Level 3 (Pro or Team): approved document changes.** `preview_database_change` takes one of three statements:

- `createDocument("orders/o9", {…})` adds a new document and never overwrites one;
- `updateDocument("orders/o1", {"set": {…}, "remove": […], "increment": {…}})` changes field paths such as `address.city`;
- `deleteDocument("orders/o1")` deletes one document.

Values are plain JSON, with `{"$timestamp": "…"}` for a timestamp. The connection's **write profile** reads the document. That is a GCP profile with `roles/datastore.user`, or "the emulator" on an emulator connection. KUA then shows the document before and as it will write it, with sensitive fields masked, and the estimated cost. A person approves it in the desktop app. Firestore writes only if the document still has the update time that was shown, so a document written in between aborts the change.

Each applied change can be undone, with the same check on what the change left. Google bills a change as one read when it is proposed, and one read plus one write or delete when it is applied: about $0.0000015.

**DynamoDB tables at levels 1 to 3.** A DynamoDB connection (engine `dynamodb`) shows the tables of an AWS profile KUA already has, stored in Profiles or `local:<name>` from `~/.aws`, in one region (the profile's when empty). It asks for no new credentials, and it takes no tunnel. An endpoint is accepted only for DynamoDB Local on this computer (`http://localhost:8000`) or an `https://…amazonaws.com` endpoint, so the profile's credentials go nowhere else. At level 1 KUA makes only calls DynamoDB does not bill: `ListTables`, `DescribeTable`, `DescribeContinuousBackups`, `DescribeTimeToLive` and `DescribeLimits`, which is also the IAM policy it needs (the person's PartiQL editor adds `dynamodb:PartiQLSelect`; agents never send PartiQL). At level 1 it never runs `Query`, `Scan` or `GetItem` and never reads an item. At level 2 (Pro or Team), `read_dynamodb_items` reads items of one table: `get` one item by key, `query` one partition (optionally on an index) or `scan`. KUA builds the request itself from a few checked fields, reads at most 100 items and one page (1 MB), eventually consistent unless the agent asks otherwise, and masks attributes whose names look sensitive, nested ones too. **These reads are billed by AWS:** on demand, $0.125 per million read request units in us-east-1 (an eventually consistent read of 8 KB is one unit, so a full 1 MB page costs about $0.000016); a provisioned table takes them from its read capacity, which the application also uses. Each answer, and the audit log, carry the units DynamoDB reported and their cost; DynamoDB Local costs nothing. Level 2 also needs `dynamodb:GetItem`, `dynamodb:Query` and `dynamodb:Scan` in the profile's IAM policy. Agents see at level 1:

- **Structure** (`describe_database`): without `schema`, the tables with their partition and sort keys, capacity mode, item count and size as DynamoDB reports them (it updates them about every six hours), global and local indexes with their projection, point-in-time recovery, TTL, deletion protection, streams and replicas; with `schema` set to a table name, that table with its attribute definitions.
- **Health:** the account's read and write capacity limits in the region.
- **Advisor:** tables without point-in-time recovery (high in production), production tables without deletion protection, tables or indexes not `ACTIVE`, provisioned capacity at 80 % or more of the account limit, and global indexes with projection `ALL` on tables of 1 GiB or more. Consumed capacity and unused indexes need CloudWatch metrics, which are billed: the advisor says it did not read them.

**Level 3 (Pro or Team): approved item changes.** `preview_database_change` takes one `putItem("table", {item})`, which adds a new item and never overwrites one, one `updateItem("table", {key}, {"set": {…}, "remove": […], "add": {…}})` on top-level attributes other than the key, or one `deleteItem("table", {key})`. Values are plain JSON. The connection needs a **write profile**: an AWS profile chosen in its AI agents tab that reads and writes items only for approved changes. Give it `dynamodb:DescribeTable`, `GetItem`, `PutItem`, `UpdateItem` and `DeleteItem` on the tables agents may change. DynamoDB has no rollback, so KUA does not rehearse the change. The write profile reads the item (strongly consistent), and the request shows it before and after, with sensitive attributes masked, along with the estimated cost. When the person approves it in the desktop app, KUA reads the item again and writes with a condition that every attribute still holds the value shown, so an item written in between aborts the change. Each applied change can be undone with the same check. **Changes are billed by AWS:** one strongly consistent read when the change is requested, another when it is applied, and one write unit per KB of the larger of the item before and after. On demand in us-east-1 that is $0.125 per million read units and $0.625 per million write units, about $0.00000088 to change a 1 KB item; DynamoDB Local costs nothing.

- `describe_database` without `schema` gives the server, memory, clients and keyspace. With `schema` `db0`, `db1`… it gives a first page of key names, grouped by prefix.
- `database_health` gives the slow log by command name and duration, never its arguments, plus a summary of clients (never their addresses) and latency events.
- `list_redis_keys` walks the keyspace with `SCAN` and stops at its count, and its cursor continues from there. `KEYS` is never used.
- `database_advisor` checks memory against `maxmemory`, eviction, fragmentation, big keys and keys without TTL in a sample, slow and blocking commands, connections, persistence and the hit rate.
- `read_redis_value` (level 2, Pro or Team) reads one key. A string comes back up to 4 KiB; a list, set, sorted set, hash or stream gives its first 100 items, each up to 512 bytes, with the full size. Binary data comes back as base64. A key whose name looks sensitive (password, token, session, email…), and hash or stream fields with such names, come back as `[masked]`, as do the names you add in the connection's masked columns. Module types (JSON, time series) are not read.

- At level 3, `preview_database_change` takes one command: `SET "key" "value" [EX seconds]`, `DEL "key"` or `EXPIRE "key" seconds`. Keys and values are bare words or JSON strings.
  - `SET` writes a string and never replaces a key of another type. Without `EX` it removes the key's TTL, and the request says so.
  - `DEL` deletes one key, a collection of at most 10,000 items.
  - The write user reads the key when the change is requested, and the request shows it now and after. There is no rehearsal: Redis has no rollback. Instead, when you approve it in Databases → Requests, KUA watches the key, checks it is still as it was, and runs the command in one `MULTI`/`EXEC`. A key written in between aborts the change.
  - KUA keeps the key as it was (its `DUMP`, encrypted, 30 days, up to 10 MiB). Undo proposes a `RESTORE` (or a `DEL` for a key the change created), approved like any other; it aborts if the key was written again since.

In the desktop app, a click on a key in Databases → Keys shows its value to you, in bigger pages that continue, and nothing masked. It reads with the connection's write user when there is one. Like the table viewer, it works only in the desktop app.

KUA runs only read commands on Redis: `FLUSHALL`, `FLUSHDB`, `CONFIG SET`, `DEBUG`, `KEYS` and scripts are refused before they reach the server. Values are read only at level 2, and only with bounded commands (`GETRANGE`, `LRANGE`, `HSCAN`, `SSCAN`, `ZRANGE`, `XRANGE` with a count), never `GET` or `HGETALL`. Give KUA an ACL user that can only read metrics and key metadata:

```
ACL SETUSER kua_ro on >password ~* resetchannels -@all +info +ping +select +scan +type +pttl +ttl +memory|usage +memory|stats +slowlog|get +slowlog|len +client|list +latency|latest +config|get +acl|whoami +dbsize
```

For level 2, add the bounded value reads: `+strlen +getrange +llen +lrange +hlen +hscan +scard +sscan +zcard +zrange +xlen +xrange`.

The command editor in the workspace (yours, not agents') reads with the same read user. It needs the level 2 reads plus `+exists +hget +hmget +hstrlen +hexists +sismember +zscore +zrank +zscan +xrevrange`.

For level 3, give the connection a separate write user, limited to the keys agents may change (`~prefix:*`). It needs the level 2 reads plus `+set +del +expire +dump +restore +watch +unwatch +multi +exec +discard`.

`explain_query` is level 2 and not 1 because a plan can reveal values: a condition on one row can turn into "Impossible WHERE", one bit at a time. The level is checked on every call to `/api/cloud/mysql/query` and `/explain`, also without the MCP server's header.

Masking by name is not perfect: an expression or an alias can carry a value under another name. What an agent reads is sent to its model provider. Every agent read and refusal is in the audit log (category MySQL, actor MCP) with its statement, row count and masked columns, never the values.

### Proposing MySQL changes

At level 3, an agent can propose a change with `preview_database_change`. Only you apply it, in the KUA desktop app. No tool or HTTP route applies a change, so `confirm: true` from an agent does nothing, and an agent cannot reject one either. The agent reads the outcome with `get_database_change`.

The connection needs a second MySQL user for writes (**Changes approved in KUA** in the connection form). KUA uses it to rehearse a change and to apply the ones you approve. Give it only the grants your changes need, for example `GRANT SELECT, INSERT, UPDATE, DELETE, TRIGGER ON shop.* TO 'kua_rw'@'%';`. It needs `SELECT` to lock and compare the rows a change touches. MySQL lists a table's triggers only to a user with `TRIGGER` on it: grant it so KUA sees them. KUA never creates a trigger.

1. **The statement.** One `INSERT`, `UPDATE`, `DELETE` or `REPLACE` on one table written with its schema, or `CREATE TABLE`, `CREATE INDEX`, `ALTER TABLE`, `DROP INDEX`, `ANALYZE TABLE`, `OPTIMIZE TABLE` or `SET PERSIST` of [a few server settings](advisor.md#mysql-advisor), at most 4,000 characters, so you can read all of it. `DROP TABLE`, `TRUNCATE`, `GRANT`, `RENAME`, partitions, `CREATE TABLE … SELECT`, engines other than InnoDB, procedures, several tables or several statements are for a person to run. `UPDATE` and `DELETE` work only on InnoDB tables and touch at most 10,000 rows. `LIMIT` needs `ORDER BY`.
2. **Same result when you approve it.** A change cannot depend on when or how it runs. Time and random functions (`NOW()`, `RAND()`, `UUID()`), variables (`@x`, `@@x`), session functions (`USER()`, `CONNECTION_ID()`), sequences and stored functions are refused: the agent writes the value itself. Invisible and direction-changing characters are refused too.
3. **What it reads.** Before anything runs, KUA reads what the change reads with the read user: its `WHERE`, the values it writes and any subquery. A change cannot read a table, or show a value, that the read user could not read at level 2.
4. **The rehearsal.** KUA counts the rows and shows up to 5 of them before and after, masked as for reads, and the plan. It runs the change in a transaction it rolls back, and keeps a fingerprint of the rows it touches, before and after. DDL is not rehearsed, because MySQL commits it at once. A table with triggers is not rehearsed either, because a trigger can write where a rollback does not reach. Foreign keys that cascade are listed, and refused when they reach a schema agents may not use. A production connection refuses DDL unless **DDL in production** is Yes.
5. **The risk.** Production, DDL, no `WHERE`, more than 1,000 rows, triggers, cascades, a table copy or no rehearsal make a change high or medium risk.
   For DDL, KUA estimates how MySQL runs it online, from the server version and the table's columns: **INSTANT** (metadata only), **INPLACE** (no table copy, maybe a rebuild) or **COPY** (the table is copied and writes wait), and the lock: none, shared (writes wait) or exclusive. MySQL has no dry run for `ALTER TABLE`, so this is an estimate. To be sure, write `ALGORITHM=INSTANT` or `ALGORITHM=INPLACE, LOCK=NONE` in the statement: MySQL then refuses it instead of running it slower or with more locking.
6. **Your approval.** The request appears in **Databases → Requests**, with a count on the sidebar and a system notification. **Approve and apply…** opens a confirmation from the desktop app with the whole statement, the environment, the rows, cascades and triggers. The agent's reason comes last, marked as not checked. The browser can read and reject requests, but it cannot approve them. When several requests wait on the connection, **Approve all (N)…** shows them in one confirmation, up to 20 (the most a connection keeps pending). Each statement is shown whole, numbered in the order KUA applies them, oldest first, with its environment, risk, rows and warnings. KUA applies them one at a time, each checked as below. It stops at the first one that does not apply: the ones after it stay pending, since they may depend on it. Undos are approved from their own card, and statements too long to show together are approved one by one.
7. **The apply.** KUA checks the level, the statement and the schemas again, and applies only the SQL the dialog showed. It locks the rows in a transaction with a 2-minute limit. If they changed since the rehearsal, if it would change more rows, or if it would give other values, KUA rolls it back and marks it aborted. Otherwise it commits and keeps the binary log position when the server gives it.

**Undoing a change.** When KUA applies an `UPDATE` or `DELETE` of at most 1,000 rows, it reads those rows whole inside the same transaction and keeps the statement that restores them: an `INSERT` of the deleted rows, or an `UPDATE` that puts back the columns that changed, by primary key. It keeps it encrypted like your other secrets (AES-256-GCM, key in the system keychain), apart from the request, for 30 days. **Undo** in **Databases → Requests** proposes that statement as a new request, rehearsed and approved like any other; the agent level and schemas do not limit it, because you ask for it. Agents do not see these requests, and the browser build sees that one exists but not its values. There is no undo for DDL, `INSERT`, tables without a primary key, a change to the primary key, changes that cascade through foreign keys, or values KUA cannot write back as they were (geometries, vectors). An undo restores the rows as they were then and overwrites anything written to them since: when the rows changed after the change, the request is high risk and says so.

What KUA does not check: rows changed through cascades (they are listed, not counted), which rows an `INSERT` or `REPLACE` adds (only how many), triggers and cascades the users cannot see, and a column whose name hides a sensitive value. These protections hold against an agent that uses KUA through MCP. A program that runs as you on this computer cannot raise the connection's settings or approve a change without the desktop app (see [What only the desktop app does](#what-only-the-desktop-app-does)), but it can read your files as you can.

A request waits 24 hours, then expires; at most 20 wait per connection. Deleting a connection cancels its waiting requests (the confirmation says how many) and forgets its workload history and the undo of its changes and viewer edits; nothing can approve a request whose connection is gone. Each step is in the audit log (category MySQL): requested, refused, applied, aborted, failed, rejected and cancelled, with who asked and who approved, never the values.

### Changing KUApps from an agent

An agent can change a KUA Application in two steps, and only while you allow it: **Connect an AI agent → Allow agents to change KUApps** (off by default, stored on this computer). With it off, agents can still read and preview.

1. `preview_application_change` says what would change and returns a `planId` valid for 15 minutes. Nothing changes.
2. You approve the preview in the agent. Then `apply_application_change` runs that plan with `confirm: true`.

| Operation | Input | What it never does |
| --- | --- | --- |
| `application.create` | `name`, `environment`, `team`, `scopes` | create cloud resources |
| `application.update` | `name`, `environment`, `team` | |
| `resources.attach` | `resources[]` with `provider`, `type`, `key`, `name` and their scope: an ARN, or `scopeId` and `location`; `kubeContext` for Kubernetes. A name alone is refused | turn on collection |
| `resources.detach` | `resourceIds[]` (from `list_application_resources`) | delete the resource in the cloud |
| `view.link` / `view.unlink` | `projectId` | delete the view |
| `scopes.add` / `scopes.remove` | `provider`, `scopeId`, `location` (or `scopeKey` to remove); removing warns how many resources lose collection | |
| `resource.update` | `resourceId`, `enabled`, `name`, `service`, `logGroup`; enabling shows its collection cost | |
| `thresholds.update` | `thresholds` (error rate, duration, load balancer and Cloud Run 5xx and latency, ready pods, restarts, recurring signatures) | |
| `collection.update` | `pollingEnabled`: on schedules collection every 30 minutes; the preview shows the calls and estimated USD per run and per month | collect before you approve |
| `collection.run` | none: collects once now; the preview shows the cost of one run | |
| `recommendations.dismiss` | `identityKeys[]` from `recommend_application_resources` | |

Collection costs are estimated at list prices: CloudWatch `GetMetricData` USD 0.01 per 1,000 metrics, and for Lambda logs `FilterLogEvents` (no request charge; data transfer out USD 0.09 per GB after 100 GB free per month). GCP signals use the Cloud Monitoring read API: USD 0.50 per million time series returned after the first million free per billing account each month (one series per metric per run). Glue job runs and Kubernetes collection have no cloud charge.

- **Stale previews are refused.** If the application changed after the preview, apply answers `409 REVISION_CONFLICT` with the current revision and writes nothing: preview again.
- **One plan, one write.** The plan is what is applied; the agent cannot change it in between. Applying the same `planId` again returns the recorded outcome. If a response is lost, `get_application_change` tells whether it was applied.
- **Partial outcomes are explicit.** Each attached or detached resource has its own outcome; a plan where some failed is `partial`.
- **Audited.** Each apply is in the audit log with the client (`mcp`), application, operation, plan and revisions before and after, without resource payloads or profiles.
- There is no tool to delete applications or infrastructure.

::: info Next release
In KUA 2.0.0, **Connect an AI agent** installs the MCP server in Claude Code (`claude mcp add`) and Codex CLI, and shows the JSON and TOML for other clients. The Claude Code plugin, the Claude Desktop extension (`kua.mcpb`) and the Cursor, Windsurf, Gemini CLI and Kiro tabs described below come with the next release.
:::

### Setup from the app

Click the **plug** icon next to "Copy for AI agent" (in any Advisor or in the log recommendations) to open **Connect AI agents**:

- **Install in Claude Code / Install in Codex** adds the server to the agent for you (user scope, replacing a previous `kua` entry). It needs the `claude` or `codex` command in the PATH of this computer; otherwise run the command shown in the terminal where you use the agent.
- **Verify connection** starts the server exactly as the agent will and checks that it reaches this KUA: it shows the number of tools and profiles, or what fails (KUA closed, another KUA open, the server cannot start).
- The setup for Claude Code, Codex CLI, JSON clients (`.mcp.json`, Cursor, VS Code) and Codex `config.toml` is ready to copy, with the paths of your installation. Windows paths use forward slashes, so they survive being pasted into bash, PowerShell or cmd.

With the installed app, the server runs with the KuaDashboard executable in Node mode (`ELECTRON_RUN_AS_NODE=1`), so Node.js is not needed. After moving or reinstalling KUA, install or copy the setup again. The sections below show the setup from a copy of the repository.

### Finding KUA

The server finds the running KUA by itself, whatever its port: the installed app (`7190`), development (`7192`) or another one. Each KUA writes where it listens to `~/.kuadashboard/run/` while it runs, and the server takes the newest one that answers. If KUA is closed, the agent is told so when it connects, and the server looks again on the next call, so opening KUA later is enough.

Set `KUA_URL` only to point the server at a specific KUA (for example when two are open).

### Requirements (from the repository)

- Node.js 18 or later.
- A copy of the KUA repository (the server is `mcp/server.mjs`; it has no dependencies to install).
- KuaDashboard running.

### Claude Code

The simplest way is the KUA plugin: **Install in Claude Code** in **Connect an AI agent** installs it from this computer, without downloading anything (KUA keeps a local marketplace with the plugin of its own version in `~/.kuadashboard/claude-plugin`; a Claude Code without plugins gets the MCP server alone). The plugin adds KUA's MCP server and a `kua` skill that tells Claude how to work with KUA: start from the Advisor and log intelligence, check the current state before changing anything, show the cost and ask before billed or destructive operations, and never copy secrets or raw logs into the repository.

From Claude Code itself, the same plugin installs from GitHub:

```text
/plugin install kua --marketplace lnavarrocarter/kuadashboard
```

On Claude Code before 2.1.275, add the marketplace first with `/plugin marketplace add lnavarrocarter/kuadashboard`, then `/plugin install kua@kuadashboard`. The plugin needs Node.js on PATH. It starts the MCP server of the KUA installed on this computer: every KUA records how to start it in `~/.kuadashboard/run/mcp-launch.json` (the installed app wins over a KUA run from the repository), so the server always matches your KUA version. If KUA has never run here, the server answers with no tools and tells Claude to install and open KUA. Check it with `/mcp`: the server is `plugin:kua:kua`.

Without the plugin, add the server by hand:

```bash
claude mcp add kua --scope user -- node /path/to/kuadashboard/mcp/server.mjs
```

Or, to share it with a project, add it to `.mcp.json` at the project root:

```json
{
  "mcpServers": {
    "kua": {
      "command": "node",
      "args": ["/path/to/kuadashboard/mcp/server.mjs"]
    }
  }
}
```

Check it with `/mcp` inside Claude Code.

### Claude Desktop

**Install in Claude Desktop** in **Connect an AI agent** opens `kua.mcpb`, the Claude Desktop extension that ships with KUA, and Claude Desktop shows its install dialog (it then appears under **Settings → Extensions**). **Download kua.mcpb** saves the same file to install it by hand, for example from KUA in a browser. The extension starts the MCP server of the KUA installed on this computer, like the Claude Code plugin, so it always matches your KUA version; its optional **KUA address** setting forces one KUA (leave it empty to find the running one). Without the extension, add the JSON shown in that tab to `claude_desktop_config.json` (**Settings → Developer → Edit Config**).

### Codex CLI

```bash
codex mcp add kua -- node /path/to/kuadashboard/mcp/server.mjs
```

Or add it to `~/.codex/config.toml`:

```toml
[mcp_servers.kua]
command = "node"
args = ["/path/to/kuadashboard/mcp/server.mjs"]
```

### VS Code

The [KUA extension for VS Code](./vscode) registers KUA's MCP server for the editor's chat, with nothing to configure. Without the extension, add the `kua` entry to `.vscode/mcp.json` with the command below.

### Cursor, Windsurf, Gemini CLI and Kiro

**Connect an AI agent** has a tab for each. **Install** adds a `kua` entry to the agent's MCP file and keeps everything else in it: other servers, and for Gemini CLI the rest of its settings.

| Agent | File |
|---|---|
| Cursor | `~/.cursor/mcp.json` |
| Windsurf | `~/.codeium/windsurf/mcp_config.json` |
| Gemini CLI | `~/.gemini/settings.json` |
| Kiro (IDE and `kiro-cli`) | `~/.kiro/settings/mcp.json` (`$KIRO_HOME/settings/mcp.json` when `KIRO_HOME` is set) |

The tab says whether KUA is already in the file, and **Remove** takes out only KUA's entry. A file that is not valid JSON (for example with comments) is never rewritten: KUA says so and you fix it first. Restart the agent after installing.

Kiro's IDE and `kiro-cli` read the same user file, so one install covers both; in `kiro-cli`, `/mcp` shows the server. A `.kiro/settings/mcp.json` in a workspace adds to it (and wins for a server with the same name), so leave `kua` out of it.

### Other clients

Any client that runs local stdio MCP servers uses the same command: `node /path/to/kuadashboard/mcp/server.mjs`.

ChatGPT (web and desktop) only connects to remote MCP servers over HTTPS, which would mean exposing KUA to the internet. Use the copied brief there instead.

### Troubleshooting

Start with **Verify connection** in Connect AI agents: it names the problem. Inside the agent, `/mcp` lists the server and its state.

| What you see | What to do |
| --- | --- |
| `Connection closed` when the agent starts | The command did not start. On Windows this was usually a pasted path that lost its backslashes (`C:Users…`): install again with the button, or copy the setup again (paths now use forward slashes). |
| "KUA is not running at …" | Open KuaDashboard. The server looks again on the next call; no restart needed. |
| "Another KUA is running at …" (when verifying) | Two KUAs are open (for example the installed app and development) and the server reads the newest. Close one, or set `KUA_URL` to the one you want. |
| "KUA has no AWS/GCP profile" | Pass `profile` with the name of an AWS CLI profile or gcloud configuration of this computer (the error lists them), or add the profile in KUA with the key icon of the top bar (Env Manager). |
| "This MCP server is X" after updating KUA | The agent still runs the server of the previous version: start a new agent session. |

### Example prompts

- "Use KUA to read the AWS Advisor for the prod profile and fix the high findings in our Terraform."
- "Read the log intelligence of /aws/lambda/orders in KUA, find the code that throws those errors and propose a fix."
- "Check the Kubernetes Advisor for the shop namespace and update the Helm chart to add requests, limits and probes."
- "Read the Checkout application in KUA and tell me which of its resources have stale or missing signals."

## Privacy

- Briefs and MCP answers only contain what KUA already shows on screen.
- Log samples are sanitized by KUA before they are stored; sensitive values are counted by type, never copied.
- Profile credentials never leave KUA: `list_profiles` returns id, name and provider only.
- The KUA Application tools read the application through the same KUApps service as the UI. A name shared by several applications needs the id, and a view is only served through the application it belongs to. They report which scopes this computer can read, not which profile reaches them.
- Once a brief reaches an agent, it is handled by that agent's provider under its own terms.
