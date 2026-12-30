---
title: Kubernetes & Multi-Cloud Dashboard Features
description: Explore KUA features for Kubernetes management, AWS, GCP, Vercel, Proxmox VE, Docker, databases, logs, Helm, port forwarding, the Advisor, KUA Applications, AI agents (MCP) and encrypted credential profiles.
---

# Features Overview

KuaDashboard provides a unified interface for managing Kubernetes clusters and cloud resources. Looking for something specific? See KUA as a [Kubernetes dashboard](/kubernetes-dashboard), a [multi-cloud dashboard](/multi-cloud-dashboard), an [AWS dashboard](/aws-dashboard), a [Google Cloud console alternative](/google-cloud-console-alternative), a [Vercel dashboard](/vercel-dashboard) or a [Lens alternative](/lens-alternative).

![KuaDashboard — Nodes overview](/screenshots/dashboard-nodes.png)

## Kubernetes

| Feature | Resources |
|---------|-----------|
| **Browse, Filter & Select** | Pods, Deployments, StatefulSets, DaemonSets, ReplicaSets, Jobs, CronJobs, Services, Ingresses, Endpoints, EndpointSlices, ConfigMaps, Secrets, PVCs, PVs, StorageClasses, ResourceQuotas, LimitRanges, HPAs, PDBs, Leases, Nodes, Events and cluster resources |
| **Restart** | Deployments, StatefulSets |
| **Scale** | Deployments, StatefulSets |
| **YAML View/Edit + Apply** | All resources |
| **YAML Search/Lint/Save** | Confirmed search, validation, save button, section path and autocomplete |
| **Bulk Operations** | Multi-select and bulk delete for supported resources |
| **Resource Detail Panel** | Per-resource summaries, editable data/env sections, structured YAML tree, events, metrics and resizable side panel |
| **Config & Secret Editing** | Key/value editing for ConfigMaps and Secrets plus workload environment variable editing |
| **Metrics & Events** | CPU/memory via metrics.k8s.io, Prometheus fallback, Node metrics and related event notifications |
| **Helm Install Flow** | Search charts, install/upgrade into the active cluster, inspect installed releases and uninstall releases |
| **Live Log Streaming** | Pods, Deployments, StatefulSets, DaemonSets (WebSocket, multi-container) |
| **Log Search/Download** | Text search, serialized date filters and `.log` export |
| **Interactive Shell** | Pods (exec via WebSocket) |
| **Delete** | All resources |
| **Cordon / Uncordon** | Nodes |
| **Drain** | Nodes (cordon + evict pods) |
| **Age Sorting** | Human-readable age formatting with numeric duration sorting |
| **Multi-context** | Switch contexts from header |
| **Multi-namespace** | Global namespace selector (including "All namespaces") |
| **Kubeconfig Import** | Paste YAML, choose a local file in Electron or register an existing kubeconfig path |

## Cloud Providers

### AWS
- **Lambda** — List functions, view configs, invoke
- **ECS** — Browse clusters, services, tasks
- **EKS** — List clusters, view details
- **EC2** — Manage instances, start/stop, persistent SSH/RDP remote sessions
- **S3** — Browse buckets, list/download objects
- **API Gateway** — REST & HTTP APIs, integrations
- **EventBridge** — Rules, targets, event buses
- **Step Functions** — State machines, visual diagram
- **CloudFormation** — Stacks, resources and events (read-only)
- **CloudWatch** — Logs with a local cache, Logs Insights queries and dashboards
- **Networking & storage** — VPC, Load Balancers, CloudFront, Route 53, EBS volumes, DynamoDB, ECR
- **Messaging & data** — SQS, SNS, SES, Glue, Athena, DocumentDB
- **[AI](./aws-ai.md)** — SageMaker AI inventory, read-only, with an estimated cost per hour (development version, not in 2.2.3)
- **Costs** — Cost Explorer per profile, with what each read costs

See [AWS Integration](./aws.md) for every service.

### GCP
- **Compute** — Cloud Run (start/stop), Cloud Run Jobs (run + executions), GKE, Compute Engine VMs (start/stop)
- **Database** — Cloud SQL (start/stop), Cloud Spanner (SQL query editor), Firestore (document browser), Memorystore Redis
- **Storage** — Cloud Storage (file browser + preview + download), Artifact Registry (packages)
- **Serverless** — Cloud Functions (invoke + logs)
- **Messaging** — Pub/Sub Topics, Pub/Sub Subscriptions
- **Security** — Secret Manager (preview + import to Env Manager), Cloud KMS (key rings + crypto keys)
- **Analytics** — BigQuery (SQL query editor + job polling)
- **Workflows** — Cloud Workflows (executions + source viewer)
- **Networking** — Cloud DNS (zones + records), VPC Networks (networks + subnets)
- **Async** — Cloud Tasks (queues + tasks), Cloud Scheduler (run/pause/resume)
- **DevOps** — Cloud Build (builds + log viewer)
- **Observability** — Cloud Monitoring (alert policies + uptime checks), Cloud Logging (interactive query panel)
- **IAM** — Service Accounts (list + keys)

### Vercel
- **Projects** — Browse all projects with framework, latest deployment state, and production URL
- **Deployments** — List deployments per project, filter by target (production/preview); redeploy, promote, and cancel
- **Build Logs** — Real-time SSE log streaming panel with auto-scroll
- **Domains** — View custom domains, DNS verification status, and git-branch mappings
- **Environment Variables** — List env var keys per project (values never exposed)
- **Functions** — Inspect serverless and edge functions in any deployment
- **OAuth** — One-click browser authorization (Electron app only)

See [Vercel Integration](./vercel.md).

### Proxmox VE
- **Inventory** — Cluster and quorum, nodes, QEMU VMs and LXC containers, storage, backup jobs and recent tasks, read-only with an API token and a pinned TLS certificate
- **Architecture and KUApps** — Nodes, guests and storage as resources of an application

See [Proxmox VE](./proxmox.md).

### Docker hosts
- **Containers** — This computer's Docker or Podman, or remote hosts over SSH or TCP with mutual TLS: containers, Compose projects, images, volumes and networks, with a container's configuration, logs and stats
- **Actions and terminal** — Start, stop, restart, remove and clean up from the desktop app, and a shell in a running container at KUA's terminal
- **Log intelligence and Advisor** — Recurring errors of a container's cached logs, and Docker Advisor findings
- **AI agents** — Inventory, logs and Advisor through MCP, and actions an agent requests for you to approve
- **Architecture and KUApps** — A host's containers, Compose projects, volumes and networks as resources of an application

See [Docker hosts](./docker.md).

### Databases
- **Engines** — MySQL, MariaDB, PostgreSQL, Redis and Valkey, MongoDB, SQLite, DynamoDB and Firestore, directly or through an SSH tunnel, a proxy, SSM or the Cloud SQL Auth Proxy, imported from AWS or GCP and with IAM sign-in
- **Workspace** — Every connection in one tree, with tables, structures, ER diagrams, health and queries in tabs
- **Data viewer and SQL editor** — Browse, filter and edit rows, and run SQL, with every change reviewed before it runs and undoable
- **Advisor and workload** — Deterministic checks for each engine, and a 30-day workload history recorded locally
- **AI agents** — A level per connection, from structure only to changes you approve in the desktop app

See [Databases](./databases.md).

## Observability

- **[Local Application APM](./observability.md)** — Confirmed Lambda and Kubernetes membership, 30-minute UTC aggregates, local thresholds, manual dependencies, and cost guardrails without cloud provisioning.
- **Log intelligence** — Recurring error signatures across CloudWatch, Kubernetes, GCP and Vercel logs, from the local cache.

## Advisor and KUA Applications

- **[Advisor](./advisor.md)** — Deterministic good-practice checks for Kubernetes, AWS, GCP and Vercel, grouped as security, infrastructure, architecture and development, with the affected resources and the cost of each scan.
- **KUA Applications (KUApps)** — One workspace per application across clusters and clouds: Overview, Resources with their signal state, Map (Canvas and Routes), Signals, Review and a product Advisor.

## AI agents and editors

- **[AI agents (MCP)](./ai-agents.md)** — A local MCP server for Claude Code, Codex CLI and other agents: profiles, Advisor findings, log intelligence and KUA Applications, with changes to KUApps only after you approve. **Connect an AI agent** installs it.
- **[VS Code](./vscode.md)** — KUA's status, MCP tools for the editor's chat and your KUA Applications in the editor.

## Plugins

**Plugins/Connections** lists the first-party plugins (GitHub CI/CD, Vercel, Proxmox VE, Databases, Docker) with what each one reads and costs, and turns them on or off for this computer.

With **GitHub CI/CD** on, each KUA Application has a **GitHub** tab. Pick its repositories in **Settings → Sources and sync**; KUA reads them with the GitHub CLI (`gh`) logged in on this computer and writes nothing. The tab shows:

- **Deploys** by environment, from GitHub deployments. A repository without deployments uses its workflows whose name says deploy or release, and says so. Preview environments are left out of the figures.
- **Workflows** with their recent runs, success rate and median time.
- **Pull requests**, open and merged, with their checks, reviews and time until merge.
- **Code quality**: open code scanning alerts, and the test coverage that Codecov, Coveralls or a check named `coverage` publishes on the default branch with the percentage in its text.
- **People** who opened, merged or reviewed pull requests, or deployed.

The tab shows the last week; **Period of the GitHub tab** in the same settings extends it to 14 or 30 days. Each read of GitHub covers one week (the first one, the whole period), up to 300 workflow runs and 300 finished pull requests per repository. When a period has more, the tab warns and the next read completes the older part, so the history ends up with all of them. Deployments are the latest 100. Everything read is kept in `github-history.sqlite3` in KUA's data folder: what GitHub stops returning, or a read that fails, does not take it away. The history is never deleted and stays on this computer. Answers are kept for five minutes.

## Tools

- **Port Forwarding** — Reliable Service/Pod tunnels with target pod resolution, persistent state and auto-reconnect
- **Helm** — Chart search/install, release inventory, uninstall and metrics-server compatibility preset
- **Local Shell** — Integrated terminal for local commands
- **Persistent Remote Sessions** — EC2 SSH/RDP sessions stay alive while hidden and can be restored from session tabs
- **Env Manager** — Store and manage cloud credentials/profiles

## UI

- Dark mode native design
- Sortable, filterable resource tables
- Multi-tab terminal panel
- Resizable Kubernetes resource panel
- Toast notifications
- Modal dialogs for destructive actions
- Status bar with context and namespace info

## Platform Options: Cache & Storage

**Help → Options** controls how often KUA re-reads data on its own, and shows what each re-read costs at the chosen value (billed items are marked with **$**). The refresh buttons always read again, whatever the setting.

| Option | Default | Choices | Cost |
|---|---|---|---|
| Lambda & Step Functions activity | 15 min | 5, 15, 30, 60 min | CloudWatch `GetMetricData`, USD 0.01 per 1,000 metrics (not in the free tier) |
| AWS Overview KPIs | 15 min | 5, 15, 30, 60 min | `GetMetricData` as above; CloudTrail and Glue reads are free |
| AWS resource counts | 5 min | 1, 5, 15, 30 min | Free |
| AWS costs (Cost Explorer) | 12 h | 1, 6, 12, 24, 48 h | USD 0.01 per request, per profile; cached on disk |
| CloudWatch dashboard auto-refresh | 1 min | 1, 5, 15 min | `GetMetricData` for metrics and alarms, only while auto-refresh is on |
| Logs Insights auto-run limit | 1 GB | Always ask, 256 MB, 1 GB, 5 GB | USD 0.005 per GB scanned; larger queries ask first |

Kubernetes, Google Cloud and Vercel have no per-call cost; their options limit cluster load and API quota use:

| Provider | Option | Default | Choices | What it controls |
|---|---|---|---|---|
| Kubernetes | Resource list cache | 15 s | 5, 15, 30, 60 s | How long tables are served from KUA memory before a background refresh (kept up to 2 min, or 4× the value). Deletes, scales and edits clear the affected lists |
| Kubernetes | Overview and trends auto-refresh | 30 s | Every auto-refresh, 15 s, 30 s, 1 min, 5 min | Minimum time between background reloads of the Overview and its Prometheus range queries |
| Kubernetes | Prometheus discovery | 5 min | 1, 5, 15, 30 min | How long the Prometheus service found in the cluster is reused (finding it lists every Service) |
| Google Cloud | Table auto-refresh | 30 s | Every auto-refresh, 15 s, 30 s, 1 min, 5 min | Minimum time between background reloads of a GCP table (list APIs have per-minute quotas). History polling keeps its own per-profile setting |
| Vercel | Table auto-refresh | 30 s | Every auto-refresh, 15 s, 30 s, 1 min, 5 min | Minimum time between background reloads of a Vercel table (the API rate-limits each token) |

**Local storage** shows the disk used by KUA's data folder (`KUA_DATA_DIR` or `~/.kuadashboard`): the total, each SQLite database (used space, free pages and WAL journal), its tables with rows and size, every file with its last change, the browser storage used by views, filters and saved connections, the profiles with cached AWS costs, and the free disk space. It only reads; nothing is changed.

**Restore defaults** resets every option except the language.
