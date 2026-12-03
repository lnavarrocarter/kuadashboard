# OTLP agent and local observability gateway

The versioned agent contract is **1**. It accepts OTLP/HTTP JSON metrics (`POST /api/observability/otlp/v1/metrics`) and traces (`POST /api/observability/otlp/v1/traces`) and implements OTLP success responses as JSON `{}`. Metrics currently accept gauge and sum points. Traces preserve parent span ids and span links. Kua's own browser, Node.js and SQLite path now supports opt-in instrumentation and W3C context propagation; other services can export directly or through an OpenTelemetry Collector.

## Isolated local integration check

After installing the root and frontend dependencies, run:

```sh
npm run build:frontend
npm run smoke:local
```

The check starts and stops its own loopback server using temporary data, an empty
home directory and an allowlisted child environment. It does not import existing
profiles or connect to the real control plane. Read-only mode is forced. Temporary
data and enrollment credentials are removed when the check finishes.
Run it from a clean worktree: assignments in `.env` or `config/runtime.env` are
rejected so application startup cannot load real credentials from those files.

It verifies UI/API readiness, W3C parent propagation from a synthetic browser-relay
span through a real HTTP request and instrumented SQLite calls, agent revocation
and SPA fallback throttling. The browser span is a fixture, not browser automation;
SQLite client calls do not imply database-server instrumentation. It does not
validate cloud workloads, native Linux/Windows agents, Docker/NGINX/IIS/database
collectors, Java/Python setup or real Vercel OAuth. These remain separate release
acceptance requirements. This integration check is not a declaration that 2.1 is
ready for release.

## Agent lifecycle

All endpoints are under `/api/observability/otlp`:

| Endpoint | Purpose |
| --- | --- |
| `POST /enrollment-token` | Issue a five-minute, single-use enrollment token. The response shows it once. Issuing another invalidates an unused token. |
| `POST /enroll` | Exchange `X-KUA-Enrollment-Token` for a random agent id and bearer token. Send `contractVersion`, `name`, `agentVersion`, and a non-empty `capabilities` list. Supported signals are `metrics` and `traces`; enrollment grants only those explicitly selected. |
| `GET /agents` | Show known agents, capabilities, last heartbeat and revocation state. Tokens are never returned. |
| `POST /agents/:id/heartbeat` | Authenticate with `Authorization: Bearer …` and report contract version, agent version and capabilities. A heartbeat cannot add capabilities that were not approved at enrollment. |
| `POST /agents/:id/rotate` | Replace the agent bearer token; the old token stops working immediately. The new token is returned once. |
| `DELETE /agents/:id` | Revoke the agent and delete its stored metric points, spans and links. |

The enrollment token and agent token are stored only as SHA-256 digests. The gateway database is `apm-otlp.sqlite3` in KUA's data directory and uses owner-only permissions. The gateway has its own database so installing this feature does not migrate or rewrite existing APM data.

## Native Linux and Windows host agent (preview)

The Go module in `agents/host` builds a standalone `kua-host` binary for Linux
and Windows. Go **1.26.11 or newer** is required for the patched standard library.
The host needs no Node.js, Python, cloud credentials or administrative runtime.
Build and validate from that directory:

```sh
go test -race ./...
go vet ./...
go run golang.org/x/vuln/cmd/govulncheck@v1.10.0 ./...
go build -trimpath -o kua-host .
```

Copy `packaging/config.example.json` to a protected configuration file. On Linux,
use `chmod 600` for configuration and token files and `chmod 700` for the state
directory. Windows requires explicit ACLs restricted to the current user,
SYSTEM, Administrators and (for the service) LocalService; inherited Users or
Everyone access is rejected. Tokens are never accepted as command-line values.

On the gateway host, issue an enrollment token through the local gateway and
write it to an owner-only file without printing it or adding it to shell
history. With the gateway's numeric loopback URL in the configuration, run:

```sh
./kua-host enroll -config /absolute/config.json -state-dir /absolute/state \
  -token-file /absolute/one-use-token
./kua-host run -config /absolute/config.json -state-dir /absolute/state
```

Delete the one-use token file after successful enrollment. Enrollment refuses
to replace an existing identity. The random host ID in `identity.json` survives
restarts and upgrades; hardware serials, machine IDs and the OS hostname are not
collected. For a remote host, enroll on the gateway host, transfer the protected
identity/configuration securely, and change `endpoint` to the agent-only
HTTPS listener. Optional `caFile` trusts a private gateway CA; TLS verification
cannot be disabled. Redirects and HTTP proxy environment variables are not used.
That listener (`KUA_OTLP_TLS_CERT_FILE`/`KEY_FILE`, `KUA_OTLP_TLS_HOST`, `KUA_OTLP_TLS_PORT`)
accepts only `POST /v1/metrics`, `POST /v1/traces` and the agent's own
`POST /agents/<id>/heartbeat`, all authenticated by the agent token. The agent
never performs remote enrollment against it.

The agent reports CPU time/utilization (utilization starts with the second
sample), memory, paging, per-device disk IO (up to 32 devices), aggregate network
counters, uptime and the filesystem containing its local state. Disk devices
are separate series: stacked devices must not be summed as physical throughput.
Other filesystems are not enumerated, avoiding disconnected mounts and private
mount paths. CPU/RSS and collection duration for the agent itself are measured.
Optional `collectProcesses` samples at most 128 PIDs and exports aggregate sampled
RSS/counts/inaccessible counts, not a complete process inventory.
`collectServices` reports up to 512 service states through systemd or the
read-only Windows Service Control Manager. Both options default to **false**.
No process arguments/names, environment, SQL, file contents or mount paths are
exported. Permission failures and unsupported collectors emit explicit
`kua.agent.collector.errors` evidence; missing measurements are not zeroes.

The interval defaults to 30 seconds (10..3600 allowed). `queue.json` persists
at most 60 batches/1 MiB by default, configurable up to 120 batches/8 MiB.
Individual OTLP batches are capped at 128 KiB and expire after 24 hours.
Oldest samples are dropped on overflow, with a diagnostic and a drop counter.
Retries use bounded exponential backoff and honor `Retry-After` up to five
minutes; replay is at most four batches per collection cycle. File locks prevent
two senders from sharing state. A batch the gateway rejects itself (400, 413 or
422) is dropped and counted, so one bad batch never blocks later samples. When the
clock moves back, buffered batches dated in the future are dropped and counted at
start instead of blocking it; an unreadable `queue.json` still stops the agent.
A 401/403 disables the identity durably, purges the buffered samples and stops
the process. Revocation, a missing agent (404) and a contract mismatch (409) exit
with status **3**: the systemd unit does not restart on it
(`RestartPreventExitStatus=3`) and the Windows Service stops cleanly without its
recovery actions. Re-enrollment requires operator action; restarting the service
cannot silently resume a revoked identity.

### Application integrations (Docker, NGINX, IIS)

Each integration is off by default and read-only. Enable it under `integrations` in
the agent configuration:

```json
"integrations": {
  "nginx":  { "enabled": true, "statusUrl": "http://127.0.0.1/nginx_status" },
  "docker": { "enabled": true, "socket": "/var/run/docker.sock", "maxContainers": 50 },
  "iis":    { "enabled": true }
}
```

- **NGINX** reads `stub_status` from `statusUrl` (http/https without credentials or
  fragment; redirects and proxies are not followed): `nginx.requests`,
  `nginx.connections_accepted|handled` and `nginx.connections_current` by `state`.
  Expose it only to the agent, for example
  `location = /nginx_status { stub_status; allow 127.0.0.1; deny all; }`.
- **Docker** (Linux) sends only GET requests to the Engine socket: container counts by
  status and, for up to `maxContainers` running containers, `container.cpu.time`,
  `container.memory.usage|limit` (page cache excluded, like `docker stats`) and
  `container.network.io` by direction, identified by container name and 12-character ID.
  Images, labels, environment, commands, mounts and ports are never sent. Reading the
  socket requires the `docker` group, which is **equivalent to root**, so it is never
  granted implicitly: run `sudo sh packaging/install-linux.sh grant-docker` (and
  `revoke-docker` to remove it). Docker on Windows reports `unsupported`.
- **IIS** (Windows) reads performance counters, without administrator rights:
  `iis.connections.current` and `iis.requests` per site and `iis.app_pool.state` per
  application pool (up to 64 of each). Windows lists the per-site counters only to
  Administrators and **Performance Monitor Users**, so when the configuration enables IIS,
  `install-windows.ps1` adds LocalService to that group (read access to performance
  counters only) and removes it on uninstall if it added it. With application pools but
  no readable site the integration reports `partial`.

- **Databases** (PostgreSQL and MariaDB/MySQL, #380) read only server settings and
  statistics views with a fixed set of statements (`pg_stat_activity` counted by state,
  `pg_stat_database`, `SHOW GLOBAL STATUS`, `SHOW REPLICA STATUS`), never tables,
  schemas or query text, over one short read-only connection per collection with a
  3-second connect and 2-second statement deadline, every `everySeconds` (30..3600,
  default 60). Up to 8 instances:

  ```json
  "databases": [
    { "name": "main-pg", "engine": "postgresql", "socket": "/var/run/postgresql", "user": "kua-host" },
    { "name": "shop", "engine": "mariadb", "host": "db.internal", "port": 3306, "user": "kua_monitor",
      "passwordFile": "/etc/kua-host/shop.secret", "tls": "verify", "caFile": "/etc/kua-host/db-ca.crt" }
  ]
  ```

  Prefer the local socket without a password: PostgreSQL peer authentication
  (`CREATE ROLE "kua-host" LOGIN; GRANT pg_monitor TO "kua-host";`) or MariaDB
  `unix_socket` / MySQL `auth_socket`. A database on another host needs `tls: verify`
  and a `passwordFile` holding only the password, 0600 and owned by the agent account;
  name it `/etc/kua-host/<name>.secret` so uninstall removes it. PG* environment
  variables, `.pgpass` and service files are ignored.
  `kua-host check-db -config <file>` tests every instance once and prints its status and the exact statements to
  grant (`pg_monitor`, `SLAVE MONITOR`/`REPLICATION CLIENT`, login, database access);
  the Agents panel shows the same per instance. Requirements are reported as
  `kua.integration.requirement` samples, never as free text, and passwords, addresses
  and driver errors never reach samples or logs.

Every enabled integration reports `kua.integration.status` with `kua.integration` and
one `status`: `ok`, `partial` (limit reached or some items unreadable), `forbidden`
(permission missing: docker group, counters, HTTP 401/403), `unreachable`,
`misconfigured` (wrong URL or format), `not_installed` or `unsupported`. Each runs with
its own 3-second deadline, so one failing integration never hides the others.
Endpoints, socket paths and response bodies never appear in samples or logs.

### Java and Python applications (local OTLP relay)

With `"otlpRelay": { "enabled": true }` under `integrations`, the agent accepts OTLP/HTTP
on **127.0.0.1:4318 only** (`port` to change it), protobuf as the official Java and
Python agents send it or JSON, optionally gzip-compressed, up to 4 MiB per request and two requests at a time (within the unit's 128 MiB). It converts the
spans to the gateway's OTLP/JSON, adds this host's random `host.id` when the SDK did not
set one, splits them to the gateway's limits and forwards them with the agent's own
token: **applications carry no credential and never learn the gateway address**. When
KUA is unreachable the relay answers 503 with `Retry-After` and the SDK retries from its
own bounded queue; the agent keeps no span buffer. Application metrics stay off unless
`"metrics": true`, because runtime metrics can add thousands of series. The relay
reports `kua.integration.status` (`otlp_relay`) and `kua.relay.spans` by outcome, and
the agent counts Java and Python processes by command name only
(`kua.runtime.processes`). Agents enrolled before this change lack the `traces`
capability: the relay reports `forbidden` until they are enrolled again.

`kua-host instrument java|python -service <name>` prints the steps and changes nothing:
the official Java agent (version and SHA-256 pinned in the agent; download it to
`/opt/opentelemetry/` and verify it) or the Python distro and exporter with
`opentelemetry-bootstrap`, and the environment (`JAVA_TOOL_OPTIONS` or `PYTHONPATH`,
`OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318`,
`OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`). `-env` prints only the variables. On Linux,
`-unit <name>.service -apply` shows the systemd drop-in it would write and
`-apply -yes` writes `<unit>.d/kua-otel.conf` and reloads systemd's configuration; it
**never restarts the application** and prints the restart command instead. It refuses a
unit that already sets any of those variables, a drop-in it did not write, an
unverified Java agent, and for Python it needs `-python <the application's
interpreter>`. `kua-host instrument remove -unit <name>.service -yes` deletes only that
drop-in, which restores the previous configuration exactly.

### Node.js services and browsers (end-to-end traces)

`kua-host instrument node -service <name>` prints `npm install
@opentelemetry/auto-instrumentations-node@0.83.1 @opentelemetry/api@1.10.0` for the
application's directory and the environment: `NODE_OPTIONS=--require
@opentelemetry/auto-instrumentations-node/register`, the same OTLP settings as Java and
Python, and `OTEL_NODE_RESOURCE_DETECTORS=env,process` (the host detector would send
the machine ID, which KUA never collects). All runtimes get
`OTEL_SEMCONV_STABILITY_OPT_IN=http,database`, so a database call carries
`db.system.name` and `server.address`, which link it to its Architecture resource; the
gateway never stores query text or parameter values. `-sample <0..1>` adds a
parent-based ratio sampler: a sampled-out caller keeps its whole subtree out of KUA.
`-unit`/`-apply`/`-yes` and `remove` work as for Java and Python.

Browsers cannot reach the agent's loopback relay, and every visitor controls what its
browser sends. With `"browser": { "enabled": true, "services": ["shop-web"],
"spansPerMinute": 600 }` under `otlpRelay`, the relay accepts
`POST /browser/v1/traces` from the application's own frontend on the same host. It keeps
only the listed `service.name`s and client-side span kinds (`CLIENT`, `INTERNAL`), at
most 200 spans and 256 KiB per request and `spansPerMinute` overall (429 with
`Retry-After` beyond it), and it replaces the resource with `service.*`,
`telemetry.sdk.*` and `deployment.environment.name` only: a browser cannot claim a host
or an infrastructure identity. The web SDK exports to a path of the application, for
example `new OTLPTraceExporter({ url: '/otel/v1/traces' })`, and the frontend forwards
it:

```nginx
location = /otel/v1/traces {
  proxy_pass http://127.0.0.1:4318/browser/v1/traces;
  client_max_body_size 256k;
}
```

```js
// Node.js frontend without a proxy module
if (req.method === 'POST' && req.url === '/otel/v1/traces') {
  req.pipe(http.request({ host: '127.0.0.1', port: 4318, method: 'POST', path: '/browser/v1/traces',
    headers: { 'content-type': req.headers['content-type'] } }, r => { res.writeHead(r.statusCode); r.pipe(res) }))
}
```

The browser's `fetch`/XHR instrumentation propagates W3C `traceparent` to same-origin
APIs, so one trace continues through the frontend, Node.js APIs and services, database
client calls and, for amqplib/kafkajs, from producer to consumer. The Architecture
projection then shows observed span hops, load balancers and queues as inventory
evidence without spans, and unmapped or contradictory hops as partial coverage.
`scripts/run-e2e-trace-smoke.js` runs that whole path with a real headless browser.

### Service installation and upgrade

Run installers only on the intended agent host, not a shared development machine.
Both require the binary's **trusted SHA-256 digest** and a pre-enrolled identity.
They refuse unmanaged/existing installation targets. The numeric agent release
version is independent from the Dashboard version; preview builds are not signed
production releases.

On Arch/Omarchy or Debian/Ubuntu with systemd:

```sh
sudo sh packaging/install-linux.sh install /absolute/kua-host <sha256> \
  /absolute/config.json /absolute/enrolled-state [/absolute/gateway-ca.crt]
sudo sh packaging/install-linux.sh upgrade /absolute/new-kua-host <sha256>
sudo sh packaging/install-linux.sh uninstall
```

This installs a dedicated `kua-host` account without a login shell and a hardened
unit under `/etc/systemd/system`. Only `/var/lib/kua-host` is writable by the
service; CPU is capped at 10%, memory at 128 MiB, and core dumps are disabled.
A private gateway CA is passed as the optional last argument and installed as
`/etc/kua-host/ca.crt` (root:kua-host, 0640); the configuration must then set
`"caFile": "/etc/kua-host/ca.crt"`, and the installer refuses a mismatch either way.
Inside a container (`systemd-detect-virt --container`: LXC, systemd-nspawn…) the
installer adds `kua-host.service.d/container.conf`, which turns off
`ProtectKernelTunables` and `ProtectControlGroups`: they remount `/proc` and `/sys`
in the sandbox, hiding the container's lxcfs views, so the agent reported the
node's memory instead of the container's. The service still runs as an
unprivileged user without capabilities. Uptime is read from `/proc/uptime`, which
lxcfs virtualizes, instead of `sysinfo(2)`. Inspect `journalctl -u kua-host` for errors. Upgrades require a newer binary,
preserve identity/buffer/configuration and restore the old binary on startup
failure. Removal stops/disables the unit and deletes the installed credentials
and configuration; unknown extra files are retained rather than recursively
deleted. Revoke the agent ID in KUA separately, and remove any enrollment copies
you retained outside the installation.

On Windows, run `packaging/install-windows.ps1` in an elevated Windows PowerShell
session with `-Action Install -Binary <exe> -Sha256 <digest> -Config <json>
-EnrolledState <directory> [-CaFile <gateway-ca.crt>]`. With `-CaFile`, the CA is
installed as `%ProgramData%\KuaHostAgent\ca.crt`, which the configuration's `caFile`
must name. It installs an automatic Windows Service under
**LocalService**, protected ACLs and an Application Event Log source. The service
runs in a Job Object with the Linux unit's budget (128 MiB per process, CPU hard
cap of 10%) and restarts after failures (10 s, 30 s, then 60 s; reset after a
day). Use
`-Action Upgrade -Binary <new-exe> -Sha256 <digest>` for a version-increasing
update with rollback, and `-Action Uninstall` to remove the service, configuration,
buffer and credentials. `-RequireSignature` additionally requires a valid
Authenticode signature. Sign production binaries and this PowerShell installer
with the distribution certificate; unsigned CI artifacts are preview-only.

### Evidence and remaining acceptance

`KUA_HOST_AGENT_BIN=/absolute/kua-host node scripts/run-host-agent-smoke.js`
(from the repository root) runs the actual binary against the real temporary
KUA gateway. It covers enrollment, freshness, host/self metrics, offline buffering,
restart/replay, stable identity and revocation without cloud credentials or
installing any local service.

The native CI workflow additionally tests Linux and Windows collectors, permissions
and buffer limits, then installs/restarts/upgrades/uninstalls services on disposable
hosted runners. In both, the smoke keeps the agent sending for three minutes and
fails if its own measurements pass the service limits (128 MiB of memory, 10% of
one CPU core). An SCM restart is not a real machine reboot: Arch/Omarchy service
acceptance and a Windows reboot are checked by hand before a release, and Windows
binaries are unsigned previews unless the installer is run with `-RequireSignature`
on signed artifacts. Hosts appear in the **Agents** panel with freshness, host and
agent measurements, integrations and refused data; the raw points are available
through `GET /metrics?host=<agent-id>&service=kua-host`.

## Metrics and limits

Resource identity uses a bounded allowlist of OpenTelemetry resource attributes, including `service.name`, `service.namespace`, `service.version`, `service.instance.id`, `host.id`, `host.name`, `deployment.environment.name`, `cloud.provider`, `cloud.region`, and Kubernetes cluster/namespace/workload names. `service.name` is required. Metric point attributes are bounded and filtered; keys that can carry credentials, user identity, request bodies, URLs or SQL are discarded. This is an allowlist policy, not a guarantee that arbitrary custom labels are safe.

Ingested points can be read locally with `GET /metrics?host=<agent-id>&service=<service-name>&metric=<metric-name>&from=<unix-ms>&to=<unix-ms>&limit=<n>`, newest first. `GET /health` reports point and series counts, last receipt, caps, retention and database size. Deleting `/metrics?host=<agent-id>` clears that host's data without revoking its agent token. Revoke the agent separately when it should stop sending.

`DELETE /traces?host=<agent-id>` removes that agent's stored spans and span links. `DELETE /agents/:id` also removes them while revoking the sender.

Defaults are seven days, 5,000 distinct series, 1,000,000 stored metric points, 500,000 spans and 120 ingestion requests per agent per minute. A trace is limited to 5,000 spans and a projection to 20,000 links. Operators can set `KUA_OTLP_RETENTION_DAYS`, `KUA_OTLP_MAX_SERIES`, `KUA_OTLP_MAX_POINTS`, `KUA_OTLP_MAX_SPANS`, and `KUA_OTLP_REQUESTS_PER_MINUTE`. The request body is limited to 256 KiB, 500 metric descriptors, 1,000 points or 1,000 spans (with at most 32 links per span). Exceeding rate, cardinality or storage limits responds with `429` and `Retry-After`; an oversized body responds with `413`. SQLite commits are synchronous, so there is no unbounded in-memory queue. A retry of the same series/timestamp or trace/span id updates the existing record, making exporter retries idempotent. A point older than ones already stored is kept when it is inside retention (queries order by its own timestamp); a point outside retention or more than a minute in the future is refused with `INVALID_METRIC_POINT`.

Every refusal of an authenticated agent's data (a limit, a malformed payload or a signal the agent did not enable) is counted by code since KUA started, and the **Agents** panel shows those counts next to the batches the agent itself dropped (buffer full or too old). Refusals never carry what was sent. A span attribute KUA does not keep (unknown, too long or oddly named) is dropped alone; only a span with more than 128 attributes refuses the request.

## Network boundary and evidence

KUA binds to loopback by default. The standard KUA HTTP listener remains for local use. To accept remote agents, configure `KUA_OTLP_TLS_CERT_FILE` and `KUA_OTLP_TLS_KEY_FILE` together; this starts a separate HTTPS listener (default `127.0.0.1:7443`, configurable with `KUA_OTLP_TLS_HOST` and `KUA_OTLP_TLS_PORT`, TLS 1.2 minimum). Bind it to a reachable interface only behind a firewall or private network. This listener exposes only `POST /api/observability/otlp/v1/metrics` and `/v1/traces`; it does not expose enrollment, administration, health, KUA APIs, or the frontend. Each ingest request still requires the agent bearer token. Create the one-time enrollment token through KUA's local interface, enroll the agent locally, then configure its token and HTTPS endpoint. Remote plaintext is rejected. Never send an agent token over plaintext or reuse a cloud-provider credential as an agent credential.

Trace spans are read with `GET /traces/:traceId/architecture?projectId=<id>` and the matching `X-Profile-Id`. Exact resource ids are preferred for matching spans to graph nodes; a unique `service.name` match is the fallback. Ambiguous and missing matches remain explicit. For each observed parent/child span pair or same-trace span link, the projection may include a unique shortest path through confirmed Architecture edges. Those intermediate nodes and edges carry `observedSpan: false` and source references; this is configuration/inventory evidence, not proof that each component handled that request. Suggested/rejected edges are excluded. Missing or ambiguous paths remain partial/unknown. Span names are normalized to operation categories; SQL text, events, status messages and non-allowlisted attributes are not stored.

Metric and span resources preserve their agent and service identity as observation evidence. The trace view distinguishes spans from load balancer, DNS, proxy, queue, cache, database, and other inventory/configuration evidence. A load balancer without instrumentation is a topology hop with provenance, never a fabricated span. Missing or contradictory hops remain partial/unknown.

## Kua browser → API → database tracing

Tracing is opt-in. Enroll an agent locally with `traces` capability, keep its bearer token in the backend environment (never in Vite variables or browser storage), then set:

1. `POST http://127.0.0.1:<KUA-port>/api/observability/otlp/enrollment-token` and copy the one-use `token` from the response.
2. `POST /api/observability/otlp/enroll` with `X-KUA-Enrollment-Token` and JSON `{"contractVersion":1,"name":"Kua Dashboard API","agentVersion":"2.1.0","capabilities":["traces"]}`. Store the returned agent `token` as a backend secret.
3. Restart Kua with the environment below. This token authorizes the Kua Node process only; it is never returned by browser configuration.

```sh
KUA_OTEL_ENABLED=1
KUA_OTEL_AGENT_TOKEN=<enrolled-agent-token>
KUA_OTEL_ENDPOINT=http://127.0.0.1:7190/api/observability/otlp
KUA_OTEL_SERVICE_NAME=checkout-api
KUA_OTEL_SAMPLE_RATIO=0.1
KUA_OTEL_BROWSER_ENABLED=1
KUA_OTEL_BROWSER_SERVICE_NAME=checkout-web
KUA_OTEL_BROWSER_SAMPLE_RATIO=0.1
```

The endpoint defaults to this Kua instance on loopback. Remote endpoints must use HTTPS. For a remote gateway, configure its TLS listener and point `KUA_OTEL_ENDPOINT` to `https://<private-gateway>:7443/api/observability/otlp`. Agent tokens belong in a permission-restricted backend environment file or secret store.

The frontend reads only the non-secret browser tracing flag, service name and sampling ratio from `/browser/config`. It instruments document load, Fetch and XMLHttpRequest, and injects W3C `traceparent` only into `/api` calls. Batches go to the same-origin browser relay. The relay requires an `Origin` whose host matches the request host and `Sec-Fetch-Site: same-origin`, caps requests, sanitizes attributes and applies gateway retention/rate limits. It uses an internal identity; no agent token or enrollment endpoint reaches the browser. Collector export requests are excluded from frontend tracing to prevent recursion.

Node starts its SDK before Express and other application modules load. A curated set of HTTP, gRPC (`@grpc/grpc-js`), Undici, PostgreSQL, MySQL, MongoDB, Redis, Kafka, AMQP and SQL Server instrumentations creates request and client spans and propagates W3C context on instrumented requests. Kua adds explicit `better-sqlite3` spans with operation/system attributes only; SQL text, parameter values, file paths and database credentials are never recorded. SDK export is batched to fit the gateway request cap. The OTLP receiver itself and the outbound exporter are excluded from tracing so ingestion does not recursively generate telemetry.

Use `KUA_OTEL_SERVICE_NAME` and `KUA_OTEL_BROWSER_SERVICE_NAME` values that uniquely match the corresponding service nodes in the selected Architecture graph. Add the database host/IP in the Architecture resource's optional **Endpoint** field, or ensure discovery exposes a matching endpoint. For database client spans, Kua retains a validated `server.address` and optional `server.port` for matching against that inventory. The UI labels this as an observed client call; it does not claim a database-side span. Query text and parameter values are discarded. If the endpoint is missing, ambiguous or not present in the graph, the trace remains partial.

## Dependency map (#379)

KUApps → **Dependencies** keeps what traces proved between the Architecture nodes of an
application's linked views. Its **trace sources** are the host agents chosen for that
application: only their spans count, and spans of other agents in the same distributed
trace (another team's services) are left out, not attributed. Changing the sources
rebuilds the map from the retained spans (7 days).

Each refresh reads the traces received since the previous one, projects them as described
above and keeps, per relationship (`calls`, `queries` for database client spans,
`sends_async` across a producer and its consumer): the first and last observation, how
many traces showed it and how many with errors, and up to five example trace IDs. A trace
counts once per relationship even when its spans arrive late or the refresh repeats.
Only hops whose two ends map to exactly one node count; a hop Architecture does not
declare is a discovery (`not_declared_in_architecture`), never a skipped node.

Confidence is the sum of listed factors, shown under "Why this confidence":
span pair 0.85, span link 0.8 or client span only 0.7; up to +0.1 for repeated
observations; +0.05 when Architecture declares the edge; −0.05 for intermediate nodes
without spans (a load balancer, a queue); −0.3 for conflicting evidence (an edge rejected
in Architecture, or traces after a dismissal); halved after 7 days without traces. States:
`observed` (≥ 0.7, no conflict), `candidate`, `stale` (7 days) and, after 30 days without
traces, removed. Architecture edges no trace showed appear as `declared` (inventory or
configuration) or `inferred` (suggested), never as observed.

Confirming, dismissing or correcting the type of a relationship is stored apart from the
evidence (`kua_dependency_decisions`): counts and observed types never change, the
Architecture edge stays as discovery left it, and a dismissed relationship that traces
show again is flagged as a conflict. No predictive model is used; the stored observations
and decisions are the labelled data a later evaluation can measure precision on.

## Google Cloud runtimes and client libraries

When `KUA_OTEL_ENABLED=1`, Kua also enables Google's opt-in Node.js client-library tracing unless `GOOGLE_SDK_NODE_ENABLE_TRACING=false` is explicitly set. The resource detector uses only explicit runtime variables: project, region, Cloud Run/Functions service and revision, and GKE cluster when `GKE_CLUSTER_NAME` is provided. Those identities can map to matching Cloud Run, Functions or GKE nodes in Architecture; the caller's identity is not mistaken for the API target. Kua does not query the GCP metadata server, so Compute Engine instance identity is not currently mapped automatically. Kua's resource allowlist drops arbitrary Google client attributes such as resource names, full URLs and error text. Google's SDK tracing is documented as disabled by default and as producing logical request and RPC-attempt spans; inspect exported data and sampling before enabling it in a workload.

For the GCP services Kua catalogs, coverage depends on where code runs and which client it uses:

| GCP service | What can be observed | Coverage limit |
| --- | --- | --- |
| Cloud Run and Cloud Functions | HTTP server spans from the workload runtime; runtime variables map service, revision and region. Google client libraries add child RPC spans. | Each service process must run an instrumented Node.js SDK or an OTLP Collector. A control-plane inventory entry alone creates no request spans. |
| GKE | gRPC/HTTP spans and cluster identity when `GKE_CLUSTER_NAME` is explicitly set. | The Kua Architecture graph needs the cluster and matching Kubernetes workload nodes; Kua does not query metadata or instrument other containers. |
| Cloud SQL | PostgreSQL/MySQL client spans; discovered Cloud SQL IPs can match the observed `server.address`. | A Cloud SQL connector or proxy may expose only a local socket/address. That stays partial until the remote database identity is explicitly correlated; client spans do not prove server query execution. |
| Pub/Sub, Cloud Tasks, Scheduler and Workflows | Client API/RPC spans from instrumented Google Cloud Node.js clients. Architecture inventory links Pub/Sub subscriptions to topics, configured push endpoints to an exact Cloud Run URI, and Scheduler HTTP/Pub/Sub targets when their destination is uniquely identified. | These are configuration links, not proof of execution. Kua does not inspect Cloud Tasks payloads or Workflows source for job-level targets. API-call spans do not prove producer-to-consumer execution; propagate W3C context in message/task metadata or report span links. Kua never fabricates a consumer span. |
| Cloud Storage, Firestore, BigQuery and Memorystore | Client spans when a supported instrumented client is called inside an active trace. | These are per-call observations. The corresponding resource must have a unique identity in the Architecture graph; inventory by itself is not runtime telemetry. |
| Cloud load balancers and ingress | External GCP forwarding rules and backend services are imported into Architecture. When a backend service points to a serverless NEG, its configured Cloud Run or Cloud Function target is linked as inventory evidence. Traces can match an observed client endpoint to the forwarding rule address. | Instance group, internet NEG and other non-serverless backends remain partial until their members resolve to catalog resources. GCP ingress and private forwarding rules are not inferred from public endpoint scans. Inventory links remain explicitly unobserved topology. |

For Node apps on GCP, install the matching SDK/instrumentation in the workload itself, initialize it before service modules, enroll a dedicated agent with only `traces`, and point its exporter at the private Kua gateway. `GOOGLE_SDK_NODE_ENABLE_TRACING=true` enables Google client-library spans in that process. Use `service.name` plus GCP resource identity and ensure Cloud Run/Functions/GKE nodes are present in the selected Architecture graph. Cloud SDK client spans may contain sensitive resource identifiers, URLs or errors; Kua's allowlist removes those free-form attributes before storage. For non-Node workloads, use the local Collector recipe below and the language instrumentation for that runtime.

The local no-credentials simulation runs with `node --test lib/apm/gcpArchitectureSimulation.test.js`. It uses the real Kua GCP resource catalog and discovery importer, Architecture database/importer, OTLP HTTP gateway, W3C propagator and trace projection; only Google REST responses are fixtures. It asserts the forwarding-rule → HTTPS proxy → URL map → backend service → serverless NEG → Cloud Run route, Pub/Sub/Scheduler inventory links, API/Cloud SQL client spans, sanitization, and fail-closed behavior for unknown or ambiguous public endpoints. This is deterministic contract coverage, not a statistical accuracy claim or a substitute for verifying Google Cloud permissions, runtime instrumentation and live network behavior.

## Databases by address (#463)

A database client span names its server (`server.address`), and the projection links it to
the one Architecture node that answers at that address: an endpoint, a private or public
address or a host name. Discovery keeps those addresses on the nodes:

- **AWS:** RDS instances (endpoint and port) and RDS/Aurora clusters (writer, reader and
  custom endpoints), and EC2 instances (private IP and DNS name, public IP and DNS name).
  It needs `rds:DescribeDBClusters`, `rds:DescribeDBInstances` and `ec2:DescribeInstances`
  in addition to the regional inventory permissions; without them those sources are
  reported as failed and the rest of the inventory is kept.
- **GCP:** Compute Engine VMs (internal and external IPs of every interface) and Cloud SQL
  (its IP addresses).
- **Proxmox:** host IPs, container interfaces and VM addresses from the QEMU guest agent
  (see the Proxmox page for the optional permission).

A database running inside a VM is linked to that VM. When the VM runs `kua-host` with a
database integration, its heartbeat also reports the host's unicast addresses and the
databases on that host (engine, port and instance name only; never users, paths or
passwords, and never a database the agent reaches on another host). A call to one of
those addresses with that engine, on that port when the span names one, is then shown as
"PostgreSQL :5432 (orders) on db-vm", and two databases on one VM are two relationships in
the dependency map. Two agents at one address, or two databases of one engine without a
port in the span, stay "the VM". Two nodes with the same address make
the call ambiguous, and an address no node has leaves it unlinked: neither is guessed. A
moved endpoint or a new IP shows up as a changed resource in the next sync.

## Other services, databases and queues

For services that can export OTLP/HTTP JSON directly, enroll one agent per workload boundary with only the required signal capabilities. Configure the SDK with `http/json`, the `/api/observability/otlp` base endpoint, and `Authorization: Bearer <agent-token>`. Bind agents to the W3C Trace Context propagator so inbound and outbound HTTP calls retain the same trace. Instrument database clients and message producers/consumers in their process; async producers should propagate trace context in message headers or create span links. Do not add message bodies, SQL, credentials, request URLs or user identifiers as attributes.

For languages or exporters that use OTLP Protobuf, run a local OpenTelemetry Collector beside the workload and re-export as JSON. Its receiver should bind only to loopback or the pod network. Keep the gateway bearer token in the collector's secret environment, and limit the export queue and retry window:

```yaml
receivers:
  otlp:
    protocols:
      grpc:
        endpoint: 127.0.0.1:4317
      http:
        endpoint: 127.0.0.1:4318

processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: 128
  batch:
    send_batch_size: 64
    timeout: 5s

exporters:
  otlp_http/kua:
    endpoint: https://<private-gateway>:7443/api/observability/otlp
    encoding: json
    headers:
      Authorization: "Bearer ${env:KUA_OTEL_AGENT_TOKEN}"
    timeout: 10s
    retry_on_failure:
      enabled: true
      initial_interval: 1s
      max_interval: 30s
      max_elapsed_time: 5m
    sending_queue:
      enabled: true
      queue_size: 256
      num_consumers: 1

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [otlp_http/kua]
    metrics:
      receivers: [otlp]
      processors: [memory_limiter, batch]
      exporters: [otlp_http/kua]
```

Workload SDKs send to the local Collector with `OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318` or its pod-local equivalent and `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`. Limit/retain only the signals and attributes needed for the architecture. This gateway accepts traces and metrics; logs ingestion is not part of contract 1.

Database client spans prove the application attempted a database operation and can identify a unique endpoint. They do not prove server-side query execution. A database-side span is shown only when that database engine or its managed tracing integration independently emits it. ELBs, DNS, caches, proxies and managed services that do not emit compatible spans remain explicitly marked as inventory evidence. Coverage is partial until every needed component has instrumentation and a unique Architecture identity. OpenTelemetry JavaScript browser instrumentation is experimental and should be rolled out with sampling and privacy controls.

OTLP/HTTP JSON field casing and timestamp encoding follow the [OpenTelemetry OTLP specification](https://opentelemetry.io/docs/specs/otlp/). This first receiver supports a subset of metric data point types and span fields; it is not yet a complete OTLP implementation.

OpenTelemetry references: [JavaScript Node.js setup](https://opentelemetry.io/docs/languages/js/getting-started/nodejs/), [browser setup and its experimental status](https://opentelemetry.io/docs/languages/js/getting-started/browser/), [JS context propagation](https://opentelemetry.io/docs/languages/js/propagation/), [gRPC instrumentation](https://www.npmjs.com/package/@opentelemetry/instrumentation-grpc), [Google Cloud Node.js client-library telemetry](https://docs.cloud.google.com/nodejs/docs/observability), and the official [Collector OTLP HTTP JSON exporter configuration](https://github.com/open-telemetry/opentelemetry-collector/blob/main/exporter/otlphttpexporter/README.md).
