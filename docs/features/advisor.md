---
title: Advisor — Good Practices, Accepted Risks and Posture History
description: Deterministic good-practice checks for AWS, GCP, Kubernetes and KUApps applications in KUA, with accepted or silenced findings and the posture over time.
---

# Advisor

The **Advisor** reviews good practices with deterministic checks on data KUA already has, or on free control-plane APIs: no AI and no billed calls. It appears in the AWS, GCP and Kubernetes overviews (security, infrastructure, architecture and development) and, with the product lens, in each KUApps application (objectives, ownership, release path and telemetry).

The Advisor is part of the **Pro** and **Team** plans. On Free, it shows how many checks pass and how many findings there are per category and severity, without the resources or how to fix them.

## Findings and score

Each finding shows its severity, the affected resources (up to 10, with the total) and a link to the provider documentation. The score next to the title counts the checks that pass out of the checks that could run; sources KUA could not read (missing permissions) are listed apart, so "all good" is never confused with "could not look".

To hand the findings to a coding agent, see [AI Agents](./ai-agents).

## SageMaker AI checks

::: warning Development version
These checks are not part of KUA 2.2.3. The [changelog](/changelog) says in which version they are released.
:::

The AWS Advisor also reviews the SageMaker AI resources of the region, with `List*` and `Describe*` calls, which have no charge:

| Category | Check | Severity |
| --- | --- | --- |
| Security | Notebooks with [root access](https://docs.aws.amazon.com/sagemaker/latest/dg/nbi-root-access.html) | Medium |
| Security | Notebooks with [direct internet access](https://docs.aws.amazon.com/sagemaker/latest/dg/appendix-notebook-and-internet-access.html) | Medium |
| Security | Domains whose Studio traffic does not go only through your VPC | Low |
| Security | Notebooks and domains without a KMS key of your own (it does not mean unencrypted) | Low |
| Infrastructure | Studio apps in service whose last user activity was 7 days ago or more | Medium |
| Architecture | Endpoints with one instance and no auto scaling | Medium |
| Architecture | Endpoints whose data capture was set up and is turned off | Low |
| Development | At least 3 failed training jobs, and half or more of the ones finished in the last 30 days, with 5 or more finished | Medium |

A check passes only when KUA read everything it needs. It reads the details of the first 20 resources of each list and stops asking after 10 seconds; with something missing, it shows what it found and lists the source under **Not checked, or only in part**. A finding that could not be checked again is not reported as fixed. KUA reads the 100 most recent training jobs: when there are more, they can show repeated failures, but the check never passes.

**Not evaluated:**

- **Endpoints without invocations.** It needs a CloudWatch metric, which is billed, and KUA does not read it without your permission.
- **Notebooks without use.** AWS reports their creation and last change, not their last use.
- **Studio apps with a recent date.** SageMaker also moves the [last user activity](https://docs.aws.amazon.com/sagemaker/latest/APIReference/API_DescribeApp.html) with its health checks, so a recent date does not prove that someone uses the app.
- **Privileges of the execution roles**, and **GPUs too large for a model**, whose size is not known.

KUA changes nothing in SageMaker: each finding says what to review.

## Accept or silence a finding

Open a finding and choose:

- **Accept risk**: the team knows the risk and owns it (for example, an SSH bastion with a public IP behind an allow list).
- **Silence**: the check does not apply here (for example, a test cluster without production data).

Both need a **reason** and accept an optional **expiry** (30, 90, 180 or 365 days; accepted risks default to 90). They apply to the whole rule or only to the resources you select, so a new resource that breaks the same rule is still reported.

Accepted and silenced findings:

- leave the score: they count neither as passed nor as failed checks;
- are listed apart under **Accepted and silenced**, with the reason, who decided and until when, and a **Revoke** button;
- come back as findings when the acceptance expires. The overview warns about acceptances that expire in the next 7 days and about the ones that already expired.

Every decision and revocation is recorded in the audit log (category *Advisor*) with its reason. The author is the linked KUA account, or *local* without one.

Acceptances follow the account or cluster: one taken for an AWS profile applies in every region, one for a Kubernetes context in every namespace. The acceptances of a KUApps application travel with it in its KUAAppBundle (export, import and sync between your computers).

## Team decisions

On the **Team** plan, an owner or admin can accept or silence a finding **for the whole team**: tick *Decide for the team* when accepting it. The decision applies on the KUA of every member that analyses the same cloud, whatever their profile is called there:

| Overview | Shared by |
| --- | --- |
| AWS | The AWS account (from STS `GetCallerIdentity`, a free call) |
| GCP | The GCP project |
| Kubernetes | The cluster's API server |

Members see team decisions marked **Team**, with who decided and why; only owners and admins can revoke them. Each decision is signed by the computer that made it and countersigned by the team's key, and every KUA checks both signatures (with the team key it pinned) before applying it, so a decision changed on the way is ignored. Decisions reach the other computers within two minutes. Only the rule, the resource chosen, the reason and the expiry go to the KUA account service; product decisions of KUApps applications travel with the application, as before.

## Posture over time

The chart button next to the score shows the **posture over time** for the last 90 days: the share of checks that pass and the number of high findings, for all categories or the selected one. Each analysis adds a point (identical results within an hour are one point, so automatic refreshes do not flood it); history is kept for a year, per profile and region, project, cluster and namespace, or application.

## Posture alerts

KUA compares each Advisor analysis with the previous one of the same scope and lists what changed in the **bell** of the top bar (Pro and Team):

- **New finding**: a high or medium finding that was not there before.
- **Fixed**: a finding that went away. One that left because it was accepted is not counted as fixed.
- **Acceptance expires on…**: an acceptance that ends within 7 days.
- **Acceptance expired**: the finding is back and counts again.

The first analysis of a scope is the baseline and raises no alerts. The same change alerts at most once a day, and alerts are kept 90 days. Clicking one opens its overview (the AWS or GCP profile, the Kubernetes overview or the KUApps application) and marks it read.

New high findings and expired acceptances also raise a **system notification** (Windows, macOS, Linux). Turn it off in **Help & Options → Options → Posture notifications**; the alerts stay in the bell. Alerts compare analyses KUA already ran: they never call a cloud provider by themselves.

## MySQL advisor

**Databases → Overview → Advisor** reviews a MySQL or MariaDB connection with deterministic checks, each with its evidence:

| Category | Checks |
| --- | --- |
| Indexes | Redundant indexes (their columns start another index), indexes not used in at least a week of server uptime |
| Tables | InnoDB tables without a primary key, tables on another engine, free space left by deletes, `AUTO_INCREMENT` near the maximum of its type |
| Configuration | Connections near `max_connections`, slow query log off, `performance_schema` off, relaxed durability on a production connection, temporary tables on disk, buffer pool misses |
| Queries | Statements that read 100 rows or more per row returned without an index, statements that take a fifth of the time or more, row lock waits, joins without an index |

The checks on load need **Record workload**, off for each connection until you turn it on. KUA then samples the connection every 5 minutes while it is open, never when it is closed. Each sample takes the server's counters, the normalized statements from `performance_schema` (values replaced by `?`) and the size of the tables, and never reads a row. Samples stay in KUA's local database for 30 days; **Forget history** deletes them. The window can be 1 hour, 24 hours, 7 days or 30 days. A server restart starts the counters again, and the advisor says so.

The read user needs the grants of level 1 (`PROCESS`, `SELECT` on `performance_schema`, `REFERENCES` on the schemas). Without `performance_schema` (off by default on MariaDB), the checks on statements and index use are skipped, and the advisor tells you why.

**Trends.** From four days of samples on, KUA compares the last 24 hours with what is usual, using plain statistics on this computer:

- **Statements slower than usual**: at least twice their usual time at the same hour, and slower than in 95% of their history. A job that is slow every night is not one.
- **Statements that read far more rows than before**: they stopped using an index, or read ten times the rows per call. KUA keeps no values, so it cannot `EXPLAIN` them; it sees the effect of a plan that changed.
- **Hours with unusual load**: at least three times the usual queries of that hour of the week (of the day, until there are three weeks).
- **Growth**: from seven days of sizes on, each table projected 30 and 90 days ahead. MySQL does not report the free space of its disk, so compare with it yourself.
- **Quietest hour**: the hour of the day with the least load among those KUA has seen, for maintenance.

**From a suggestion to a change.** Findings can carry the statements that would fix them: `CREATE INDEX` for a scan on one table with simple conditions, `DROP INDEX`, `ANALYZE TABLE`, `OPTIMIZE TABLE` or `SET PERSIST`. In the desktop app, **Request change** makes a request of one and opens its confirmation with the exact statement. If you cancel, it waits in **Requests**. Nothing runs without your approval.

- The connection needs a write user, and a production one must allow DDL. `ANALYZE` needs `SELECT` and `INSERT` on the table; `SET PERSIST` needs `SYSTEM_VARIABLES_ADMIN`.
- Indexes are created and dropped with `ALGORITHM=INPLACE` and `LOCK=NONE`: MySQL refuses them rather than block writes.
- `SET PERSIST` covers `max_connections`, `innodb_buffer_pool_size` (at most double each time), `slow_query_log`, `long_query_time`, `tmp_table_size`, `max_heap_table_size`, `innodb_flush_log_at_trx_commit` and `sync_binlog`. KUA keeps the value it had, for **Undo**.
- MariaDB and MySQL 5.7 have no `SET PERSIST`: KUA shows the setting and you change it.

Review them first: an index can serve a query the advisor has not seen, and a server setting affects every database on that server. AI agents read the same findings with `database_advisor` and the load with `database_workload` (level 1), only for the schemas the connection lets them use.

## PostgreSQL advisor

For a PostgreSQL connection, **Databases → Overview → Advisor** runs its own checks on the database's catalogs and statistics. The read user only needs `pg_monitor`. To see how far a sequence has gone, it also needs `USAGE` or `SELECT` on that sequence.

| Category | Checks |
| --- | --- |
| Indexes | Redundant B-tree indexes, invalid indexes left by a failed `CREATE INDEX CONCURRENTLY`, indexes without a scan in at least a week of statistics (never primary, unique or constraint ones) |
| Tables | Tables without a primary key, many dead rows that `VACUUM` has not reclaimed, sequences near their maximum or the maximum of the column they feed |
| Configuration | Autovacuum off (on the server or a table), connections near `max_connections`, slow statements not logged, `pg_stat_statements` missing, `fsync`, `synchronous_commit` or `full_page_writes` off in production, cache hit rate below 99%, statements that spill to temporary files |
| Queries | Large tables read by sequential scans more than by an index, statements that take a fifth of the time or more, deadlocks |
| Availability | Transaction IDs near wraparound, server restarts |

**Record workload** works the same as for MySQL. It samples the database's counters (transactions, blocks, temporary files, deadlocks), its active sessions and, when `pg_stat_statements` is installed, the statements that extension normalizes (constants replaced by `$1`, `$2`…). Utility statements, which could carry values, are left out. Suggestions such as `DROP INDEX CONCURRENTLY`, `VACUUM (ANALYZE)` or `ALTER SYSTEM SET` are for you to review; KUA does not run them.

## SQL Server advisor

For a SQL Server connection, **Databases → Overview → Advisor** reads the catalogs and dynamic management views of the database. The read user needs `VIEW SERVER STATE` (or `VIEW DATABASE STATE` on Azure SQL Database) and `VIEW DEFINITION`; a check it cannot read is listed with the reason. Index use and the optimizer's missing-index requests are counted since the server started, so unused indexes wait for a week of uptime.

| Category | Checks |
| --- | --- |
| Indexes | Missing indexes the optimizer asked for, with the `CREATE INDEX` to compare against the existing ones; redundant nonclustered indexes (never keys, filtered indexes or ones with `INCLUDE`); indexes not read in a week of uptime; disabled indexes; fragmented indexes of 1000 pages or more |
| Tables | Tables without a primary key, statistics with a fifth of their rows changed, identity columns near the maximum of their type |
| Configuration | `AUTO_SHRINK` or `AUTO_CLOSE` on, `PAGE_VERIFY` other than `CHECKSUM`, automatic statistics off, Query Store not recording, connections near the limit |
| Security | The `sa` login enabled (not on Azure SQL Database) |
| Availability | The transaction log 80% full or more, with what keeps it from being reused (`LOG_BACKUP` and others) |
| Queries | Statements that take a fifth of the time, statements that spill to tempdb, deadlocks, many full scans against index searches |

**Record workload** samples the counters of `sys.dm_os_performance_counters` (batch requests, compilations, full scans, index searches, page reads, lock waits, deadlocks, transactions), the sessions, and the plan cache grouped by query hash, with literals replaced by `?`. Statements on `sys` and `INFORMATION_SCHEMA` are left out. Suggestions such as `CREATE INDEX`, `ALTER INDEX … REBUILD` or `ALTER DATABASE … SET` are for you to review; KUA does not run them.

### Redis, Valkey and MongoDB workload

**Record workload** is also offered for Redis, Valkey and MongoDB connections. Every 5 minutes KUA keeps their counters and nothing else: no key name, value, document or filter.

- **Redis and Valkey:** a sample comes from `INFO`. It keeps commands processed, cache hits and misses, evictions, expirations, connections received and rejected, connected and blocked clients, memory and the number of keys, plus the calls and time of each command by name (`commandstats`). The read user only needs `+info`. In a Redis Cluster every master is read and the numbers are added up. A `CONFIG RESETSTAT` counts as a reset, as a restart does, so no number goes negative.
- **MongoDB:** a sample comes from `serverStatus` and `top`. It keeps operations by type, documents examined and returned, operation latencies, connections and active clients, plus the operations and time of each `database.collection`. Both commands need the `clusterMonitor` role. Without `top`, the counters are still kept and the advisor says why the collections are missing.

With enough samples in the window, the advisor adds these checks:

- **Redis and Valkey:** keys evicted in the window, a hit rate under 80% over at least 1,000 lookups, and commands slower than 1 ms on average.
- **MongoDB:** 100 or more documents examined for each one returned, and a collection that takes half the time or more.
- **Both:** server restarts.

SQLite files and DynamoDB tables record no workload. A SQLite file keeps no statement statistics, and DynamoDB metrics are CloudWatch's, which are billed.

## Docker advisor

The **Advisor** section of a Docker host checks its containers from what the Engine API answers: one inspect per container (up to 200), and the image and volume lists. It reads nothing else and changes nothing.

- **Security:** privileged containers, added capabilities that reach the host (`SYS_ADMIN`, `NET_ADMIN`, `SYS_PTRACE`…), the Docker socket or a sensitive host path (`/`, `/etc`, `/root`, `/var/lib/docker`…) mounted, host network, PID or IPC namespaces, ports published on every interface, environment variables named like credentials (by name; values are never kept), credentials passed on the command line (`--requirepass x`, `--password=x`), containers running as root.
- **Infrastructure:** unhealthy containers, restart loops, OOM kills, containers that exited with an error, running containers without a restart policy or a memory limit, untagged images and the disk they take, volumes no container uses.
- **Architecture:** running containers on the default bridge network.
- **Development:** floating image tags (`:latest` or none), running containers without a healthcheck, an engine older than the oldest maintained version (Docker 26, Podman 4).

Findings are accepted and silenced, recorded in the posture history and scheduled like the other Advisors; the scope is the host.

## Scheduled analysis

Below the findings, **Scheduled analysis** makes KUA analyse that scope on its own, so the history and the posture alerts keep moving while nobody has the overview open: every 6, 12 or 24 hours on Pro, and also every hour on Team. A scheduled run calls the same route as the overview, so its results match an interactive scan.

| Overview | What a run reads | Cost |
| --- | --- | --- |
| AWS | The same control-plane APIs as the overview | Free |
| GCP | About 20 list calls of the overview | The Storage and Secret Manager lists are billed: about USD 0.001 a month every 6 hours |
| Kubernetes | The cluster | Free. It runs while that context is the active one in KUA; otherwise it waits |
| Docker | The host's Engine API | Free |
| KUApps | Data KUA already has | No cloud call |

The panel shows the last run, the next one, and why a run failed or is waiting. Every change of a schedule is recorded in the audit log.

## Alert webhooks (Slack and Teams)

On the **Pro** and **Team** plans, posture alerts can also go to a Slack or Microsoft Teams channel: **Account → Alert webhooks**.

- **Slack**: create an *Incoming Webhook* (Apps → Incoming Webhooks) and paste its `https://hooks.slack.com/…` address.
- **Microsoft Teams**: in the channel, create a Workflow from the template *Post to a channel when a webhook request is received* and paste its address.

Each webhook chooses what it receives (high findings and expired acceptances; high and medium; or everything, fixes included) and the language of the messages. The alerts of one analysis arrive as one message. **Send test** checks the channel right away, and the last error is shown under the webhook.

Messages go straight from this computer to Slack or Teams, with no KUA server in between. They name the rule, its severity and the place (cluster, region, project or application), never resource names or credentials. The webhook address is a secret: it is kept in the system keychain (an encrypted file when there is none) and KUA only shows it masked. Only Slack and Teams addresses over HTTPS are accepted.
