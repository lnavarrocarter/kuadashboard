---
title: Host Agent, Traces and Dependencies
description: Install the KUA host agent on Linux or Windows, enroll it, turn on Docker, NGINX, IIS and database integrations, trace Java, Python, Node.js and browser applications, and read the dependency map in KUApps.
---

# Host agent, traces and dependencies

Since KUA 2.1, `kua-host` — a small native agent for Linux and Windows — sends host, process and service measurements to the KUA running on your computer (or to a remote KUA over TLS). It also relays your applications' OpenTelemetry traces, which KUA draws over Architecture and turns into a dependency map in KUApps.

Nothing is installed or collected until you enroll an agent, and every integration is off until you turn it on.

## 1. Download

Each release attaches the agent next to the desktop installers, with its SHA-256 in `SHA256SUMS.txt`:

| File | For |
|---|---|
| `kua-host-<version>-linux-amd64.tar.gz` | Linux x86_64 (systemd) |
| `kua-host-<version>-linux-arm64.tar.gz` | Linux ARM64 (systemd) |
| `kua-host-<version>-windows-amd64.zip` | Windows x64 (service) |

Each archive contains the binary and its own `.sha256`, the installer (`install-linux.sh` with `kua-host.service`, or `install-windows.ps1`), `config.example.json`, the license and the third-party notices.

## 2. Enroll

1. In KUA open **Agents** → **Add an agent** → **Generate enrollment token**. The token is shown only there, works once and expires in 5 minutes.
2. On the host, unpack the archive and copy `config.example.json` to `config.json`. For an agent on the same computer as KUA, keep `endpoint` as `http://127.0.0.1:7190/api/observability/otlp`; give the agent a `name`.
3. Save the token in a file only you can read (paste it, then press Ctrl-D) and enroll:

```sh
chmod 600 config.json
(umask 077; cat > kua-enroll-token)
./kua-host enroll -config "$PWD/config.json" -state-dir "$PWD/state" -token-file "$PWD/kua-enroll-token"
rm kua-enroll-token
```

The agent appears in **Agents** as soon as it sends data. Its identity is a random host ID; hardware serials, machine IDs and the hostname are never collected. To try it without installing a service, run `./kua-host run -config "$PWD/config.json" -state-dir "$PWD/state"`.

A **remote** host (another machine on your network) needs KUA's TLS listener for agents (`KUA_OTLP_TLS_*`): see [Local OTLP gateway](/architecture/otlp-local-gateway#native-linux-and-windows-host-agent-preview).

## 3. Install the service

**Linux (Arch/Omarchy, Debian/Ubuntu with systemd):**

```sh
sudo sh install-linux.sh install "$PWD/kua-host" "$(cut -d' ' -f1 kua-host.sha256)" "$PWD/config.json" "$PWD/state"
```

It creates a `kua-host` account without a login shell and a hardened unit limited to 128 MiB of memory and 10% of one CPU core. `sudo sh install-linux.sh upgrade <new-binary> <sha256>` upgrades it keeping its identity; `uninstall` removes the service, its account and its files.

**Windows (elevated PowerShell):**

```powershell
.\install-windows.ps1 -Action Install -Binary "$PWD\kua-host.exe" -Sha256 (Get-Content .\kua-host.exe.sha256).Split(' ')[0] -Config "$PWD\config.json" -EnrolledState "$PWD\state"
```

It runs as LocalService inside a Job Object with the same limits, starts automatically and restarts after a failure. Windows binaries are unsigned previews.

**Revoking** an agent in **Agents** stops it from sending; the service stops and does not restart.

## 4. Integrations

Turn them on in `config.json` under `integrations`. Each one reports its status in **Agents** — collecting, permission missing, not reachable, misconfigured — with the command or grant that fixes it.

| Integration | Needs |
|---|---|
| Docker | `sudo sh install-linux.sh grant-docker` (adds the service to the `docker` group) |
| NGINX | `stub_status` on a local URL (`statusUrl`) |
| IIS | Windows; the installer adds LocalService to Performance Monitor Users |
| PostgreSQL | a read-only role with `pg_monitor`, over a local socket or with a protected password file |
| MySQL / MariaDB | a user that can log in over the local socket or with a protected password file; for replica status, `REPLICATION CLIENT` (MySQL) or `SLAVE MONITOR` (MariaDB) |

`kua-host check-db -config "$PWD/config.json"` tests each database and prints the exact `GRANT` it is missing. Database integrations never read query text or values.

## 5. Application traces

`kua-host` relays OpenTelemetry traces from your applications on the same host (local relay on `127.0.0.1:4318`). Turn on `integrations.otlpRelay` in `config.json`, then let the agent configure each application:

```sh
kua-host instrument java   -service orders-api -unit orders-api.service
kua-host instrument python -service billing    -unit billing.service
kua-host instrument node   -service web-api    -unit web-api.service [-sample 0.2]
```

Without `-apply -yes` it only prints the steps (packages to install and environment). With `-apply -yes` it writes a systemd drop-in and **never restarts** the application: restart it yourself. `kua-host instrument remove -unit <unit> -yes` restores it.

For a web frontend, `otlpRelay.browser` accepts spans from your application's own frontend on `POST /browser/v1/traces`, limited to the service names you list and by rate and size; see the [architecture page](/architecture/otlp-local-gateway#node-js-services-and-browsers-end-to-end-traces) for the NGINX and Node.js proxy snippets.

A trace then follows a request from the browser through your services to PostgreSQL, MySQL or RabbitMQ, and KUA draws it over **Architecture**: load balancers and queues without spans show as inventory evidence, and hops nothing traced stay partial.

## 6. Dependencies in KUApps

Open a KUA Application → **Dependencies**:

- **Trace sources:** choose the agents whose traces count for this application. Another team's agents never mix in.
- Each relationship shows its origin (observed spans, inventory or inference), first and last observation, traces and errors, example traces and its **confidence** with the factors behind it.
- **Confirm**, **dismiss** or **correct** a relationship. Decisions never change what was observed; a dismissed relationship that traces show again is flagged as a conflict.
- Database calls link to RDS/Aurora, Cloud SQL, EC2, Compute Engine and Proxmox by address; when the VM runs `kua-host` with a database integration, the relationship names the database ("PostgreSQL :5432 (orders) on db-vm").

Relationships go stale after 7 days without traces and disappear after 30.
