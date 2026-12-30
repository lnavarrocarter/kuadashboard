---
title: Databases
description: MySQL, MariaDB, PostgreSQL, SQL Server, Redis, Valkey, MongoDB, SQLite, DynamoDB and Firestore in one KUA tab, with a workspace, a data viewer, a SQL editor, an advisor, reviewed changes and AI agent access you control per connection.
---

# Databases

The **Databases** tab connects KUA to your database servers and files. You see the structure and health of each one, browse and edit rows, run SQL, get an advisor's findings, and decide connection by connection what AI agents may do. Every change, yours or an agent's, is reviewed before it runs and can be undone.

| Engine | What KUA reads | Agents up to |
|---|---|---|
| MySQL 8, MariaDB 10.6+ | Schemas, tables, columns, indexes, foreign keys, health, workload | Level 3, DDL included |
| PostgreSQL | Schemas, tables, materialized views, indexes, dead rows, health, `pg_stat_statements` | Level 3 |
| SQL Server 2016+, Azure SQL, RDS and Cloud SQL for SQL Server | Schemas, tables, views, indexes, foreign keys, health, the plan cache | Level 3 |
| Redis, Valkey (one server, Sentinel or Cluster) | Memory, clients, keyspace, slow log, key names by `SCAN` | Level 3 |
| MongoDB, Atlas, DocumentDB | Databases, collections, indexes and their use, sampled field types, operations | Level 3 |
| SQLite (a file on this computer) | Tables, keys, indexes, pages, WAL | Level 3 |
| DynamoDB (and DynamoDB Local) | Tables, keys, capacity, indexes, PITR, TTL, limits | Level 3 |
| Firestore (and its emulator) | Database settings, root collections, indexes, TTL policies | Level 3 |

## Turn on the plugin

Databases is a first-party plugin, off by default. Open **Plugins/Connections** (plug icon in the toolbar) and turn **Databases** on; the **Databases** tab appears in the top bar. Its internal id is `mysql`, so old links with `?view=mysql` still work.

## Connect

**Connect to a server** opens the connect dialog. Fill in the fields or paste a connection string (`mysql://`, `mariadb://`, `postgres://`, `redis://`, `rediss://`, `mongodb://`, `mongodb+srv://`, `sqlserver://`, or SQL Server's ADO.NET `Server=…;Database=…` and JDBC `jdbc:sqlserver://…` strings), give the connection a name, a group and an environment, and click **Test**. **Connect** saves only when the test passes. Passwords go to KUA's encrypted credential store.

- **Read user and write user.** KUA reads with a user that only needs to see structure and health; the grants for each engine are in the [credentials guide](../guide/credentials.md#mysql). Your edits and the changes you approve run as a second, write user that you add to the connection.
- **TLS.** Certificates are verified by default (`verify`); **Verify CA only** accepts a certificate that does not carry the host name, such as MySQL's auto-generated one.
- **Reaching a private server.** The **SSH tunnel** (password or key, host key pinned on the first test), **SOCKS proxy** and **HTTP proxy** tabs, an **SSM tunnel** through an instance with the AWS Systems Manager agent, or the **Cloud SQL Auth Proxy**. Each runs on `127.0.0.1` only while the connection is in use and closes after a minute idle.
- **Import from AWS or GCP.** The dialog lists RDS instances, Aurora and DocumentDB clusters, ElastiCache and MemoryDB caches, Cloud SQL instances and Memorystore for Redis of a profile you already have, with free list calls, and fills the connection. MySQL, MariaDB and PostgreSQL can sign in with AWS or GCP IAM, and Redis on ElastiCache or MemoryDB with AWS IAM, instead of a stored password.
- **SQL Server** signs in with a SQL login, a Windows domain user (NTLM) or Microsoft Entra ID (a user's password, or an app's client id and secret) for Azure SQL. A named instance is found through the SQL Browser, or by its port through a tunnel. The grants are in the [credentials guide](../guide/credentials.md#sql-server).
- **SQLite** takes a file chosen with the desktop file picker. KUA opens it read-only in a separate process; changes to the file are off until you allow them, and KUA copies the file before each change.
- **DynamoDB and Firestore** use an AWS or GCP profile KUA already has, with no new credentials. DynamoDB Local and the Firestore emulator on this computer are accepted for local work.

## Workspace

**Databases → Workspace** shows every connection in one tree (group → connection → schema or database → tables, collections or keys) with its engine, a production badge and whether it answered. Items open in tabs: data, structure, ER diagram, the connection's overview, queries, or the engine's own view. The tabs and the expanded tree come back when KUA opens again. Ctrl+P finds a table in any loaded connection, Ctrl+W closes a tab and Ctrl+Tab moves to the next.

Each connection also has its own sections: **Overview**, **Schemas** (or collections, keys, tables), **ER diagram** from the foreign keys, and **Requests**. The overview has three tabs: **Summary**, **Health** and **Advisor**.

## Data viewer and SQL editor

These are for you, in the desktop app; agents never use them, and the audit log records counts, never values.

- **Data** shows the rows of a table in pages of 50 to 500, with sorting, per-column filters, a cell detail with JSON laid out, and CSV or JSON export. With a write user, tables with a primary or unique key can be edited in place: cells, new rows, deleted rows and NULLs stay pending until **Review and apply** (Ctrl+S) shows the exact statements. Each change checks that the row still holds what you saw, production connections ask for the table name, and **Undo** puts the rows back.
- **Data of DynamoDB and Firestore** opens when you click a table or a collection: a grid of its top-level fields or the documents as **JSON**, with filters, order, pages of 25 to 500 and CSV or JSON export. Click a row to see the whole document. It is read only, and values are not masked. Every page is a billed read, so the viewer shows what it cost, and going back to a page already read costs nothing. In DynamoDB, a filter `partition key = value` runs as a Query, can use the sort key and lets you order by it; any other filter scans, at most 4 MB per page, and **Next** goes on from there. **Read by** picks an index. In Firestore you can order by any field (documents without it are left out), open the **subcollections** of a document, and get Firestore's link when a query needs a composite index. In a filter, `5`, `true` and `null` are read as such; write `"5"` for text.
- **Firestore in Datastore mode** connects too: the tree lists its kinds, those of a namespace as `Order (eu)`, and their entities open in the same viewer. The query editor, documents for AI agents (level 2) and approved changes (level 3) work on Firestore native databases only.
- **SQL** runs your own statements with completion from the catalog, snippets and formatting. Reads run in a read-only transaction, up to 500 rows. One `INSERT`, `UPDATE` or `DELETE` on one keyed table opens a review instead: KUA runs it as the write user, rolls it back and shows the rows before and after, and applies it only if it touches the same rows.
- **MongoDB queries** open from **New query** on a MongoDB, Atlas or DocumentDB connection, a database or a collection. Write mongosh statements: `db.orders.find({ status: 'open' }).sort({ at: -1 }).limit(20)`, `aggregate([...])` (including `$lookup` across collections), `countDocuments`, `distinct`, `estimatedDocumentCount`, `show collections` and `use <database>`, with `ObjectId()`, `ISODate()`, `NumberDecimal()` and regular expressions. KUA parses the text and never evaluates it: writes, `$out`, `$merge` and JavaScript (`$where`, `$function`) are refused before anything reaches the server. Results show as a table, one column per top-level field, or as JSON; **Explain** shows the plan the server would choose.
- **Redis and Valkey commands** open from **New query** on a Redis or Valkey connection, or on one of its databases. Write one command per line, as in `redis-cli` (quotes and `\xNN` escapes included); `#` starts a comment. The editor runs reads only: `GET`, `MGET`, `HGET`, `HMGET`, `HGETALL`, `SMEMBERS`, `LRANGE`, `ZRANGE` (by index, with `WITHSCORES` and `REV`), `XRANGE`, `SCAN` and its `HSCAN`, `SSCAN` and `ZSCAN`, `TYPE`, `TTL`, `EXISTS`, `INFO`, `SLOWLOG GET`, `CONFIG GET` (passwords hidden) and similar. Every read is bounded: a string is read with `GETRANGE` up to 512 KiB, a hash or set with `HSCAN` or `SSCAN`, and a range is cut to the row limit. The result says when it was cut. `SCAN` answers a cursor, and **Next page** goes on from it; in a cluster it walks the masters one by one. `SELECT n` moves the tab to that database. Writes, `KEYS`, `FLUSHALL`, `EVAL`, `CONFIG SET` and blocking commands are refused before anything is sent. The audit log records the command name and the database, never keys or values. Completion offers the commands the editor runs.
- **PartiQL on DynamoDB** opens from **New query** on a DynamoDB connection or on one of its tables. Write one `SELECT` per run, such as `SELECT * FROM "orders" WHERE "customer" = 'ana'` or `FROM "orders"."byStatus"` for an index. Before it runs, KUA reads the table's key with `DescribeTable`, which is free. A `WHERE` that fixes the partition key with `=` or `IN` runs as a Query. Anything else would scan the table, so the editor says why, shows the table's size and the most a full scan would cost, and runs it only when you click **Run the scan**. Each run shows whether it was a Query or a Scan and the read units DynamoDB consumed. On demand it also shows their price at the us-east-1 list price; with provisioned capacity the units come from the table's capacity, and DynamoDB Local costs nothing. The audit log records the same. KUA asks DynamoDB for exactly the rows still wanted and stops at ten pages, so a filtered scan stops early; **Next page** goes on from DynamoDB's token. Results show as a table, the keys first, or as JSON. `INSERT`, `UPDATE`, `DELETE` and parameters are refused before anything reaches AWS, and the client refuses any statement but `SELECT` again. Completion offers tables, their indexes as `"table"."index"` and the key attributes. The AWS profile needs `dynamodb:PartiQLSelect`.
- **Firestore reads** open from **New query** on a Firestore connection or one of its collections. Write one chained read per run, in the style of the Firestore SDKs: `collection("orders").where("status", "==", "open").orderBy("created", "desc").limit(50)`. You can also start with `collectionGroup("notes")` or `doc("users/u1")`, go down with `.doc("u1").collection("notes")`, and add `.select("a", "b")` or `.count()`. The operators are `==`, `!=`, `<`, `<=`, `>`, `>=`, `in`, `not-in`, `array-contains` and `array-contains-any`. Values are JSON, plus `{"$timestamp": "2026-12-01T00:00:00Z"}`. KUA parses the text and never evaluates it: `set`, `add`, `update`, `delete` and the like are refused before Firestore is called. Before a read runs, the status bar shows the most it can cost: one read per document up to the row limit, or for `count()` one read per 1,000 index entries. After it runs, the result shows the reads Firestore billed and their price at the us-central1 list price. A query that returns nothing still costs one read, and the emulator costs nothing. The audit log records the same. When a query needs a composite index that the database does not have, Firestore refuses it before reading anything. The editor then shows Firestore's link to create the index in the console; KUA never creates one. **Next page** goes on from the last document. Results show as a table (document id first) or as JSON, with values unmasked as in the other editors. Completion offers collections, methods, operators, and the fields named by the collection's composite indexes and TTL policies, plus the fields of results already shown in the tab: at level 1 KUA reads no document to sample them.
- **T-SQL** on SQL Server reads with `SELECT` and `WITH … SELECT` (with `TOP` or `OFFSET … FETCH`), `EXPLAIN SELECT …` for the estimated plan, and catalog procedures such as `EXEC sp_help 'dbo.orders'`, in a transaction KUA always rolls back. `SELECT INTO`, other procedures, `OPENROWSET`, lock hints, variables and temporary tables are refused. Completion quotes names with `[brackets]`.

Quitting KUA with unsaved data-viewer changes asks first.

## Advisor and workload

**Advisor** reviews a connection with deterministic checks, each with its evidence and, where it fits, the statement that would fix it; KUA never runs those statements. With **Record workload** on, KUA samples the connection every 5 minutes while it is open and keeps counters and normalized statements for 30 days, never a row, key value or document. See [Advisor](./advisor.md#mysql-advisor) for the checks of each engine.

## AI agents

Each connection has a level for agents, off (0) by default, set in the dialog's **AI agents** tab or in **Overview**. Only you raise it, and only from the desktop app.

| Level | Agents may | Plans |
|---|---|---|
| 0 · Off | Nothing; the connection is not listed for them | — |
| 1 · Structure | Structure, health, advisor and recorded workload; never values | Every plan |
| 2 · Read | Also rows, documents, keys or items, limited and with sensitive names masked | Pro and Team |
| 3 · Request changes | Also propose one change, which you approve in **Requests** in the desktop app | Pro and Team |

A proposed change is rehearsed where the engine allows it, shows what it touches before and after, aborts if the data changed since, and can be undone. Reads and changes on DynamoDB and Firestore are billed by the cloud provider, and each answer and request shows the cost. The tools and their limits are in [AI agents](./ai-agents.md#reading-mysql-from-an-agent).

## Architecture and KUApps

Connections can be added to the map of a KUA Application, linked to the cloud database they were imported from or to the container or VM that answers on their address; on the map, **Open in Databases** opens them here. See [Docker hosts → Architecture and KUApps](./docker.md#architecture-and-kuapps).
