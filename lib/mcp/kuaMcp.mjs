/**
 * lib/mcp/kuaMcp.mjs
 * MCP (Model Context Protocol) server core for KUA. Lets coding agents that
 * speak MCP (Claude Code, Codex CLI, Cursor…) read what KUA already knows —
 * Advisor findings and log intelligence — as the same Markdown briefs the UI
 * copies (shared/agentBrief.mjs), or as JSON.
 *
 * Every tool goes through the KUA API running on this machine (KUA must be
 * open); nothing here talks to a cloud provider directly. All tools read,
 * except apply_application_change, which runs a KUApps change the agent
 * previewed and the user approved, only while the user allows agent writes
 * in KUA (#155). It never creates, changes or deletes cloud resources.
 * The KUA routes it uses read data KUA already has or free control-plane APIs,
 * so no tool triggers a billed call. Credentials never leave KUA: profiles are
 * listed by id, name and provider only, and log samples arrive sanitized.
 * The MySQL tools (#533) read a database within the agent level the user gave
 * each connection in KUA: structure and health at level 1, EXPLAIN and rows at
 * level 2, through checked, limited and masked read-only statements.
 *
 * Transport-agnostic: handle() takes one parsed JSON-RPC message and returns
 * the response (or null for notifications). mcp/server.mjs wires it to stdio.
 */

import { randomUUID } from 'node:crypto'
import { advisorBrief, logsBrief } from '../../frontend/src/shared/agentBrief.mjs'
import en from '../../frontend/src/locales/en.js'
import es from '../../frontend/src/locales/es.js'

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const LOCALES = { en, es }

const INSTRUCTIONS = [
  'KUA (Know Unified Administration) is a local dashboard for Kubernetes, AWS, GCP and Vercel.',
  'Use these tools to read its deterministic findings before fixing infrastructure or code:',
  'list_profiles first to pick an AWS, GCP or Vercel profile; use check_profile to diagnose provider access before a larger query, then aws_advisor, gcp_advisor, vercel_advisor or kubernetes_advisor;',
  'list_log_groups and log_intelligence for the errors seen in cached CloudWatch logs, list_kube_log_workloads and kube_log_intelligence for cached Kubernetes workloads, list_docker_log_containers and docker_log_intelligence for cached Docker containers, search_logs to find errors by meaning;',
  'list_kubernetes_contexts and kubernetes_architecture for a read-only Kubernetes inventory: Deployments, StatefulSets, DaemonSets, Pods, Services, Ingresses, ConfigMaps, Secret metadata, PVCs, PVs and Nodes, with their architecture relationships;',
  'cloud_resource_inventory for a read-only live inventory of AWS, GCP or Vercel resources, filterable by text and resource type; choose the provider profile first. Continue pages with nextCursor (cursors last five minutes and reuse one scan). It reads cloud control-plane APIs but never changes resources or downloads Lambda code.',
  'list_applications and product_advisor for KUApps applications; get_application, list_application_resources and get_architecture_graph read one KUA Application (its scopes, resources with their signal state, and architecture views) through the same service as the KUApps UI.',
  'search_resources finds what an AWS account, GCP project or Kubernetes context holds (by type, text, ARN or full name) with the exact input to attach it; recommend_application_resources suggests what else belongs to an application, with evidence and confidence.',
  'To change a KUA Application (create it, edit its details, attach or detach resources, link or unlink a view, manage its scopes, resources, thresholds and collection, dismiss suggestions), call preview_application_change, show the preview to the user, and only after they approve call apply_application_change with its planId and confirm true; get_application_change reads the outcome if a response is lost. Never apply without the user\'s approval and never retry an apply with a new preview to get around an error.',
  'Turning collection on and running it make billed AWS calls: their preview carries effects.cost; tell the user the estimated cost before asking for approval.',
  'For MySQL and MariaDB (when the Databases plugin is on): list_database_connections shows each connection with the level the user allows agents (0 off, 1 structure, 2 read, 3 request writes); describe_database, database_health, database_advisor (deterministic findings on indexes, tables, configuration and the recorded workload, each with its evidence and the statement a person could run) and database_workload (the workload KUA recorded while open: load, connections and the normalized statements that cost most) need level 1 and never return values; explain_query and run_read_query need level 2, and run_read_query runs one checked SELECT, SHOW, DESCRIBE or EXPLAIN with a row limit and masked sensitive columns. At level 3, preview_database_change proposes one write (UPDATE, DELETE, INSERT, REPLACE, or CREATE TABLE/INDEX, ALTER TABLE, DROP INDEX): KUA rehearses it, rolls it back and shows a pending request that only a person approves in the KUA desktop app (Databases → Requests); no tool applies it, so tell the user it is waiting and read its outcome with get_database_change. Only the user changes a level, in KUA: never ask them to lower protections to get around a refusal. PostgreSQL connections (engine postgres) take levels 1 to 3, with their own read checks, their own advisor checks (dead rows, autovacuum, sequences, transaction ID wraparound, invalid indexes, cache hit rate) and, at level 3, one INSERT, UPDATE or DELETE on one table with a key, schema-qualified, without subqueries and no DDL. SQL Server, Azure SQL and RDS for SQL Server connections (engine mssql) take levels 1 to 3 like PostgreSQL: run_read_query runs one SELECT or WITH … SELECT with T-SQL checks (no SELECT INTO, EXEC, OPENROWSET, xp_* or lock hints, no sys or INFORMATION_SCHEMA, no other database), explain_query gives the estimated plan as text, database_advisor checks missing, unused, redundant and fragmented indexes, stale statistics, identity columns near their limit, the transaction log, AUTO_SHRINK, AUTO_CLOSE, PAGE_VERIFY, Query Store and an enabled sa login, and at level 3 preview_database_change takes one INSERT, UPDATE or DELETE on one keyed table named schema.table, without subqueries, TOP or OUTPUT. Redis and Valkey connections (engine redis) take levels 1 to 3: at level 1 metrics, the slow log by command name, the advisor and key names with list_redis_keys (SCAN, never KEYS); at level 2 read_redis_value reads the first part of one key value, cut to a size, with sensitive keys and fields masked; at level 3 preview_database_change takes one SET, DEL or EXPIRE on one key, approved like any other change. A Redis connection can be a cluster: it has database 0 only, its metrics are the sum of every master and a key page continues from master to master. MongoDB, Atlas and DocumentDB connections (engine mongo) take levels 1 to 3: at level 3 preview_database_change takes one insertOne, or one updateOne ($set, $unset, $inc) or deleteOne by _id, approved like any other change and undoable; at level 2 find_documents reads documents of one collection with a filter, projection, sort and limit, or a read-only pipeline, masked by field name; at level 1 describe_database without schema lists the databases, with schema (a database name) its collections with counts, sizes, indexes and their use, and the field paths and types of a few sampled documents (never values); database_health shows operations running now and the slow ones the profiler recorded, by field name; database_advisor finds unused and redundant indexes, COLLSCAN queries and frequent filters without an index (with the profiler on), connections near the limit and replica set lag. SQLite files on the user\'s computer (engine sqlite) take levels 1 to 3: at level 3 preview_database_change takes one INSERT, UPDATE or DELETE on a keyed table of main, without subqueries, rehearsed and approved like any other change, only when the connection allows changes to its file, and KUA copies the file before applying it; at level 2 run_read_query runs one statement that reads rows (the read-only reader refuses anything else) with masked columns, and explain_query shows the query plan; at level 1 describe_database with schema main shows their tables, columns, indexes and foreign keys; database_health the file\'s pages, free space, journal mode and WAL size; database_advisor foreign keys without an index, redundant indexes, tables without a key, free pages, a large WAL and missing ANALYZE statistics. Firestore connections (engine firestore) read a Firestore database of a GCP profile (or the local emulator) at levels 1 to 3. At level 3 preview_database_change proposes one createDocument, updateDocument or deleteDocument that the person approves in the KUA desktop app. At level 2 read_firestore_documents reads documents by path or by query, counts them or lists a document\'s subcollections, masked by field name; each document returned is a billed read, so each answer carries cost (reads and dollars): ask for the fields you need, use the smallest limit and count instead of reading to count. At level 1 describe_database without schema gives the database settings (location, point-in-time recovery, delete protection), its root collections, composite indexes and TTL policies, with schema (a collection id) that collection group\'s indexes; never a document. listCollectionIds is billed as one document read per page (cost.reads and cost.usd in the answer, $0.03 per 100,000 reads); the Admin API reads are not listed as billed. database_advisor checks PITR, delete protection, indexes that need repair, redundant indexes and the composite index limit. DynamoDB connections (engine dynamodb) read the tables of an AWS profile in one region at levels 1 and 2, and take approved changes at level 3: preview_database_change with one putItem (a new item), updateItem or deleteItem by key, applied with the connection\'s write profile after the person approves it, billed by AWS (the request shows its estimated cost). At level 2 read_dynamodb_items reads items of one table with GetItem, Query or Scan, at most 100 and one page, masked by attribute name: these calls are billed by AWS, so each answer carries cost (read units and dollars on demand); prefer get or query over scan, ask for the attributes you need, and tell the user what a series of reads cost. At level 1 only calls DynamoDB does not bill: describe_database without schema lists the tables with keys, indexes, capacity, TTL and point-in-time recovery, with schema (a table name) one table in full; database_health the account\'s capacity limits; database_advisor tables without point-in-time recovery, deletion protection off in production, tables or indexes not active, capacity near the account limit and global indexes that copy every attribute. KUA never runs GetItem, Query or Scan at level 1. Rows you read are sent to your model provider: read only what the task needs and never copy personal data into code, issues or logs.',
  'For Docker and Podman hosts (when the Docker plugin is on): list_docker_hosts shows each host with what the user allows agents (off, inventory, logs); docker_inventory reads the host, containers, Compose projects, images, volumes and networks; docker_container reads one container\'s configuration (environment values with sensitive names masked) and, when the host allows logs, its last log lines and a stats sample; docker_advisor gives deterministic findings (privileged containers, mounted Docker socket, ports on all interfaces, credentials in env vars, root users, restart loops, OOM kills, missing limits and healthchecks, floating tags, unused images and volumes, outdated engine). To act on a host (start, stop, restart or remove a container, or clean up stopped containers, untagged images and unused volumes), call request_docker_action when the host allows "actions": KUA checks it and keeps it for the user, who approves or rejects it in the KUA desktop app; read the outcome with get_docker_action. Agents never run an action themselves, and must not request it again to get around a rejection.',
  'Briefs are snapshots: verify the current state before changing anything, and ask before destructive or billed operations.',
].join(' ')

/** t() over the bundled locales, same rules as the frontend (English fallback, {param} interpolation). */
export function translator(lang = 'en') {
  const locale = LOCALES[lang] || LOCALES.en
  return (key, params) => {
    const text = locale[key] ?? LOCALES.en[key] ?? key
    if (!params || typeof text !== 'string') return text
    return text.replace(/\{(\w+)\}/g, (_, name) => (params[name] ?? `{${name}}`))
  }
}

const profileProp = { type: 'string', description: 'KUA profile id or name (see list_profiles). Optional when there is a single profile of that provider.' }
const formatProp = { type: 'string', enum: ['markdown', 'json'], description: 'markdown (default): a brief ready to act on. json: the raw KUA data.' }
const langProp = { type: 'string', enum: ['en', 'es'], description: 'Language of the brief (default en).' }
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
const applicationProp = { type: 'string', description: 'KUA Application id or name (see list_applications). A name shared by several applications needs the id.' }
const SIGNAL_STATES = ['current', 'partial', 'stale', 'no_data', 'disabled', 'error', 'no_connection', 'unsupported']
const KUBERNETES_RESOURCE_TYPES = ['deployment', 'statefulset', 'daemonset', 'pod', 'service', 'ingress', 'configmap', 'secret', 'pvc', 'pv', 'node']
const CLOUD_PROVIDERS = ['aws', 'gcp', 'vercel']
const PROFILE_CHECK_PROVIDERS = [...CLOUD_PROVIDERS, 'kubernetes']
// Tools of a provider that comes from a KUA plugin (#300): hidden while the plugin is off.
const MYSQL_TOOLS = ['list_database_connections', 'describe_database', 'database_health', 'list_redis_keys', 'read_redis_value', 'find_documents', 'read_firestore_documents', 'read_dynamodb_items', 'database_advisor', 'database_workload', 'explain_query', 'run_read_query', 'preview_database_change', 'get_database_change']
const DOCKER_TOOLS = ['list_docker_hosts', 'docker_inventory', 'docker_container', 'docker_advisor', 'request_docker_action', 'get_docker_action', 'list_docker_log_containers', 'docker_log_intelligence']
const DOCKER_ACTIONS = ['start', 'stop', 'restart', 'remove', 'cleanup']
const DOCKER_CLEANUP = ['containers', 'images', 'volumes']
const TOOL_PROVIDER = { vercel_advisor: 'vercel', ...Object.fromEntries(MYSQL_TOOLS.map(name => [name, 'mysql'])), ...Object.fromEntries(DOCKER_TOOLS.map(name => [name, 'docker'])) }
// Always on (no plugin): a call for them never needs to ask KUA which plugins are on.
const BASE_PROVIDERS = new Set(['aws', 'gcp', 'kubernetes'])
const PROVIDER_LABEL = { aws: 'AWS', gcp: 'GCP', vercel: 'Vercel', kubernetes: 'Kubernetes', proxmox: 'Proxmox', mysql: 'Databases', docker: 'Docker' }
const dockerHostProp = { type: 'string', description: 'Docker host id or name (see list_docker_hosts). Optional when there is a single host.' }
const DOCKER_SECTIONS = ['overview', 'containers', 'compose', 'images', 'volumes', 'networks']
const connectionProp = { type: 'string', description: 'MySQL connection id or name (see list_database_connections). Optional when there is a single connection.' }

/**
 * The tools as this KUA offers them: without the tools of a provider that is off, and without that
 * provider in a `provider` enum. `off` is the set of provider ids turned off in KUA.
 */
export function toolsFor(off = new Set()) {
  if (!off.size) return TOOLS
  return TOOLS.filter(tool => !off.has(TOOL_PROVIDER[tool.name])).map(tool => {
    const provider = tool.inputSchema?.properties?.provider
    if (!Array.isArray(provider?.enum) || !provider.enum.some(value => off.has(value))) return tool
    return {
      ...tool,
      inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, provider: { ...provider, enum: provider.enum.filter(value => !off.has(value)) } } },
    }
  })
}

function pluginOffMessage(provider) {
  const label = PROVIDER_LABEL[provider] || provider
  return `The ${label} plugin is turned off in KUA (PLUGIN_DISABLED). Tell the user: turn it on in KUA → Plugins/Connections. Do not retry until they do.`
}
const CHANGE_OPERATIONS = [
  'application.create', 'application.update', 'resources.attach', 'resources.detach', 'view.link', 'view.unlink',
  'scopes.add', 'scopes.remove', 'resource.update', 'thresholds.update', 'collection.update', 'collection.run', 'recommendations.dismiss',
]
const CATALOG_PROVIDERS = ['aws', 'gcp', 'kubernetes']
// Names the client in KUA's audit log; KUA never grants anything because of it.
const ACTOR = { 'X-KUA-Actor': 'mcp', 'Content-Type': 'application/json' }

export const TOOLS = [
  {
    name: 'list_profiles',
    title: 'List KUA profiles',
    description: 'Lists the cloud profiles configured in KUA (id, name, provider). Credentials are never returned.',
    inputSchema: { type: 'object', properties: { provider: { type: 'string', enum: ['aws', 'gcp', 'vercel'], description: 'Only profiles of this provider.' } } },
  },
  {
    name: 'check_profile',
    title: 'Check provider connection',
    description: 'Runs a small read-only connectivity and access check for an AWS, GCP or Vercel profile, or a Kubernetes context. AWS verifies STS identity; GCP checks Cloud Run and Cloud Functions inventory access; Vercel checks project-list access; Kubernetes checks permission to list Deployments. Returns a concise status and safe next step, never credentials or raw provider errors.',
    inputSchema: { type: 'object', properties: {
      provider: { type: 'string', enum: PROFILE_CHECK_PROVIDERS, description: 'Provider to check.' },
      profile: profileProp,
      context: { type: 'string', description: 'Kubernetes context from list_kubernetes_contexts; optional when exactly one context exists.' },
    }, required: ['provider'] },
  },
  {
    name: 'aws_advisor',
    title: 'AWS Advisor findings',
    description: 'Good-practice findings for an AWS profile (security, infrastructure, architecture, development): root MFA, old keys, open ports, public or unencrypted RDS, deprecated Lambda runtimes, orphan volumes, public endpoint chains (dangling DNS, CloudFront bypass, missing WAF, HTTP, old TLS, unhealthy targets)… with affected resources and docs. Uses free control-plane APIs, cached 15 minutes.',
    inputSchema: { type: 'object', properties: { profile: profileProp, refresh: { type: 'boolean', description: 'Scan again instead of using the 15-minute cache (free control-plane calls).' }, format: formatProp, lang: langProp } },
  },
  {
    name: 'gcp_advisor',
    title: 'GCP Advisor findings',
    description: 'Good-practice findings for a GCP profile: default service accounts, public IPs, Cloud SQL backups and HA, bucket access, GKE hardening, deprecated runtimes… Reuses the last GCP overview KUA stored; set refresh to force a new inventory and Advisor scan.',
    inputSchema: { type: 'object', properties: { profile: profileProp, refresh: { type: 'boolean', description: 'Force a fresh GCP inventory and Advisor scan instead of reusing the stored overview.' }, format: formatProp, lang: langProp } },
  },
  {
    name: 'vercel_advisor',
    title: 'Vercel Advisor findings',
    description: 'Good-practice findings for a Vercel profile (account or team): secrets in plain env vars or shared with previews, unprotected previews, fork builds with secrets, failed production deploys, unverified domains, end-of-life Node.js… Reads env var names and types, never their values. Free Vercel API reads, cached 15 minutes.',
    inputSchema: { type: 'object', properties: { profile: profileProp, refresh: { type: 'boolean', description: 'Scan again instead of using the 15-minute cache (free Vercel API reads).' }, format: formatProp, lang: langProp } },
  },
  {
    name: 'kubernetes_advisor',
    title: 'Kubernetes Advisor findings',
    description: 'Good-practice findings for the current Kubernetes context of KUA: privileged or root containers, plain-text credentials in env vars, missing requests/limits/probes, single replicas, floating image tags, namespaces without NetworkPolicy…',
    inputSchema: { type: 'object', properties: { namespace: { type: 'string', description: 'Namespace to check (default: all).' }, format: formatProp, lang: langProp } },
  },
  {
    name: 'list_log_groups',
    title: 'List cached log groups',
    description: 'CloudWatch log groups cached by KUA for an AWS profile. Only cached groups have log intelligence.',
    inputSchema: { type: 'object', properties: { profile: profileProp } },
  },
  {
    name: 'log_intelligence',
    title: 'Log intelligence of a log group',
    description: 'What the logs of a cached CloudWatch log group show: error rates, recurring error signatures (sanitized), sensitive data reaching the logs, resources mentioned, and recommendations with evidence, Logs Insights queries and code snippets. Computed locally, no AWS call.',
    inputSchema: { type: 'object', properties: { profile: profileProp, group: { type: 'string', description: 'Log group name, e.g. /aws/lambda/orders.' }, format: formatProp, lang: langProp }, required: ['group'] },
  },
  {
    name: 'search_logs',
    title: 'Search errors by meaning',
    description: 'Finds recurring errors of the cached CloudWatch log groups (Kubernetes workloads with provider "kubernetes", Docker containers with provider "docker") by meaning, in any language ("timeouts against the database", "permisos denegados"), with a local embedding model. Returns log group, sanitized signature, occurrences and similarity. Requires Local ML enabled in KUA (Intelligence → Local ML); runs on this machine, no cloud call.',
    inputSchema: { type: 'object', properties: { provider: { type: 'string', enum: ['aws', 'kubernetes', 'docker'], description: 'aws (default): CloudWatch log groups of an AWS profile. kubernetes: cached workloads of the current Kubernetes context. docker: cached containers of a Docker host (pass host).' }, profile: profileProp, host: { type: 'string', description: 'With provider docker: the Docker host id or name.' }, query: { type: 'string', description: 'What to look for, in plain words.' }, group: { type: 'string', description: 'Only this log group or workload (default: all cached).' }, limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Maximum results (default 10).' } }, required: ['query'] },
  },
  {
    name: 'list_kube_log_workloads',
    title: 'List cached Kubernetes workloads',
    description: 'Kubernetes workloads whose pod logs KUA caches for the current context ("<namespace>/<kind>/<name>"), with events, size and last sync. Only cached workloads have log intelligence.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'kube_log_intelligence',
    title: 'Log intelligence of a Kubernetes workload',
    description: 'What the pod logs of a cached Kubernetes workload show: error rates, anomalies, recurring error signatures (sanitized), similar errors, sensitive data reaching the logs, and recommendations with evidence and queries. Computed locally from the KUA cache.',
    inputSchema: { type: 'object', properties: { group: { type: 'string', description: 'Workload as <namespace>/<deployments|statefulsets|daemonsets|pods>/<name> (see list_kube_log_workloads).' }, format: formatProp, lang: langProp }, required: ['group'] },
  },
  {
    name: 'list_docker_log_containers',
    title: 'List cached Docker containers',
    description: 'Containers of a Docker or Podman host whose logs KUA caches, with events, size and last sync. Only cached containers have log intelligence; the user adds them in KUA → Docker → Log intelligence. Needs the host to allow "logs".',
    inputSchema: { type: 'object', properties: { host: { type: 'string', description: 'Docker host id or name (see list_docker_hosts). Optional when there is a single host.' } } },
  },
  {
    name: 'docker_log_intelligence',
    title: 'Log intelligence of a Docker container',
    description: 'What the logs of a cached Docker container show: error rates, anomalies, recurring error signatures (sanitized, without colours or Docker framing), similar errors, sensitive data reaching the logs, and recommendations with evidence and queries. Computed locally from the KUA cache. Needs the host to allow "logs".',
    inputSchema: { type: 'object', properties: { host: { type: 'string', description: 'Docker host id or name (see list_docker_hosts). Optional when there is a single host.' }, container: { type: 'string', description: 'Container name (see list_docker_log_containers).' }, format: formatProp, lang: langProp }, required: ['container'] },
  },
  {
    name: 'list_kubernetes_contexts',
    title: 'List Kubernetes contexts',
    description: 'Lists Kubernetes contexts configured locally in KUA (context name and cluster alias only; API server addresses and credentials are not returned).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'kubernetes_architecture',
    title: 'Kubernetes architecture inventory',
    description: 'Read-only live inventory of a Kubernetes context: Deployments, StatefulSets, DaemonSets, Pods, Services, Ingresses, referenced ConfigMaps/Secret metadata/PVCs, available PVs and cluster Nodes. Includes health signals, warning event summaries and relationships such as owns, routes_to, runs_on, uses and bound_to. Filter by context, namespace, resource types and result limit. Secret values, event messages, API-server addresses and credentials are not returned.',
    inputSchema: { type: 'object', properties: {
      context: { type: 'string', description: 'Exact context id/name from list_kubernetes_contexts (default: all configured contexts).' },
      namespace: { type: 'string', description: 'Only resources in this namespace; cluster-scoped Nodes and PVs may still be included.' },
      resource_types: { type: 'array', uniqueItems: true, items: { type: 'string', enum: KUBERNETES_RESOURCE_TYPES }, description: 'Resource types to return (default: all).' },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum returned resources (default 200).' },
    } },
  },
  {
    name: 'cloud_resource_inventory',
    title: 'Cloud resource inventory',
    description: 'Read-only live architecture inventory for AWS, GCP or Vercel using a KUA profile. Search by resource name, identifier, type or region; optionally restrict AWS to CloudFormation stacks. AWS account is verified through STS. AWS regional inventory defaults to 500 resources; increase scan_limit up to 5000 and page through the snapshot with nextCursor. The estimate reports the effective cap and whether source discovery was truncated. AWS skips slow IAM execution-role policy expansion; architecture-map previews retain full IAM analysis. Does not mutate resources or download Lambda code.',
    inputSchema: { type: 'object', properties: {
      provider: { type: 'string', enum: CLOUD_PROVIDERS, description: 'Cloud provider to query.' },
      profile: profileProp,
      region: { type: 'string', description: 'AWS region (default: the profile region, then us-east-1).' },
      stack_names: { type: 'array', uniqueItems: true, items: { type: 'string' }, description: 'AWS only: inspect these CloudFormation stacks instead of the regional inventory.' },
      scan_limit: { type: 'integer', minimum: 1, maximum: 5000, description: 'AWS regional inventory scan cap (default 500, maximum 5000). This controls discovery; limit controls page size.' },
      search: { type: 'string', description: 'Case-insensitive substring in resource name, ARN, native id, type, region or stack.' },
      resource_types: { type: 'array', uniqueItems: true, items: { type: 'string' }, description: 'Only these provider-specific resource types.' },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum returned resources (default 100).' },
      cursor: { type: 'string', description: 'Continuation cursor returned by a previous page. Cursors expire after five minutes and are bound to the same provider profile.' },
    }, required: ['provider'] },
  },
  {
    name: 'list_applications',
    title: 'List KUApps applications',
    description: 'Applications registered in KUApps (id, name, provider, environment, region).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'product_advisor',
    title: 'Product Advisor findings',
    description: 'Product findings for a KUApps application: breached or default objectives, missing owner or environment, no pre-production stage, missing architecture or stale telemetry. No cloud calls.',
    inputSchema: { type: 'object', properties: { application: { type: 'string', description: 'Application id or name (see list_applications).' }, format: formatProp, lang: langProp }, required: ['application'] },
  },
  {
    name: 'get_application',
    title: 'KUA Application context',
    description: 'One KUA Application as KUApps sees it: identity, revision, portable scopes (provider, account/project/context, location) with whether this computer has a verified profile for each, architecture views, counts of resources by signal state and of relationships by status, and warnings. Scopes come from the application, never from the AWS profile selected in KUA. Local data only.',
    inputSchema: { type: 'object', properties: { application: applicationProp }, required: ['application'] },
  },
  {
    name: 'list_application_resources',
    title: 'Resources of a KUA Application',
    description: 'The canonical resources of a KUA Application: portable identity, provider scope, where KUA learned about each (sources), its signal state with the time of the latest data, and its relationships. health separately evaluates the latest local observation bucket against application thresholds: Kubernetes ready/observed pods and restarts, or ELB target 5xx rate, generated 5xx count and p95 latency, or Cloud Run 5xx rate and p95 latency. health is healthy, degraded or unknown; missing/stale/partial data never proves health. Pod counts are observed pods, not desired replicas. Use detail "summary" for compact identity, signal state and health status. "current" means recent data, not healthy. Local data only; no cloud calls.',
    inputSchema: { type: 'object', properties: { application: applicationProp, state: { type: 'string', enum: SIGNAL_STATES, description: 'Only resources in this signal state.' }, provider: { type: 'string', description: 'Only resources of this provider (aws, gcp, kubernetes, vercel…).' }, detail: { type: 'string', enum: ['full', 'summary'], description: 'Full resource context (default), or compact identity and signal state.' }, limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Maximum resources (default 100).' } }, required: ['application'] },
  },
  {
    name: 'get_architecture_graph',
    title: 'Architecture view of a KUA Application',
    description: 'One architecture view of a KUA Application at its current revision: nodes (with their registry resource and whether they are hidden in this view) and relationships with their status, confidence, the human decision and the kinds of evidence behind them. It is the stored view, not a live read of the cloud; evidence is historical. Only views that belong to the application are served.',
    inputSchema: { type: 'object', properties: { application: applicationProp, view: { type: 'string', description: 'View (architecture project) id or name; default: the first view of the application (see get_application).' }, limit: { type: 'integer', minimum: 1, maximum: 1000, description: 'Maximum nodes (default 300); relationships are limited to those between returned nodes.' } }, required: ['application'] },
  },
  {
    name: 'search_resources',
    title: 'Find resources to add to an application',
    description: 'Lists what an AWS account, GCP project or Kubernetes context holds, to attach it to a KUA Application: by type (types), by text (search), or one resource by ARN (aws) or full resource name (gcp). AWS: ec2, ebs-volume, s3, dynamodb, sqs, sns, ses, glue, stepfunctions, elb, targetgroup, route53, cloudfront, rds, apigateway, eks, ecs, eventbridge, lambda. GCP: gcp-compute-instance, gcp-disk, gcp-gke, gcp-sql, gcp-bucket, gcp-pubsub-topic, gcp-pubsub-subscription, gcp-cloud-run, gcp-cloud-run-job, gcp-function, gcp-firestore, gcp-memorystore, gcp-workflow, gcp-scheduler-job, gcp-tasks-queue, gcp-bigquery-dataset. Kubernetes: deployment, statefulset, daemonset, cronjob, job, service, ingress, pvc, pv (with the EBS volume or GCP disk behind it), node (with its EC2 instance). Every item has `attach`, the exact input for resources.attach. Continue with nextCursor (single use, five minutes). Only List/Describe calls, at no cost; failures name the types the profile cannot read.',
    inputSchema: { type: 'object', properties: {
      provider: { type: 'string', enum: CATALOG_PROVIDERS },
      profile: { type: 'string', description: 'AWS or GCP profile id or name (see list_profiles); optional when there is one profile of that provider.' },
      context: { type: 'string', description: 'Kubernetes context (see list_kubernetes_contexts); optional when there is one.' },
      namespace: { type: 'string', description: 'Kubernetes only: one namespace.' },
      region: { type: 'string', description: 'AWS region (default: the profile region, then us-east-1). S3, Route 53 and CloudFront are global.' },
      types: { type: 'array', items: { type: 'string' }, uniqueItems: true, description: 'Only these types (see the description).' },
      search: { type: 'string', description: 'Case-insensitive text in the name, identifier, type or details.' },
      arn: { type: 'string', description: 'AWS only: resolve this ARN (found tells whether it exists).' },
      name: { type: 'string', description: 'GCP only: resolve this full resource name.' },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Page size (default 100).' },
      cursor: { type: 'string', description: 'nextCursor of the previous page.' },
    }, required: ['provider'] },
  },
  {
    name: 'recommend_application_resources',
    title: 'Resources related to an application',
    description: 'What else belongs to a KUA Application, from what it already holds, each suggestion with evidence and confidence: Step Functions definitions (Lambda, Glue, DynamoDB, SQS, SNS, S3), Lambda environment ARNs and queue URLs (0.6), load balancer target groups and instances, EC2 EBS volumes, and for Kubernetes workloads the EKS cluster, node instances and workload → PVC → PV → EBS volume or GCP disk. note "released" marks an earlier volume of the same claim to review, not to attach blindly. Members, detached and dismissed resources are left out. Nothing is attached: pass the chosen suggestions\' `resource` to resources.attach (or their identityKey to recommendations.dismiss). Only Describe/Get/List calls, at no cost.',
    inputSchema: { type: 'object', properties: { application: applicationProp, minConfidence: { type: 'number', minimum: 0, maximum: 1, description: 'Only suggestions with at least this confidence (default 0).' } }, required: ['application'] },
  },
  {
    name: 'preview_application_change',
    title: 'Preview a KUApps change',
    description: 'Says what a change to a KUA Application would do, without changing it, and returns a planId valid for 15 minutes. Operations: application.create {name, environment?, team?, scopes?, cacheLogs?}; application.update {name?, environment?, team?}; resources.attach {resources: [{provider, type, key, name, arn?, scopeId?, location?, kubeContext?, namespace?, kind?}], cacheLogs?} (cacheLogs defaults to the setting of the application; effects.logs in the preview says which log groups start caching and effects.cost what the first load and refresh read: tell the user before approval) (each resource needs its native identifier and scope: an ARN, or scopeId and location; a kubeContext for Kubernetes; a name alone is refused; for an application without a provider the preview lists the scopes it will add so the resources can be collected); resources.detach {resourceIds} (registry ids from list_application_resources; the resource leaves the application, nothing is deleted in the cloud); view.link / view.unlink {projectId} (the view itself is kept); scopes.add {provider, scopeId, location?, label?} and scopes.remove {scopeKey, or provider + scopeId + location}; resource.update {resourceId, enabled?, name?, service?, logGroup?}; thresholds.update {thresholds: {errorRatePercent?, durationMs?, elb5xxRatePercent?, elbLatencyP95Ms?, cloudRun5xxRatePercent?, cloudRunLatencyP95Ms?, readyPodsPercent?, restartDelta?, recurringSignatureGrowthPercent?}}; collection.update {pollingEnabled} (turning it on schedules billed collection every 30 minutes); collection.run {} (collects once now); recommendations.dismiss {identityKeys}. Previews that cause AWS charges (collection.update on, collection.run, resource.update enabling a resource) include effects.cost with the calls and their estimated USD: tell the user the cost before asking for approval. Show the preview to the user before applying.',
    inputSchema: { type: 'object', properties: { application: { type: 'string', description: 'KUA Application id or name; not used by application.create.' }, operation: { type: 'string', enum: CHANGE_OPERATIONS }, input: { type: 'object', description: 'The fields of the operation. Attach examples: AWS {provider:"aws",type:"elb",key:"arn:aws:elasticloadbalancing:us-east-1:111111111111:loadbalancer/app/api/123",name:"api"}; GCP {provider:"gcp",type:"gcp-cloud-run",key:"projects/demo/locations/us-central1/services/api",name:"api",scopeId:"demo",location:"us-central1"}; Kubernetes {provider:"kubernetes",type:"kubernetes",kind:"Deployment",key:"prod/default/deployment/api",name:"api",kubeContext:"prod",namespace:"default"}; Vercel {provider:"vercel",type:"vercel-project",key:"prj_123",name:"api",scopeId:"team_123"}. Registry resourceType/nativeIdentifier/scope fields are also accepted. view.link imports eligible view nodes into the application: show effects.resources.count and effects.resources.add before approval.' } }, required: ['operation', 'input'] },
    annotations: { title: 'Preview a KUApps change', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'apply_application_change',
    title: 'Apply a previewed KUApps change',
    description: 'Applies a change previewed with preview_application_change. Call it only after the user approved that preview, with confirm true. KUA refuses it when the user has not allowed agents to change KUApps, when the application changed since the preview (it returns the current revision; preview again) or when the plan expired. Applying the same planId again returns the recorded outcome and writes nothing: if a response is lost, read it with get_application_change instead of previewing again. Never creates, changes or deletes cloud resources.',
    inputSchema: { type: 'object', properties: { planId: { type: 'string' }, confirm: { type: 'boolean', description: 'true only after the user approved the preview.' } }, required: ['planId', 'confirm'] },
    annotations: { title: 'Apply a previewed KUApps change', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  {
    name: 'list_database_connections',
    title: 'List database connections',
    description: 'The MySQL, MariaDB and PostgreSQL connections configured in KUA (id, name, engine) with the policy the user set for agents: level 0 off, 1 structure (schemas, tables, columns, indexes, foreign keys, sizes, health, never values), 2 read (also explain_query and run_read_query), 3 request writes; whether it is production; agentSchemas when rows may only come from some schemas. No server is contacted and no credentials are returned. PostgreSQL connections (engine postgres) offer levels 1 to 3: every tool works; preview_database_change takes one INSERT, UPDATE or DELETE (no DDL). SQL Server connections (engine mssql: SQL Server, Azure SQL, RDS for SQL Server) offer the same, with T-SQL. Redis and Valkey connections (engine redis) offer levels 1 to 3: describe_database (without schema the server, memory and keyspace; schema db0, db1… a first page of key names grouped by prefix), database_health (slow commands by name and duration, clients, latency), database_advisor and list_redis_keys at level 1, never values; read_redis_value at level 2; preview_database_change with one SET, DEL or EXPIRE at level 3. MongoDB connections (engine mongo) offer levels 1 to 3: find_documents at level 2; preview_database_change with one insertOne, or updateOne or deleteOne by _id, at level 3. SQLite files (engine sqlite) offer levels 1 to 3: run_read_query and explain_query at level 2; preview_database_change at level 3 when the connection allows changes to the file. Firestore connections (engine firestore) offer levels 1 to 3: read_firestore_documents at level 2, billed by Google, and at level 3 preview_database_change with createDocument, updateDocument or deleteDocument, approved by the person in KUA. DynamoDB connections (engine dynamodb) offer levels 1 to 3: read_dynamodb_items at level 2, preview_database_change at level 3, both billed by AWS. Plans: level 1 works on every KUA plan; levels 2 and 3 need Pro or Team. On Free the answer carries agentLevelLimit 1: work at level 1 whatever a connection allows, and tell the user what needs Pro instead of retrying.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'describe_database',
    title: 'Describe a database',
    description: 'Needs level 1. Without schema: the schemas and tables of the server with row estimates and sizes (MongoDB: its databases; with schema, one database\'s collections, indexes and sampled field types; SQLite: one schema, main; DynamoDB: its tables, and with schema one table; Firestore: its root collections, indexes and TTL policies, and with schema one collection group\'s). With schema: its columns (type, nullability, default, key), indexes and foreign keys; add table to keep only one table. Never reads rows. Cached 30 s; refresh reads again.',
    inputSchema: { type: 'object', properties: {
      connection: connectionProp,
      schema: { type: 'string', description: 'Schema (database) to describe.' },
      table: { type: 'string', description: 'Only this table of the schema.' },
      refresh: { type: 'boolean', description: 'Read again instead of the 30-second cache.' },
    } },
  },
  {
    name: 'list_redis_keys',
    title: 'List Redis keys',
    description: 'Needs level 1. Redis and Valkey connections only: one page of key names of a database with their type, TTL in ms (-1 without one) and size in bytes, never their values. KUA walks the keyspace with SCAN (never KEYS) and stops once it has count keys, or after 50 SCAN calls; a page can hold a few hundred keys more than count. cursor "0" in the answer means the scan is complete; pass the cursor it answered to read the next page. Key names can hold personal data: list only what the task needs.',
    inputSchema: { type: 'object', properties: {
      connection: connectionProp,
      db: { type: 'integer', minimum: 0, description: 'Database number (default the connection\'s, usually 0).' },
      match: { type: 'string', description: 'SCAN MATCH glob, such as user:* (default *).' },
      cursor: { type: 'string', description: 'The cursor a previous page answered (default "0", the start).' },
      count: { type: 'integer', minimum: 1, maximum: 1000, description: 'Keys wanted (default 100, at most 1000).' },
    } },
  },
  {
    name: 'find_documents',
    title: 'Read MongoDB documents',
    description: 'Needs level 2 and the KUA Pro or Team plan. MongoDB, Atlas and DocumentDB connections only: documents of one collection, in relaxed Extended JSON ({"$oid": …}, {"$date": …}), at most limit (default 20, at most 100) and about 256 KiB, strings cut at 2000 characters; more says there were more. Either a find (filter, projection, sort, skip) or a pipeline of read-only stages ($match, $project, $addFields, $set, $unset, $sort, $limit, $skip, $group, $count, $unwind, $sortByCount, $bucket, $bucketAuto, $sample, $replaceRoot, $replaceWith, $facet), at most 12; KUA adds the limit. Refused: $out, $merge, $lookup, $graphLookup, $unionWith, $where, $function, $accumulator, the admin, config and local databases, system.* collections, databases outside the connection\'s agentSchemas, and an expression that copies a field whose name looks sensitive (password, token, email…, plus the names the user added) under another name; such fields come back as "[masked]", and you may still filter and sort by them. Each read stops after 10 seconds. Documents are sent to your model provider: read only what the task needs and never copy personal data into code, issues or logs.',
    inputSchema: { type: 'object', required: ['database', 'collection'], properties: {
      connection: connectionProp,
      database: { type: 'string', description: 'The database, as describe_database lists it.' },
      collection: { type: 'string', description: 'The collection.' },
      filter: { type: 'object', description: 'A find filter in Extended JSON, such as {"status": "open", "_id": {"$oid": "…"}}.' },
      projection: { type: 'object', description: 'Fields to keep (1) or drop (0).' },
      sort: { type: 'object', description: 'Sort, such as {"createdAt": -1}.' },
      skip: { type: 'integer', minimum: 0, maximum: 10000, description: 'Documents to skip (default 0).' },
      pipeline: { type: 'array', items: { type: 'object' }, description: 'Instead of filter, projection, sort and skip: read-only aggregation stages.' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Documents wanted (default 20, at most 100).' },
    } },
  },
  {
    name: 'read_firestore_documents',
    title: 'Read Firestore documents',
    description: 'Needs level 2 and the KUA Pro or Team plan. Firestore connections only: documents as plain JSON (timestamps as {"$timestamp": "…"}, references as {"$ref": "path"}). operation get reads one document by path (collection/document, nested paths too); query reads documents of one collection (collection is an id or a path such as users/u1/notes; group true reads every collection with that id) with where filters, orderBy, select and limit; count says how many documents a query matches without returning them; collections lists the subcollections of one document. KUA builds the request: at most limit documents (default 20, at most 100), and a range or != filter orders by its field first, as Firestore does. A query with a range filter, or a filter with an orderBy on other fields, may need a composite index: Firestore answers with an error that names it. These reads are billed by Google: one document read per document returned (at least one per query), count one read per 1,000 index entries, collections one per page; $0.03 per 100,000 reads in us-central1. Each answer carries cost.reads and cost.usd, and the audit log records them. Ask for the fields you need with select and the smallest limit, prefer count to reading documents just to count them, and tell the user what a series of reads cost. Fields whose names look sensitive (password, token, email…) and the names in the connection\'s masked columns come back "[masked]", nested ones too. cursor in an answer reads the next page of the same query.',
    inputSchema: { type: 'object', properties: {
      connection: connectionProp,
      operation: { type: 'string', enum: ['get', 'query', 'count', 'collections'], description: 'Default: get with path, query with collection.' },
      path: { type: 'string', description: 'For get and collections: a document path, such as "orders/o1" or "users/u1/notes/n1".' },
      collection: { type: 'string', description: 'For query and count: a collection id or path, such as "orders" or "users/u1/notes".' },
      group: { type: 'boolean', description: 'For query and count: every collection with this id, at any depth (collection must be an id).' },
      where: { type: 'array', items: { type: 'object' }, description: 'Filters, all of which must hold: [{"field": "status", "op": "==", "value": "open"}]. op is ==, !=, <, <=, >, >=, array-contains, in, not-in or array-contains-any (in, not-in and array-contains-any take a list).' },
      orderBy: { type: 'array', items: { type: 'object' }, description: 'Order: [{"field": "created", "direction": "desc"}] or ["created"].' },
      select: { type: 'array', items: { type: 'string' }, description: 'Field paths to return, such as ["total", "customer.city"].' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Documents wanted (default 20, at most 100).' },
      cursor: { type: 'string', description: 'The cursor of the previous answer, for the next page of the same query.' },
    } },
  },
  {
    name: 'read_dynamodb_items',
    title: 'Read DynamoDB items',
    description: 'Needs level 2 and the KUA Pro or Team plan. DynamoDB connections only: items of one table, as plain JSON. operation get reads one item by key; query reads the items of one partition (keyCondition, optionally on an index); scan reads the table or index in order. KUA builds the request: at most limit items (default 20, at most 100) and one page of DynamoDB (1 MB); cursor in the answer reads the next page. Reads are eventually consistent unless consistent is true (twice the cost, not on an index). These calls are billed by AWS: each answer carries cost.readUnits and cost.usd (on demand, us-east-1 list price $0.125 per million read units; provisioned tables use their capacity; DynamoDB Local is free); scanned counts what DynamoDB read before filter, and that is what is billed. Prefer get and query to scan, and projection to whole items. Attributes whose names look sensitive (password, token, email…, plus the names the user added) come back as "[masked]", nested ones too; you may still filter by them. Binary comes back as [binary, N bytes], sets as arrays, strings cut at 2000 characters. Items are sent to your model provider: read only what the task needs and never copy personal data into code, issues or logs.',
    inputSchema: { type: 'object', required: ['table'], properties: {
      connection: connectionProp,
      table: { type: 'string', description: 'The table, as describe_database lists it.' },
      operation: { type: 'string', enum: ['get', 'query', 'scan'], description: 'Default: get with key, query with keyCondition, scan otherwise.' },
      key: { type: 'object', description: 'For get: the partition key and, when the table has one, the sort key, as plain JSON, such as {"pk": "user#1", "sk": 3}.' },
      index: { type: 'string', description: 'For query or scan: a global or local secondary index of the table.' },
      keyCondition: { type: 'string', description: 'For query: a key condition expression, such as "#pk = :pk AND begins_with(#sk, :prefix)".' },
      filter: { type: 'string', description: 'A filter expression, applied after DynamoDB reads (and bills) the items.' },
      projection: { type: 'string', description: 'Attributes to return, such as "#pk, title, #st".' },
      names: { type: 'object', description: 'Expression attribute names: {"#pk": "pk"}.' },
      values: { type: 'object', description: 'Expression attribute values as plain JSON: {":pk": "user#1", ":n": 3}.' },
      limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Items wanted (default 20, at most 100).' },
      cursor: { type: 'string', description: 'The cursor of the previous answer, for the next page.' },
      consistent: { type: 'boolean', description: 'Strongly consistent read (twice the read units). Default false.' },
      descending: { type: 'boolean', description: 'For query: highest sort key first.' },
    } },
  },
  {
    name: 'read_redis_value',
    title: 'Read a Redis value',
    description: 'Needs level 2. Redis and Valkey connections only: the value of one key, cut to a size. A string comes back up to 4 KiB (cut says it was longer, length is its full size in bytes); a list, set, sorted set, hash or stream its first 100 items, each up to 512 bytes, with length the full count and done false when there is more. Binary data comes back as base64 (encoding "base64"). A key whose name looks sensitive (password, token, session, email…) and hash or stream fields with such names come back as "[masked]", as do names the user added to the connection. Module types (JSON, time series) answer supported false. Nothing is written. Values are sent to your model provider: read only the keys the task needs and never copy personal data into code, issues or logs.',
    inputSchema: { type: 'object', required: ['key'], properties: {
      connection: connectionProp,
      db: { type: 'integer', minimum: 0, description: 'Database number (default the connection\'s, usually 0).' },
      key: { type: 'string', description: 'The key name, as list_redis_keys answered it.' },
    } },
  },
  {
    name: 'database_health',
    title: 'Database health',
    description: 'Needs level 1. Uptime, connections against max_connections, running threads, slow queries, buffer pool, read-only state; the processes (never their statement text), sessions waiting for a lock and what blocks them, and the slowest normalized statements (values replaced by ?) from performance_schema. A section that could not be read says why. Cached 10 s.',
    inputSchema: { type: 'object', properties: { connection: connectionProp, refresh: { type: 'boolean', description: 'Read again instead of the 10-second cache.' } } },
  },
  {
    name: 'database_advisor',
    title: 'Database advisor',
    description: 'Needs level 1. Deterministic findings for one connection, ranked by severity, each with its evidence: redundant and unused indexes, tables without a primary key, fragmentation, AUTO_INCREMENT near its maximum, connections near max_connections, slow log off, relaxed durability in production, and, from the workload KUA recorded while open, statements that scan without an index, statements that cost most, temporary tables on disk, buffer pool misses and row lock waits. On MySQL and MariaDB, trends compares the last 24 hours with the recorded history: statements slower than usual, statements that read far more rows than before, hours with unusual load, table growth projected 30 and 90 days, and the quietest hour for maintenance. Suggestions are statements a person can propose and approve in KUA; this tool changes nothing. sources says what could not be checked and why (not recorded, not enough samples, uptime too short, a privilege). No values.',
    inputSchema: { type: 'object', properties: { connection: connectionProp, hours: { type: 'integer', minimum: 1, maximum: 720, description: 'Window of recorded workload, in hours (default 24, at most 30 days).' }, refresh: { type: 'boolean', description: 'Read the structure again instead of the 60-second cache.' } } },
  },
  {
    name: 'database_workload',
    title: 'Database workload',
    description: 'Needs level 1. The workload KUA recorded for one connection while it was open (every 5 minutes, only when the user turned recording on in KUA → Databases → Advisor): queries per second, connections and running threads over time, server restarts, and the normalized statements (values replaced by ?) with their calls, total and average time, share of time, rows examined per row sent and calls without an index in the window. For Redis and Valkey the statements are commands by name (INFO commandstats) and the counters include keyspace_hits, keyspace_misses and evicted_keys; for MongoDB they are database.collection names from top, and the counters include scanned_objects and returned_documents. Never a key, value or document. SQLite and DynamoDB record none. recording false means the user has not turned it on: tell them where; do not ask to lower any protection.',
    inputSchema: { type: 'object', properties: { connection: connectionProp, hours: { type: 'integer', minimum: 1, maximum: 720, description: 'Window of recorded workload, in hours (default 24, at most 30 days).' } } },
  },
  {
    name: 'explain_query',
    title: 'Explain a query',
    description: 'Needs level 2 and the KUA Pro or Team plan: an execution plan can reveal values. The execution plan of one SELECT (or WITH … SELECT): KUA adds EXPLAIN itself and returns the classic table (access type, key, rows estimate, Extra). The query is checked like run_read_query: one statement, no block comments, no files, locks, waits or writes. The MySQL user needs SELECT on the tables to explain them. On PostgreSQL the plan comes back as the lines of EXPLAIN (text format), checked like run_read_query. On SQL Server it is the estimated plan of SHOWPLAN_TEXT, one line per operator; the query does not run.',
    inputSchema: { type: 'object', properties: { connection: connectionProp, sql: { type: 'string', description: 'The SELECT to explain, without EXPLAIN.' } }, required: ['sql'] },
  },
  {
    name: 'run_read_query',
    title: 'Run a read-only query',
    description: 'Needs level 2 and the KUA Pro or Team plan. Runs one SELECT, WITH … SELECT, SHOW, DESCRIBE or EXPLAIN in a READ ONLY transaction with a 10-second limit. Refused: several statements, block comments (/*! */ and /*+ */ run as code), INTO, LOAD_FILE, SLEEP, BENCHMARK, GET_LOCK, FOR UPDATE/SHARE, sequences, writes, the statements of other sessions (PROCESSLIST, SHOW ENGINE) and the performance_schema, sys and mysql schemas; write a column named like a keyword between backquotes. A server error that could carry a value comes back as its code only. KUA applies the row limit on the server (default 100, at most 500) and about 256 KiB of answer, and masks columns whose name looks sensitive (email, password, token, rut, card, phone…) as [masked]. On PostgreSQL the checks are its own: SELECT, WITH, TABLE, VALUES, SHOW and EXPLAIN; no data-modifying WITH, SELECT INTO or row locks; functions a read-only transaction does not stop are refused by name (pg_terminate_backend, pg_sleep, pg_advisory_*, pg_read_*, dblink, set_config, nextval…); pg_catalog and information_schema are not read; a quoted identifier keeps a column named like a keyword. On SQL Server: SELECT and WITH … SELECT only, in a transaction KUA rolls back with SET ROWCOUNT; refused: SELECT INTO, EXEC, OPENROWSET/OPENQUERY/OPENDATASOURCE, xp_ and sp_ procedures, lock hints (UPDLOCK, XLOCK, HOLDLOCK…), WAITFOR, NEXT VALUE FOR, @variables and #temp tables, three-part names (other databases) and the sys and INFORMATION_SCHEMA schemas; [brackets] keep a column named like a keyword. Rows go to your model provider: select only the columns the task needs.',
    inputSchema: { type: 'object', properties: {
      connection: connectionProp,
      sql: { type: 'string', description: 'One read statement. MySQL: qualify tables with their schema (shop.orders), there is no default schema. PostgreSQL: unqualified names resolve in the schemas agents may read (agentSchemas), or the default search_path when there is no list. SQL Server: qualify tables with their schema (dbo.orders); unqualified names resolve in the user\'s default schema.' },
      limit: { type: 'integer', minimum: 1, maximum: 500, description: 'Rows to return (default 100, at most 500).' },
    }, required: ['sql'] },
  },
  {
    name: 'preview_database_change',
    title: 'Propose a database change',
    description: 'Needs level 3 and the KUA Pro or Team plan. Proposes one write: UPDATE or DELETE of one table (schema.table, with WHERE), INSERT or REPLACE, or DDL (CREATE TABLE, CREATE INDEX, ALTER TABLE, DROP INDEX), maintenance (ANALYZE TABLE or OPTIMIZE TABLE of one table) or SET PERSIST of one server setting the advisor suggests (MySQL 8.0 or later; refused when the connection limits agents to some schemas). Redis and Valkey: one SET "key" "value" [EX seconds] (a string, never over a key of another type; without EX it removes the TTL of the key), DEL "key" (a collection of at most 10000 items) or EXPIRE "key" seconds, with the key and value as bare words or JSON strings; KUA reads the key with the write user and shows its state before and after, and the change aborts if the key is written before the person approves it. DynamoDB: one putItem("table", {item}) that adds a new item (never overwrites one), updateItem("table", {key}, {"set": {…}, "remove": […], "add": {"n": 1}}) on top-level attributes other than the key, or deleteItem("table", {key}), values as plain JSON; the write profile reads the item (strongly consistent) and KUA shows it before and after (sensitive attributes masked) with the estimated cost, and the write is conditioned on the exact item shown, so an item written before the person approves aborts the change; each applied change can be undone. Firestore: one createDocument("collection/id", {fields}) that adds a new document (never overwrites one), updateDocument("collection/id", {"set": {"status": "paid", "address.city": "Lima"}, "remove": ["draft"], "increment": {"visits": 1}}) on field paths, or deleteDocument("collection/id"), nested paths too (users/u1/notes/n1), values as plain JSON ({"$timestamp": "…"} for a timestamp); the write profile reads the document and KUA shows it before and as it will be written (sensitive fields masked) with the estimated cost (billed by Google: one read and one write or delete), and Firestore writes only if the document still has the update time shown, so a document written before the person approves aborts the change; each applied change can be undone. SQLite: as PostgreSQL, on a table of main (main.table or the bare name), with no INSERT OR …; triggers run in the rehearsal, which rolls back, and KUA copies the file before it applies the change or its undo. MongoDB: one insertOne("db", "collection", {document}) (KUA adds an ObjectId _id when there is none), updateOne("db", "collection", {"_id": …}, {"$set": {…}, "$unset": {…}, "$inc": {…}}) or deleteOne("db", "collection", {"_id": …}), arguments in Extended JSON; only those three update operators, no upsert, no change to _id, no field names starting with $; the write user reads the document and KUA shows it before and after (sensitive fields masked), and the write matches only the exact document shown, so a document written before the person approves aborts the change; each applied change can be undone. PostgreSQL: one INSERT, UPDATE or DELETE on one table with a primary or unique key, named schema.table, without subqueries, RETURNING or ON CONFLICT, at most 500 rows, no change to a key column and no DDL; it is rehearsed with triggers and cascades included. SQL Server: the same, in T-SQL, without TOP, OUTPUT, table hints, MERGE or three-part names; KUA locks the rows with UPDLOCK, HOLDLOCK and reads the keys of an insert with OUTPUT INSERTED. KUA checks it, counts the rows it touches, explains it and, for InnoDB tables, rehearses it with the connection\'s write user inside a transaction that is rolled back, returning a few rows before and after (sensitive columns masked), the risk and a planId. Nothing changes. The request waits for a person to approve it in the KUA desktop app (Databases → Requests): there is no tool to apply it, and confirm flags are ignored. When applied, KUA rolls it back if its rows or values differ from the rehearsal. Write values as literals: time and random functions, variables, sequences and stored functions are refused, and so is LIMIT without ORDER BY. A change reads only what the read user may read, and touches at most 10000 rows. DDL commits at once and is never rehearsed; a production connection refuses it unless the user allowed DDL there. Refused: DROP TABLE, TRUNCATE, GRANT, RENAME, partitions, CREATE TABLE … SELECT and other statements a person should run.',
    inputSchema: { type: 'object', properties: {
      connection: connectionProp,
      sql: { type: 'string', description: 'One statement, tables written with their schema (shop.orders). Redis: one command, SET "key" "value" [EX seconds], DEL "key" or EXPIRE "key" seconds. MongoDB: insertOne("db", "coll", {…}), updateOne("db", "coll", {"_id": …}, {"$set": {…}}) or deleteOne("db", "coll", {"_id": …}). DynamoDB: putItem("table", {…}), updateItem("table", {key}, {"set": {…}}) or deleteItem("table", {key}). Firestore: createDocument("coll/id", {…}), updateDocument("coll/id", {"set": {…}}) or deleteDocument("coll/id").' },
      reason: { type: 'string', description: 'Why: shown to the person who approves it.' },
    }, required: ['sql', 'reason'] },
    annotations: { title: 'Propose a database change', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: 'get_database_change',
    title: 'State of a database change',
    description: 'Needs the KUA Pro or Team plan, like preview_database_change. A proposed MySQL change: pending (waiting for a person in KUA), applied (rows changed, binlog position when available), aborted (it would have changed more rows than the preview; nothing changed), failed, rejected, expired (after 24 hours) or cancelled (its connection was deleted).',
    inputSchema: { type: 'object', properties: { planId: { type: 'string' } }, required: ['planId'] },
  },
  {
    name: 'list_docker_hosts',
    title: 'List Docker hosts',
    description: 'The Docker and Podman hosts configured in KUA: id, name, transport (local socket, SSH or TCP with TLS) and what the user allows agents (off, inventory, logs, actions: each includes the ones before). Credentials are never returned.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'docker_inventory',
    title: 'Docker host inventory',
    description: 'Read-only inventory of a Docker or Podman host: engine and host (OS, CPUs, memory, rootless), containers (image, state, published ports, Compose project and service), Compose projects, images (size, tags, how many containers use each, untagged), volumes (in use or not) and networks. Needs the host to allow at least "inventory". Cached 15 seconds.',
    inputSchema: { type: 'object', properties: {
      host: dockerHostProp,
      section: { type: 'string', enum: DOCKER_SECTIONS, description: 'Only this part (default overview: host, totals and Compose projects).' },
      filter: { type: 'string', description: 'Only items whose name, image, tag or project contains this text.' },
      refresh: { type: 'boolean', description: 'Read again instead of the 15-second cache.' },
    } },
  },
  {
    name: 'docker_container',
    title: 'Docker container',
    description: 'One container: command, restart policy and count, health, user, privileged mode, capabilities, limits, ports, mounts, networks and environment (values whose name looks sensitive are [masked]). With logs true, also its last log lines (stdout and stderr, colours removed) and one CPU/memory/network/disk sample: that needs the host to allow "logs". Log lines may contain data that masking by name does not catch: do not copy personal data or secrets into code, issues or chats.',
    inputSchema: { type: 'object', properties: {
      host: dockerHostProp,
      container: { type: 'string', description: 'Container name or id (see docker_inventory section containers).' },
      logs: { type: 'boolean', description: 'Also read its last log lines and a stats sample (the host must allow logs).' },
      tail: { type: 'integer', minimum: 1, maximum: 2000, description: 'Log lines to read (default 200).' },
    }, required: ['container'] },
  },
  {
    name: 'docker_advisor',
    title: 'Docker Advisor findings',
    description: 'Good-practice findings for a Docker or Podman host (security, infrastructure, architecture, development): privileged containers, dangerous capabilities, mounted Docker socket or host paths, host namespaces, ports published on all interfaces, credentials in env vars (names only), root users, unhealthy containers, restart loops, OOM kills, crashes, missing restart policy, memory limits and healthchecks, the default bridge, floating image tags, untagged images, unused volumes and an outdated engine. Reads the Engine API (one inspect per container, up to 200), cached 5 minutes.',
    inputSchema: { type: 'object', properties: { host: dockerHostProp, refresh: { type: 'boolean', description: 'Scan again instead of the 5-minute cache.' }, format: formatProp, lang: langProp } },
  },
  {
    name: 'request_docker_action',
    title: 'Request a Docker action',
    description: 'Asks the user to run an action on a Docker or Podman host: start, stop, restart or remove (a stopped container only) one container, or cleanup: remove stopped containers, untagged images no container uses and volumes no container mounts. Needs the host to allow "actions" (list_docker_hosts) and the KUA Pro or Team plan. Nothing runs now: KUA checks the action against the host, keeps it as a pending request with the exact container (by id) or the exact items and the space they free, and the user approves or rejects it in the KUA desktop app (Docker → Requests). Requests expire after 24 hours. Tell the user what you requested and why.',
    annotations: { title: 'Request a Docker action', readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        host: dockerHostProp,
        action: { type: 'string', enum: DOCKER_ACTIONS },
        container: { type: 'string', description: 'Container name or id, for start, stop, restart and remove.' },
        cleanup: { type: 'array', items: { type: 'string', enum: DOCKER_CLEANUP }, description: 'For cleanup: what to remove (default all three).' },
        reason: { type: 'string', description: 'Why, in one or two sentences: the user reads it before approving.' },
      },
      required: ['action', 'reason'],
    },
  },
  {
    name: 'get_docker_action',
    title: 'State of a Docker action',
    description: 'A requested Docker action: pending (waiting for the user in KUA), applied, partial (a cleanup removed some items; the others were in use again and were skipped, never forced), failed, rejected, expired (after 24 hours) or cancelled (its host was deleted). Without requestId, the requests of the host, newest first.',
    inputSchema: { type: 'object', properties: { host: dockerHostProp, requestId: { type: 'string' }, status: { type: 'string', enum: ['pending', 'applied', 'partial', 'failed', 'rejected', 'expired', 'cancelled'] } } },
  },
  {
    name: 'get_application_change',
    title: 'Outcome of a KUApps change',
    description: 'The state of a change plan: planned, expired, applied, partial, failed or conflict, with its preview, the outcome of each item and the application revision before and after. Use it when an apply response was lost.',
    inputSchema: { type: 'object', properties: { planId: { type: 'string' } }, required: ['planId'] },
  },
].map(tool => ({ ...tool, annotations: tool.annotations || { title: tool.title, ...READ_ONLY } }))

/** Error whose message is meant for the agent (returned as a tool error, not a protocol error). */
class ToolError extends Error {}

function matches(value, query) {
  return String(value || '').toLowerCase() === String(query || '').toLowerCase()
}

/**
 * @param options.request (path, { headers }) => Promise<parsed JSON>; throws on HTTP errors
 * @param options.version server version reported to clients
 */
/**
 * What initialize tells the agent about the KUA it reads, so a closed KUA or
 * an MCP server older than KUA is explained before any tool fails.
 */
export function connectionNote(kua, version) {
  if (!kua) return ''
  if (!kua.reachable) return `KUA is not running at ${kua.url}: ask the user to open KuaDashboard (every tool fails until it is open).`
  const note = `Connected to KUA${kua.version ? ` ${kua.version}` : ''} at ${kua.url}.`
  return kua.version && kua.version !== version
    ? `${note} This MCP server is ${version}: restart the agent session so it uses the server of the KUA version that is running.`
    : note
}

/**
 * @param options.locate  async () => { url, version, reachable, source }: the KUA this server reads (optional)
 */
export function createKuaMcp({ request, version = '0.0.0', now = () => Date.now(), locate = null }) {
  if (typeof request !== 'function') throw new Error('request is required')
  const inventoryPageCache = new Map()

  async function profiles(provider) {
    const list = await request('/api/cloud/envs/profiles')
    return (Array.isArray(list) ? list : [])
      .filter(profile => !provider || profile.provider === provider)
      .map(({ id, name, provider: kind, category }) => ({ id, name, provider: kind, ...(category ? { category } : {}) }))
  }

  /**
   * Profiles of the CLIs on this computer (~/.aws/config, gcloud configurations),
   * which KUA uses directly as "local:<name>". Names only, never credentials.
   */
  async function localProfiles(provider) {
    const sources = {
      aws: ['/api/cloud/aws/local-profiles', item => ({ region: item.region ?? null })],
      gcp: ['/api/cloud/gcp/gcloud-configs', item => ({ project: item.project ?? null })],
    }
    if (!sources[provider]) return []
    const [path, extra] = sources[provider]
    const list = await request(path).catch(() => [])
    return (Array.isArray(list) ? list : []).filter(item => item?.name)
      .map(item => ({ id: `local:${item.name}`, name: item.name, provider, source: 'local', ...extra(item) }))
  }

  const ADD_PROFILE = 'Add one in KUA with the key icon of the top bar (Env Manager)'
  const CLI_FILE = { aws: '~/.aws/config', gcp: 'gcloud configurations' }
  const listed = list => list.map(p => `${p.name} (${p.id})`).join(', ')

  /** A KUA profile by id or name, else a CLI profile of this computer by name. */
  async function resolveProfile(provider, query) {
    const list = await profiles(provider)
    const label = provider.toUpperCase()
    if (query) {
      const found = list.find(p => matches(p.id, query)) || list.find(p => matches(p.name, query))
      if (found) return found
      const local = await localProfiles(provider)
      const cli = local.find(p => matches(p.id, query)) || local.find(p => matches(p.name, query))
      if (cli) return cli
      throw new ToolError(`No ${label} profile "${query}". In KUA: ${listed(list) || 'none'}. On this computer (${CLI_FILE[provider] || 'CLI'}): ${listed(local) || 'none'}.`)
    }
    if (list.length === 1) return list[0]
    if (list.length > 1) throw new ToolError(`Several ${label} profiles exist; pass "profile" with one of: ${listed(list)}`)
    const local = await localProfiles(provider)
    if (local.length === 1) return local[0]
    if (local.length > 1) throw new ToolError(`KUA has no ${label} profile, but this computer has ${local.length} in ${CLI_FILE[provider]}: pass "profile" with one of ${local.map(p => p.name).join(', ')}. To keep one in KUA: ${ADD_PROFILE.toLowerCase()}.`)
    throw new ToolError(`KUA has no ${label} profile${CLI_FILE[provider] ? ` and none was found in ${CLI_FILE[provider]}` : ''}. ${ADD_PROFILE}.`)
  }

  async function applications() {
    const list = await request('/api/architecture/applications/catalog')
    return Array.isArray(list) ? list : []
  }

  /**
   * A KUA Application through the KUApps service (the one the UI uses), by id or name. The
   * application decides its scopes: nothing here falls back to the AWS profile selected in KUA.
   */
  async function kuaApplication(query) {
    if (!query) throw new ToolError('"application" is required (see list_applications).')
    const list = await request('/api/kua-apps/applications')
    const all = Array.isArray(list) ? list : []
    const byId = all.filter(item => matches(item.id, query))
    const found = byId.length ? byId : all.filter(item => matches(item.name, query))
    if (!found.length) throw new ToolError(`No KUA Application "${query}". Available: ${all.map(app => `${app.name} (${app.id})`).join(', ') || 'none; create one in KUApps'}.`)
    if (found.length > 1) throw new ToolError(`Several KUA Applications are named "${query}"; pass the id: ${found.map(app => `${app.id} (${app.environment || 'no environment'})`).join(', ')}.`)
    return found[0]
  }
  const appPath = (app, suffix = '') => `/api/kua-apps/applications/${encodeURIComponent(app.id)}${suffix}`
  const countBy = (items, key) => items.reduce((counts, item) => {
    const value = key(item) || 'unknown'
    counts[value] = (counts[value] || 0) + 1
    return counts
  }, {})

  const headersFor = profile => ({ 'X-Profile-Id': profile.id })

  async function mysqlConnections() {
    const body = await request('/api/cloud/mysql/connections')
    return Array.isArray(body?.connections) ? body.connections : []
  }

  /** A MySQL connection by id or name; its level is checked by KUA on every call. */
  async function mysqlConnection(query) {
    const list = await mysqlConnections()
    const named = list.map(item => `${item.name} (${item.id}, level ${item.policy?.level ?? 0})`).join(', ')
    if (query) {
      const found = list.find(item => matches(item.id, query)) || list.find(item => matches(item.name, query))
      if (found) return found
      throw new ToolError(`No MySQL connection "${query}". In KUA: ${named || 'none'}.`)
    }
    if (list.length === 1) return list[0]
    if (list.length > 1) throw new ToolError(`Several MySQL connections exist; pass "connection" with one of: ${named}.`)
    throw new ToolError('KUA has no database connection. The user adds one in KUA → Databases (the Databases plugin must be on).')
  }

  async function dockerHost(query) {
    const body = await request('/api/cloud/docker/hosts')
    const list = Array.isArray(body?.hosts) ? body.hosts : []
    const named = list.map(item => `${item.name} (${item.id}, agents: ${item.aiAccess})`).join(', ')
    if (query) {
      const found = list.find(item => matches(item.id, query)) || list.find(item => matches(item.name, query))
      if (found) return found
      throw new ToolError(`No Docker host "${query}". In KUA: ${named || 'none'}.`)
    }
    if (list.length === 1) return list[0]
    if (list.length > 1) throw new ToolError(`Several Docker hosts exist; pass "host" with one of: ${named}.`)
    throw new ToolError('KUA has no Docker host. The user adds one in KUA → Docker (the Docker plugin must be on).')
  }
  const dockerFilter = (items, filter, fields) => (filter ? items.filter(item => fields(item).some(value => matches(String(value ?? ''), filter) || String(value ?? '').toLowerCase().includes(String(filter).toLowerCase()))) : items)
  const LOGS_NOTICE = 'These log lines were sent to your model provider. Environment values with sensitive names are masked, but log text is not: do not copy personal data or secrets into code, issues or chats.'

  const mysqlPath = (path, refresh) => `/api/cloud/mysql${path}${refresh ? '?refresh=1' : ''}`
  const ROWS_NOTICE = 'These rows were sent to your model provider. Columns whose name looks sensitive are [masked], but masking by name is not perfect: do not copy personal data into code, issues or logs.'
  const json = value => JSON.stringify(value, null, 2)

  function advisorOutput(report, args, context, lens = 'technical') {
    if (report?.error) throw new ToolError(`KUA could not build the Advisor report: ${report.error}`)
    // Free plan: KUA only shares the counts (lib/plans.js gateAdvisor).
    if (report?.locked) {
      const { findings, high, medium, low } = report.totals || {}
      throw new ToolError(`The KUA Advisor is part of the Pro plan. This scan found ${findings ?? 0} finding(s): ${high ?? 0} high, ${medium ?? 0} medium, ${low ?? 0} low. The user can upgrade in KUA → Help & Options → Account to see them.`)
    }
    if (args.format === 'json') return json(report)
    const t = translator(args.lang)
    const labelled = Object.fromEntries(Object.entries(context).map(([key, value]) => [t(`agentBrief.field.${key}`), value]))
    if (report?.stale === true) labelled[t('agentBrief.field.dataFreshness')] = t('agentBrief.freshness.stale')
    else if (report?.fromCache === true) labelled[t('agentBrief.field.dataFreshness')] = t('agentBrief.freshness.cached')
    else if (report?.fromCache === false) labelled[t('agentBrief.field.dataFreshness')] = t('agentBrief.freshness.fresh')
    return advisorBrief(report, { t, lens, context: labelled, now: now() })
  }

  const handlers = {
    // A provider without KUA profiles also lists the CLI profiles of this computer (source "local"), usable as is.
    async list_profiles(args) {
      const list = await profiles(args.provider)
      const empty = ['aws', 'gcp'].filter(provider => (!args.provider || args.provider === provider) && !list.some(p => p.provider === provider))
      const local = (await Promise.all(empty.map(localProfiles))).flat()
      return json([...list, ...local])
    },

    async check_profile(args) {
      if (!PROFILE_CHECK_PROVIDERS.includes(args.provider)) throw new ToolError(`\"provider\" must be one of: ${PROFILE_CHECK_PROVIDERS.join(', ')}.`)
      if (args.provider === 'kubernetes') {
        const data = await request('/api/architecture/kubernetes/contexts')
        const contexts = data?.contexts || []
        const selected = args.context
          ? contexts.find(context => matches(context.id, args.context) || matches(context.name, args.context))
          : contexts.length === 1 ? contexts[0] : null
        if (args.context && !selected) return json({ provider: 'kubernetes', status: 'not_found', context: args.context, nextStep: 'Choose a context returned by list_kubernetes_contexts.' })
        if (!selected) return json({
          provider: 'kubernetes',
          status: contexts.length ? 'selection_required' : 'not_configured',
          contexts: contexts.map(context => ({ id: context.id, name: context.name, cluster: context.cluster })),
          nextStep: contexts.length ? 'Pass context with one of the listed context names.' : 'Configure a Kubernetes context in KUA first.',
        })
        return json({ provider: 'kubernetes', ...await request('/api/architecture/kubernetes/check', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: { context: selected.id } }) })
      }

      const profile = await resolveProfile(args.provider, args.profile)
      try {
        if (args.provider === 'aws') {
          const identity = await request('/api/cloud/aws/account', { headers: headersFor(profile) })
          if (!/^\d{12}$/.test(String(identity?.account || ''))) return json({
            provider: 'aws', profile: profile.name, status: 'unverified', code: 'STS_IDENTITY_UNAVAILABLE',
            checks: [{ name: 'sts:GetCallerIdentity', status: 'failed' }],
            nextStep: 'Check that the selected AWS profile credentials are current and allow sts:GetCallerIdentity.',
          })
          return json({
            provider: 'aws', profile: profile.name, status: 'connected',
            scope: { account: identity.account, region: identity.region || null },
            checks: [{ name: 'sts:GetCallerIdentity', status: 'passed' }],
            nextStep: 'Identity is verified. Other AWS service permissions are checked when those resources are queried.',
          })
        }

        if (args.provider === 'gcp') {
          const preview = await request('/api/architecture/clouds/gcp/architecture/preview', {
            method: 'POST', headers: { ...headersFor(profile), 'Content-Type': 'application/json' }, body: {},
          })
          return json({
            provider: 'gcp', profile: profile.name, status: 'connected',
            scope: { project: preview?.scope?.projectId || null },
            checks: [
              { name: 'run.googleapis.com/services.list', status: 'passed' },
              { name: 'cloudfunctions.googleapis.com/functions.list', status: 'passed' },
            ],
            resources: countBy(preview?.nodes || [], node => node.resourceType),
            nextStep: 'The selected project and inventory APIs are accessible.',
          })
        }

        const projects = await request('/api/cloud/vercel/projects', { headers: headersFor(profile) })
        return json({
          provider: 'vercel', profile: profile.name, status: 'connected',
          checks: [{ name: 'projects.read', status: 'passed' }],
          projectCount: Array.isArray(projects) ? projects.length : 0,
          nextStep: 'The token can read projects in its configured Vercel scope.',
        })
      } catch (error) {
        const message = String(error?.message || '').toLowerCase()
        const status = /401|unauthorized|invalid credentials|invalid token/.test(message)
          ? 'authentication_failed'
          : /403|accessdenied|permission|forbidden/.test(message)
            ? 'permission_denied'
            : /timeout|timed out|econn|enotfound|unreachable/.test(message)
              ? 'unreachable'
              : 'error'
        const code = status === 'authentication_failed' ? 'AUTHENTICATION_FAILED'
          : status === 'permission_denied' ? 'PERMISSION_DENIED'
            : status === 'unreachable' ? 'PROVIDER_UNREACHABLE' : 'CHECK_FAILED'
        return json({
          provider: args.provider, profile: profile.name, status, code,
          nextStep: status === 'permission_denied'
            ? 'Review the required read permissions for this check in the provider account.'
            : status === 'authentication_failed'
              ? 'Refresh or replace the credentials for this profile in KUA.'
              : status === 'unreachable'
                ? 'Check network access and provider availability, then retry.'
                : 'Review the profile configuration and retry the check.',
        })
      }
    },

    async aws_advisor(args) {
      const profile = await resolveProfile('aws', args.profile)
      const report = await request(`/api/cloud/aws/overview/advisor${args.refresh ? '?refresh=1' : ''}`, { headers: headersFor(profile) })
      return advisorOutput(report, args, { profile: profile.name })
    },

    async gcp_advisor(args) {
      const profile = await resolveProfile('gcp', args.profile)
      const overview = await request(`/api/cloud/gcp/overview${args.refresh ? '?force=1' : ''}`, { headers: headersFor(profile) })
      if (!overview?.advisor) throw new ToolError('The GCP overview has no Advisor report yet. Open the GCP overview in KUA once.')
      return advisorOutput({
        ...overview.advisor,
        ...(overview.fromCache !== undefined ? { fromCache: overview.fromCache } : {}),
        ...(overview.stale === true ? { stale: true } : {}),
        ...(overview.snapshotAt ? { snapshotAt: overview.snapshotAt } : {}),
      }, args, { profile: profile.name })
    },

    async vercel_advisor(args) {
      const profile = await resolveProfile('vercel', args.profile)
      const report = await request(`/api/cloud/vercel/advisor${args.refresh ? '?refresh=1' : ''}`, { headers: headersFor(profile) })
      return advisorOutput(report, args, { profile: profile.name })
    },

    async kubernetes_advisor(args) {
      const namespace = args.namespace || 'all'
      const [overview, contexts] = await Promise.all([
        request(`/api/overview?namespace=${encodeURIComponent(namespace)}`),
        request('/api/contexts').catch(() => null),
      ])
      if (!overview?.advisor) throw new ToolError('KUA returned no Kubernetes Advisor report. Check that a cluster context is selected in KUA.')
      return advisorOutput(overview.advisor, args, { context: contexts?.current })
    },

    async list_log_groups(args) {
      const profile = await resolveProfile('aws', args.profile)
      const cache = await request('/api/cloud/aws/cloudwatch/log-cache', { headers: headersFor(profile) })
      return json({
        profile: profile.name,
        region: cache?.region ?? null,
        groups: (cache?.groups || []).filter(Boolean).map(group => group.logGroup),
      })
    },

    async log_intelligence(args) {
      if (!args.group) throw new ToolError('"group" is required (see list_log_groups).')
      const profile = await resolveProfile('aws', args.profile)
      const data = await request(`/api/cloud/aws/cloudwatch/log-intelligence?group=${encodeURIComponent(args.group)}`, { headers: headersFor(profile) })
      if (args.format === 'json') return json(data)
      const t = translator(args.lang)
      return logsBrief(data, { t, group: args.group, context: { [t('agentBrief.field.profile')]: profile.name }, now: now() })
    },

    async search_logs(args) {
      if (!args.query) throw new ToolError('"query" is required.')
      const params = new URLSearchParams({ q: args.query, limit: String(args.limit || 10) })
      if (args.group) params.set('group', args.group)
      if (args.provider === 'kubernetes') {
        const data = await request(`/api/kube-logs/log-intelligence/search?${params}`)
        return json({ context: data?.context ?? null, query: args.query, results: data?.results || [] })
      }
      if (args.provider === 'docker') {
        const host = await dockerHost(args.host)
        const data = await request(`/api/cloud/docker/logs/log-intelligence/search?${params}`, { headers: headersFor(host) })
        return json({ host: host.name, query: args.query, results: data?.results || [] })
      }
      const profile = await resolveProfile('aws', args.profile)
      const data = await request(`/api/cloud/aws/cloudwatch/log-intelligence/search?${params}`, { headers: headersFor(profile) })
      return json({ profile: profile.name, region: data?.region ?? null, query: args.query, results: data?.results || [] })
    },

    async list_kube_log_workloads() {
      const cache = await request('/api/kube-logs/log-cache')
      return json({
        context: cache?.context ?? null,
        workloads: (cache?.groups || []).filter(Boolean).map(group => ({ group: group.logGroup, events: group.events ?? 0, bytes: group.bytes ?? 0, lastSyncAt: group.lastSyncAt ?? null })),
      })
    },

    async kube_log_intelligence(args) {
      if (!args.group) throw new ToolError('"group" is required (see list_kube_log_workloads).')
      const data = await request(`/api/kube-logs/log-intelligence?group=${encodeURIComponent(args.group)}`)
      if (args.format === 'json') return json(data)
      const t = translator(args.lang)
      return logsBrief(data, { t, group: args.group, context: { [t('agentBrief.field.provider')]: 'kubernetes' }, now: now() })
    },

    async list_docker_log_containers(args) {
      const host = await dockerHost(args.host)
      const cache = await request('/api/cloud/docker/logs/log-cache', { headers: headersFor(host) })
      return json({
        host: host.name,
        containers: (cache?.groups || []).filter(Boolean).map(group => ({ container: group.logGroup, events: group.events ?? 0, bytes: group.bytes ?? 0, lastSyncAt: group.lastSyncAt ?? null })),
      })
    },

    async docker_log_intelligence(args) {
      if (!args.container) throw new ToolError('"container" is required (see list_docker_log_containers).')
      const host = await dockerHost(args.host)
      const data = await request(`/api/cloud/docker/logs/log-intelligence?group=${encodeURIComponent(args.container)}`, { headers: headersFor(host) })
      if (args.format === 'json') return json(data)
      const t = translator(args.lang)
      return logsBrief(data, { t, group: args.container, context: { [t('agentBrief.field.provider')]: 'docker', Docker: host.name }, now: now() })
    },

    async list_kubernetes_contexts() {
      return json(await request('/api/architecture/kubernetes/contexts'))
    },

    async kubernetes_architecture(args) {
      const selectedTypes = Array.isArray(args.resource_types) && args.resource_types.length
        ? new Set(args.resource_types)
        : null
      const unsupportedTypes = [...(selectedTypes || [])].filter(type => !KUBERNETES_RESOURCE_TYPES.includes(type))
      if (unsupportedTypes.length) throw new ToolError(`Unsupported Kubernetes resource type(s): ${unsupportedTypes.join(', ')}. Supported: ${KUBERNETES_RESOURCE_TYPES.join(', ')}.`)
      const data = await request('/api/architecture/kubernetes/architecture/preview', {
        method: 'POST',
        body: { ...(args.context ? { context: args.context } : {}), ...(args.namespace ? { namespace: args.namespace } : {}) },
      })
      const matching = (data?.nodes || []).filter(node => !selectedTypes || selectedTypes.has(node.resourceType))
      const limit = Math.min(Math.max(Number(args.limit) || 200, 1), 500)
      const nodes = matching.slice(0, limit)
      const nodeIds = new Set(nodes.map(node => node.id))
      return json({
        generatedAt: data?.generatedAt || null,
        filters: { context: args.context || null, namespace: args.namespace || null, resourceTypes: selectedTypes ? [...selectedTypes] : 'all' },
        totals: { resources: matching.length, byType: countBy(matching, node => node.resourceType) },
        truncated: matching.length > nodes.length,
        nodes: nodes.map(node => ({
          id: node.id, type: node.resourceType, kind: node.kind, name: node.name,
          namespace: node.namespace || null, context: node.kubeContext,
          labels: node.labels || {}, health: node.health || null, details: node.details || {},
          ...(node.instanceId ? { instanceId: node.instanceId, instanceType: node.instanceType, region: node.region } : {}),
        })),
        relationships: (data?.relationships || [])
          .filter(edge => nodeIds.has(edge.sourceNodeId) && nodeIds.has(edge.targetNodeId))
          .map(edge => ({
            id: edge.id, source: edge.sourceNodeId, target: edge.targetNodeId,
            type: edge.relationType, confidence: edge.confidence,
            evidence: [...new Set((edge.evidence || []).map(item => item?.type).filter(Boolean))],
          })),
        health: (data?.health || []).map(item => ({
          context: item.context, status: item.status,
          warningEvents: (item.warningEvents || []).map(event => ({
            name: event.name, reason: event.reason, namespace: event.namespace, count: event.count,
            regardingKind: event.regardingKind, regardingName: event.regardingName,
          })),
        })),
        capabilities: data?.capabilities || [],
        failures: data?.failures || [],
      })
    },

    async cloud_resource_inventory(args) {
      if (!CLOUD_PROVIDERS.includes(args.provider)) throw new ToolError(`\"provider\" must be one of: ${CLOUD_PROVIDERS.join(', ')}.`)
      const pageSize = Math.min(Math.max(Number(args.limit) || 100, 1), 500)
      let snapshot
      let offset = 0
      let profile
      if (args.cursor) {
        snapshot = inventoryPageCache.get(args.cursor)
        inventoryPageCache.delete(args.cursor)
        if (!snapshot || snapshot.expiresAt <= now()) throw new ToolError('This inventory cursor expired or was already used. Run cloud_resource_inventory again to start a fresh search.')
        if (snapshot.provider !== args.provider) throw new ToolError('This inventory cursor belongs to a different provider profile.')
        profile = args.profile
          ? await resolveProfile(args.provider, args.profile)
          : { id: snapshot.profileId, name: snapshot.response.profile }
        if (snapshot.profileId !== profile.id) throw new ToolError('This inventory cursor belongs to a different provider profile.')
        offset = snapshot.offset
      } else {
        profile = await resolveProfile(args.provider, args.profile)
        for (const [cursor, cached] of inventoryPageCache) {
          if (cached.expiresAt <= now()) inventoryPageCache.delete(cursor)
        }
      }
      let body = {}
      if (!snapshot && args.provider === 'aws') {
        const identity = await request('/api/cloud/aws/account', { headers: headersFor(profile) })
        if (!/^\d{12}$/.test(String(identity?.account || ''))) {
          throw new ToolError(`KUA could not verify the AWS account for profile \"${profile.name}\". Check that the profile credentials are valid and can call STS GetCallerIdentity.`)
        }
        body = {
          accountId: identity.account,
          region: args.region || identity.region || profile.region || 'us-east-1',
          includeIamRoleReferences: false,
          maxResources: Math.min(Math.max(Math.trunc(Number(args.scan_limit) || 500), 1), 5000),
          ...(Array.isArray(args.stack_names) && args.stack_names.length ? { stackNames: args.stack_names } : {}),
        }
      }
      if (!snapshot) {
        const data = await request(`/api/architecture/clouds/${args.provider}/architecture/preview`, {
          method: 'POST',
          headers: { ...headersFor(profile), 'Content-Type': 'application/json' },
          body,
          ...(args.provider === 'aws' && body.maxResources > 500 ? { timeoutMs: 300000 } : {}),
        })
        const requestedTypes = Array.isArray(args.resource_types) && args.resource_types.length ? new Set(args.resource_types) : null
        const search = String(args.search || '').trim().toLowerCase()
        const matchesSearch = node => !search || [node.name, node.arn, node.nativeId, node.kind, node.resourceType, node.region, node.location, node.stackName, node.logicalId]
          .some(value => String(value || '').toLowerCase().includes(search))
        const all = (data?.nodes || []).filter(node => (!requestedTypes || requestedTypes.has(node.resourceType)) && matchesSearch(node))
        const allIds = new Set(all.map(node => node.id))
        const edges = (data?.relationships || data?.relationshipSuggestions || [])
          .filter(edge => allIds.has(edge.sourceNodeId) && allIds.has(edge.targetNodeId))
        const failures = (data?.relationshipAnalysis?.failures || data?.failures || []).map(failure => ({
          ...(failure?.source || failure?.service ? { source: failure.source || failure.service } : {}),
          ...(failure?.code || failure?.kind ? { code: failure.code || failure.kind } : {}),
          ...(failure?.stackName || failure?.projectId ? { resource: failure.stackName || failure.projectId } : {}),
        })).filter(failure => Object.keys(failure).length)
        const safeDetails = node => Object.fromEntries(['uri', 'runtime', 'state', 'status', 'trigger', 'updatedAt', 'minInstances', 'maxInstances', 'framework', 'paused', 'link', 'latestDeployment', 'dnsName']
          .filter(key => node[key] !== undefined)
          .map(key => [key, node[key]]))
        snapshot = {
          provider: args.provider,
          profileId: profile.id,
          expiresAt: now() + 5 * 60 * 1000,
          resources: all.map(node => ({
            id: node.id, name: node.name, type: node.resourceType, kind: node.kind || null,
            nativeId: node.nativeId || null, arn: node.arn || null, region: node.region || node.location || null,
            stack: node.stackName || null, logicalId: node.logicalId || null,
            ...(Object.keys(safeDetails(node)).length ? { details: safeDetails(node) } : {}),
          })),
          relationships: edges.map(edge => ({
            source: edge.sourceNodeId, target: edge.targetNodeId, type: edge.relationType,
            confidence: edge.confidence ?? null,
            evidence: [...new Set((edge.evidence || []).map(item => item?.type).filter(Boolean))],
          })),
          response: {
            // When this snapshot was read: pages served from it keep the same time.
            generatedAt: data?.generatedAt || new Date(now()).toISOString(),
            provider: args.provider,
            profile: profile.name,
            scope: {
              account: data?.scope?.accountId || data?.scope?.projectId || data?.scope?.teamId || null,
              region: data?.scope?.region || data?.scope?.location || null,
            },
            filters: { search: search || null, resourceTypes: requestedTypes ? [...requestedTypes] : 'all', region: args.provider === 'aws' ? body.region : null, stackNames: body.stackNames || null, scanLimit: args.provider === 'aws' ? body.maxResources : null },
            totals: { resources: all.length, byType: countBy(all, node => node.resourceType) },
            truncated: data?.estimate?.truncated === true,
            estimate: data?.estimate || null,
            failures,
          },
        }
      }
      const resources = snapshot.resources.slice(offset, offset + pageSize)
      const ids = new Set(resources.map(resource => resource.id))
      const nextOffset = offset + resources.length
      const nextCursor = nextOffset < snapshot.resources.length ? randomUUID() : null
      if (nextCursor) inventoryPageCache.set(nextCursor, { ...snapshot, offset: nextOffset })
      return json({
        ...snapshot.response,
        page: { offset, limit: pageSize, returned: resources.length, total: snapshot.resources.length },
        nextCursor,
        truncated: snapshot.response.truncated || nextOffset < snapshot.resources.length,
        resources,
        relationships: snapshot.relationships.filter(edge => ids.has(edge.source) || ids.has(edge.target)),
      })
    },

    async list_applications() {
      const list = await applications()
      return json(list.map(app => ({ id: app.id, name: app.name, provider: app.provider ?? null, environment: app.environment ?? null, region: app.region ?? null })))
    },

    async product_advisor(args) {
      if (!args.application) throw new ToolError('"application" is required (see list_applications).')
      const app = await kuaApplication(args.application)
      const profileId = app.local?.legacy?.profileId || app.local?.bindings?.find(binding => binding.status === 'verified' && binding.profileId)?.profileId
      if (!profileId) throw new ToolError(`KUA Application \"${app.name}\" has no verified local profile binding. Verify a scope in KUApps before requesting Product Advisor.`)
      const report = await request(`/api/architecture/applications/${encodeURIComponent(app.id)}/advisor`, { headers: { 'X-Profile-Id': profileId } })
      const providers = [...new Set((app.scopes || []).map(scope => scope.provider).filter(Boolean))]
      return advisorOutput(report, args, { application: app.name, provider: providers.join(', ') || app.local?.legacy?.provider }, 'product')
    },
  }

  // ── KUA Applications (#154): the KUApps contract, read-only ───────────────
  Object.assign(handlers, {
    async get_application(args) {
      const app = await kuaApplication(args.application)
      const [registry, views] = await Promise.all([request(appPath(app, '/registry')), request(appPath(app, '/views'))])
      const bindings = new Map((app.local?.bindings || []).map(binding => [binding.scopeKey, binding]))
      const resources = registry?.resources || []
      const relationships = registry?.relationships || []
      return json({
        contractVersion: app.contractVersion,
        id: app.id,
        name: app.name,
        environment: app.environment || null,
        team: app.team || null,
        revision: app.revision,
        updatedAt: app.updatedAt || null,
        // Only whether this computer can read each scope; the profile is local and stays out.
        scopes: (app.scopes || []).map(scope => ({
          provider: scope.provider, scopeId: scope.scopeId || null, location: scope.location || null, label: scope.label || null,
          access: bindings.get(scope.key)?.status || 'unbound',
        })),
        legacy: app.local?.legacy ? { provider: app.local.legacy.provider, region: app.local.legacy.region } : null,
        views: (views || []).map(view => view.missing ? { id: view.projectId, missing: true } : { id: view.projectId, name: view.name, revision: view.revision, updatedAt: view.updatedAt, nodes: view.nodes, edges: view.edges }),
        resources: { total: resources.length, bySignalState: countBy(resources, item => item.signals?.state) },
        relationships: { total: relationships.length, byStatus: countBy(relationships, item => item.status) },
        registryReconciledAt: registry?.syncStatus?.lastSuccessAt || null,
        warnings: app.warnings || [],
        notes: [
          'Signal states come from data KUA already collected; nothing here reads the cloud.',
          resources.length ? null : 'The application has no resources yet: add them in KUApps (Add resources).',
          (views || []).length ? null : 'The application has no architecture view.',
        ].filter(Boolean),
      })
    },

    async list_application_resources(args) {
      if (args.detail && !['full', 'summary'].includes(args.detail)) throw new ToolError('"detail" must be full or summary.')
      const app = await kuaApplication(args.application)
      const registry = await request(appPath(app, '/registry'))
      const limit = Math.min(Math.max(Number(args.limit) || 100, 1), 500)
      const all = (registry?.resources || [])
        .filter(item => !args.state || (item.signals?.state || 'unknown') === args.state)
        .filter(item => !args.provider || matches(item.provider, args.provider))
      const page = all.slice(0, limit)
      const ids = new Set(page.map(item => item.id))
      const relationships = [...new Map((registry?.relationships || [])
        .filter(item => ids.has(item.sourceResourceId) || ids.has(item.targetResourceId))
        .map(item => [JSON.stringify([item.sourceResourceId, item.targetResourceId, item.relationType, item.status]), item])).values()]
      return json({
        application: { id: app.id, name: app.name, revision: app.revision },
        registryReconciledAt: registry?.syncStatus?.lastSuccessAt || null,
        total: all.length,
        truncated: all.length > page.length,
        resources: page.map(item => args.detail === 'summary' ? {
          id: item.id, name: item.displayName, provider: item.provider, resourceType: item.resourceType,
          signals: { state: item.signals?.state || 'unknown' },
          health: { status: item.health?.status || 'unknown' },
        } : ({
          id: item.id,
          name: item.displayName,
          provider: item.provider,
          resourceType: item.resourceType,
          scope: { scopeId: item.scopeId || null, location: item.location || null, ...(item.provider === 'kubernetes' ? { kubeContext: item.kubeContext || null, namespace: item.namespace || null } : {}) },
          nativeIdentifier: item.nativeIdentifier,
          sources: item.sources || [],
          signals: item.signals
            ? { state: item.signals.state, lastDataAt: item.signals.lastDataAt || null, ...(item.signals.reason ? { reason: item.signals.reason } : {}) }
            : { state: 'unknown', note: 'This KUA did not report a signal state.' },
          health: item.health || { status: 'unknown', reason: 'unavailable' },
          updatedAt: item.updatedAt || null,
          relationships: relationships
            .filter(relationship => relationship.sourceResourceId === item.id || relationship.targetResourceId === item.id)
            .map(relationship => relationship.sourceResourceId === item.id
              ? { direction: 'out', relationType: relationship.relationType, status: relationship.status, other: relationship.targetName || relationship.targetResourceId }
              : { direction: 'in', relationType: relationship.relationType, status: relationship.status, other: relationship.sourceName || relationship.sourceResourceId }),
        })),
      })
    },

    async get_architecture_graph(args) {
      const app = await kuaApplication(args.application)
      const views = (await request(appPath(app, '/views'))) || []
      const available = views.filter(view => !view.missing)
      if (!available.length) throw new ToolError(`"${app.name}" has no architecture view. Add resources in KUApps (Add resources) to create one.`)
      let view = available[0]
      if (args.view) {
        view = available.find(item => matches(item.projectId, args.view)) || available.find(item => matches(item.name, args.view))
        if (!view) throw new ToolError(`"${app.name}" has no view "${args.view}". Its views: ${available.map(item => `${item.name} (${item.projectId})`).join(', ')}.`)
      }
      const [graph, registry] = await Promise.all([
        request(appPath(app, `/views/${encodeURIComponent(view.projectId)}/graph`)),
        request(appPath(app, '/registry')).catch(() => null),
      ])
      // A node may not carry its account (#441): the registry resource or the ARN does.
      const registryAccounts = new Map((registry?.resources || []).map(resource => [resource.id, resource.scopeId || resource.scope?.scopeId || null]))
      const accountOf = node => {
        if (node.accountId) return node.accountId
        if (node.provider === 'kubernetes') return null
        const fromRegistry = registryAccounts.get(node.registryResourceId)
        if (fromRegistry) return fromRegistry
        const arn = [node.arn, node.nativeIdentifier, node.details?.arn].find(value => /^arn:aws[\w-]*:/.test(String(value || '')))
        return arn ? String(arn).split(':')[4] || null : null
      }
      const limit = Math.min(Math.max(Number(args.limit) || 300, 1), 1000)
      const allNodes = graph?.document?.nodes || []
      const nodes = allNodes.slice(0, limit)
      const ids = new Set(nodes.map(node => node.id))
      const allEdges = graph?.document?.edges || []
      const edges = allEdges.filter(edge => ids.has(edge.sourceNodeId) && ids.has(edge.targetNodeId))
      const evidenceKinds = evidence => [...new Set((Array.isArray(evidence) ? evidence : []).map(item => item?.type || item?.kind).filter(Boolean))]
      return json({
        application: { id: app.id, name: app.name, revision: app.revision },
        view: { id: graph.projectId, name: graph.name, revision: graph.revision, updatedAt: graph.updatedAt },
        note: 'The stored view at this revision, not a live read of the cloud. Evidence is history: verify the current state before acting on it.',
        totals: { nodes: allNodes.length, edges: allEdges.length },
        truncated: allNodes.length > nodes.length,
        nodes: nodes.map(node => ({
          id: node.id, name: node.name, provider: node.provider || null, resourceType: node.resourceType || node.kind || null,
          registryResourceId: node.registryResourceId || null,
          scope: { accountId: accountOf(node), region: node.region || node.location || null, kubeContext: node.kubeContext || null, namespace: node.namespace || null },
          ...(node.hidden ? { hidden: true } : {}),
          ...(node.manual ? { manual: true } : {}),
        })),
        edges: edges.map(edge => ({
          id: edge.id, source: edge.sourceNodeId, target: edge.targetNodeId,
          relationType: edge.relationType || 'depends_on', status: edge.status || 'suggested',
          confidence: edge.confidence ?? null, decision: edge.decision || null,
          evidence: evidenceKinds(edge.evidence),
          registryRelationshipId: edge.registryRelationshipId || null,
        })),
      })
    },
  })

  // ── Resource catalog and recommendations (#285) ───────────────────────────
  Object.assign(handlers, {
    async search_resources(args) {
      if (!CATALOG_PROVIDERS.includes(args.provider)) throw new ToolError(`"provider" must be one of: ${CATALOG_PROVIDERS.join(', ')}.`)
      const query = new URLSearchParams()
      for (const field of ['search', 'limit', 'cursor']) if (args[field] !== undefined && args[field] !== '') query.set(field, String(args[field]))
      if (Array.isArray(args.types) && args.types.length) query.set('types', args.types.join(','))
      if (args.provider === 'kubernetes') {
        const data = await request('/api/architecture/kubernetes/contexts')
        const contexts = data?.contexts || []
        const selected = args.context
          ? contexts.find(context => matches(context.id, args.context) || matches(context.name, args.context))
          : contexts.length === 1 ? contexts[0] : null
        if (!selected) throw new ToolError(args.context ? `Kubernetes context not found: ${args.context}. See list_kubernetes_contexts.` : 'Pass context: there are several Kubernetes contexts (see list_kubernetes_contexts).')
        query.set('context', selected.id)
        if (args.namespace) query.set('namespace', args.namespace)
        return json(await request(`/api/kua-apps/catalog/kubernetes?${query}`, { timeoutMs: 120000 }))
      }
      const profile = await resolveProfile(args.provider, args.profile)
      query.set('profile', profile.id)
      if (args.provider === 'aws') {
        if (args.region) query.set('region', args.region)
        else if (profile.region) query.set('region', profile.region)
        if (args.arn) query.set('arn', args.arn)
      } else if (args.name) {
        query.set('name', args.name)
      }
      return json({ profile: profile.name, ...await request(`/api/kua-apps/catalog/${args.provider}?${query}`, { timeoutMs: 180000 }) })
    },
    async recommend_application_resources(args) {
      const app = await kuaApplication(args.application)
      const data = await request(appPath(app, '/recommendations'), { timeoutMs: 180000 })
      const min = Number(args.minConfidence) || 0
      const suggestions = (data?.suggestions || []).filter(item => item.confidence >= min)
      return json({
        application: { id: app.id, name: app.name },
        suggestions,
        failures: data?.failures || [],
        next: suggestions.length
          ? 'Show the suggestions with their evidence. To add some, preview resources.attach with their `resource`; to stop seeing one, preview recommendations.dismiss with its identityKey.'
          : 'Nothing to suggest from the current members.',
      })
    },
  })

  // ── KUApps changes (#155): preview, then apply what the user approved ─────
  Object.assign(handlers, {
    async preview_application_change(args) {
      if (!CHANGE_OPERATIONS.includes(args.operation)) throw new ToolError(`"operation" must be one of: ${CHANGE_OPERATIONS.join(', ')}.`)
      const app = args.operation === 'application.create' ? null : await kuaApplication(args.application)
      const plan = await request('/api/kua-apps/changes/preview', {
        method: 'POST', headers: ACTOR,
        body: { applicationId: app?.id, operation: args.operation, input: args.input || {} },
      })
      return json({
        ...plan,
        next: plan.agentWrites
          ? 'Show this preview to the user. Only if they approve, call apply_application_change with this planId and confirm true.'
          : 'Show this preview to the user. Applying is off in KUA: the user can allow it in KUA (Connect an AI agent → Allow agents to change KUApps).',
      })
    },

    async apply_application_change(args) {
      if (!args.planId) throw new ToolError('"planId" is required (from preview_application_change).')
      if (args.confirm !== true) throw new ToolError('Pass confirm true only after the user approved the preview.')
      return json(await request(`/api/kua-apps/changes/${encodeURIComponent(args.planId)}/apply`, { method: 'POST', headers: ACTOR, body: { confirm: true } }))
    },

    async list_database_connections() {
      return json({ connections: await mysqlConnections() })
    },

    async describe_database(args) {
      const connection = await mysqlConnection(args.connection)
      const headers = headersFor(connection)
      if (!args.schema) {
        if (args.table) throw new ToolError('"table" needs "schema".')
        return json(await request(mysqlPath('/overview', args.refresh), { headers }))
      }
      const body = await request(mysqlPath(`/schemas/${encodeURIComponent(args.schema)}`, args.refresh), { headers })
      if (!args.table) return json(body)
      const only = section => (section?.available ? { ...section, items: section.items.filter(item => matches(item.table, args.table)) } : section)
      const columns = only(body.columns)
      if (body.columns?.available && !columns.items.length) throw new ToolError(`Schema "${args.schema}" has no table "${args.table}" that this MySQL user can see.`)
      return json({ ...body, table: args.table, columns, indexes: only(body.indexes), foreignKeys: only(body.foreignKeys) })
    },

    async list_redis_keys(args) {
      const connection = await mysqlConnection(args.connection)
      const query = new URLSearchParams(Object.entries({ db: args.db, match: args.match, cursor: args.cursor, count: args.count }).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => [key, String(value)])).toString()
      return json(await request(`/api/cloud/mysql/keys${query ? `?${query}` : ''}`, { headers: headersFor(connection) }))
    },

    async find_documents(args) {
      const connection = await mysqlConnection(args.connection)
      const body = Object.fromEntries(['database', 'collection', 'filter', 'projection', 'sort', 'skip', 'pipeline', 'limit'].filter(key => args[key] !== undefined).map(key => [key, args[key]]))
      return json(await request('/api/cloud/mysql/documents', { method: 'POST', headers: { ...headersFor(connection), 'Content-Type': 'application/json' }, body }))
    },

    async read_firestore_documents(args) {
      const connection = await mysqlConnection(args.connection)
      const body = Object.fromEntries(['operation', 'path', 'collection', 'group', 'where', 'orderBy', 'select', 'limit', 'cursor'].filter(key => args[key] !== undefined).map(key => [key, args[key]]))
      return json(await request('/api/cloud/mysql/documents', { method: 'POST', headers: { ...headersFor(connection), 'Content-Type': 'application/json' }, body }))
    },

    async read_dynamodb_items(args) {
      const connection = await mysqlConnection(args.connection)
      const body = Object.fromEntries(['table', 'operation', 'key', 'index', 'keyCondition', 'filter', 'projection', 'names', 'values', 'limit', 'cursor', 'consistent', 'descending'].filter(key => args[key] !== undefined).map(key => [key, args[key]]))
      return json(await request('/api/cloud/mysql/items', { method: 'POST', headers: { ...headersFor(connection), 'Content-Type': 'application/json' }, body }))
    },

    async read_redis_value(args) {
      const connection = await mysqlConnection(args.connection)
      return json(await request('/api/cloud/mysql/keys/value', { method: 'POST', headers: { ...headersFor(connection), 'Content-Type': 'application/json' }, body: { key: args.key, ...(args.db !== undefined ? { db: args.db } : {}) } }))
    },

    async database_health(args) {
      const connection = await mysqlConnection(args.connection)
      return json(await request(mysqlPath('/health', args.refresh), { headers: headersFor(connection) }))
    },

    async database_advisor(args) {
      const connection = await mysqlConnection(args.connection)
      const query = new URLSearchParams({ ...(args.hours ? { hours: String(args.hours) } : {}), ...(args.refresh ? { refresh: '1' } : {}) }).toString()
      return json(await request(`/api/cloud/mysql/advisor${query ? `?${query}` : ''}`, { headers: headersFor(connection) }))
    },

    async database_workload(args) {
      const connection = await mysqlConnection(args.connection)
      const body = await request(`/api/cloud/mysql/workload${args.hours ? `?hours=${encodeURIComponent(args.hours)}` : ''}`, { headers: headersFor(connection) })
      return json(body.recording ? body : { ...body, next: 'The user has not turned workload recording on for this connection. Tell them: KUA → Databases → Advisor → Record workload.' })
    },

    async explain_query(args) {
      const connection = await mysqlConnection(args.connection)
      return json(await request('/api/cloud/mysql/explain', { method: 'POST', headers: headersFor(connection), body: { sql: args.sql } }))
    },

    async run_read_query(args) {
      const connection = await mysqlConnection(args.connection)
      const body = await request('/api/cloud/mysql/query', { method: 'POST', headers: headersFor(connection), body: { sql: args.sql, ...(args.limit !== undefined ? { limit: args.limit } : {}) } })
      return json({ ...body, notice: ROWS_NOTICE })
    },

    async preview_database_change(args) {
      const connection = await mysqlConnection(args.connection)
      const plan = await request('/api/cloud/mysql/changes', { method: 'POST', headers: headersFor(connection), body: { sql: args.sql, reason: args.reason } })
      return json({ ...plan, next: 'Waiting for a person to approve or reject it in the KUA desktop app (Databases → Requests). Tell the user; read the outcome with get_database_change. Do not propose it again to get around a rejection.' })
    },

    async get_database_change(args) {
      if (!args.planId) throw new ToolError('"planId" is required (from preview_database_change).')
      return json(await request(`/api/cloud/mysql/changes/${encodeURIComponent(args.planId)}`))
    },

    async list_docker_hosts() {
      const body = await request('/api/cloud/docker/hosts')
      return json({ hosts: body?.hosts || [] })
    },

    async docker_inventory(args) {
      const host = await dockerHost(args.host)
      const inventory = await request(`/api/cloud/docker/inventory${args.refresh ? '?refresh=1' : ''}`, { headers: headersFor(host) })
      const section = args.section || 'overview'
      if (!DOCKER_SECTIONS.includes(section)) throw new ToolError(`"section" must be one of: ${DOCKER_SECTIONS.join(', ')}.`)
      const base = { host: host.name, server: inventory.server, readAt: inventory.readAt }
      if (section === 'overview') return json({ ...base, totals: inventory.totals, compose: inventory.compose, unavailable: ['containers', 'images', 'volumes', 'networks'].filter(name => inventory[name] && !inventory[name].available).map(name => ({ section: name, reason: inventory[name].reason })) })
      if (section === 'compose') return json({ ...base, compose: dockerFilter(inventory.compose || [], args.filter, item => [item.name, ...item.services]) })
      const list = inventory[section]
      if (!list?.available) return json({ ...base, [section]: list })
      const fields = { containers: item => [item.name, item.image, item.compose?.project, item.state], images: item => [...item.tags, item.shortId], volumes: item => [item.name, item.compose], networks: item => [item.name, item.driver] }[section]
      return json({ ...base, [section]: dockerFilter(list.items, args.filter, fields) })
    },

    async docker_container(args) {
      if (!args.container) throw new ToolError('"container" is required (see docker_inventory section containers).')
      const host = await dockerHost(args.host)
      const id = encodeURIComponent(args.container)
      const detail = await request(`/api/cloud/docker/containers/${id}`, { headers: headersFor(host) })
      if (!args.logs) return json({ host: host.name, container: detail })
      if (!['logs', 'actions'].includes(host.aiAccess)) return json({ host: host.name, container: detail, logs: null, next: 'The user allows agents to read this host\'s inventory but not its logs. They can allow it in KUA → Docker → edit the host.' })
      const [logs, stats] = await Promise.all([
        request(`/api/cloud/docker/containers/${id}/logs?tail=${Math.min(Math.max(Number.parseInt(args.tail, 10) || 200, 1), 2000)}`, { headers: headersFor(host) }),
        detail.state?.running ? request(`/api/cloud/docker/containers/${id}/stats`, { headers: headersFor(host) }).catch(() => null) : null,
      ])
      return json({ host: host.name, container: detail, stats, logs: logs.lines, notice: LOGS_NOTICE })
    },

    async docker_advisor(args) {
      const host = await dockerHost(args.host)
      const report = await request(`/api/cloud/docker/advisor${args.refresh ? '?refresh=1' : ''}`, { headers: headersFor(host) })
      return advisorOutput(report, args, { profile: host.name })
    },

    async request_docker_action(args) {
      if (!DOCKER_ACTIONS.includes(args.action)) throw new ToolError(`"action" must be one of: ${DOCKER_ACTIONS.join(', ')}.`)
      if (args.action !== 'cleanup' && !args.container) throw new ToolError('"container" is required for start, stop, restart and remove (see docker_inventory section containers).')
      if (!String(args.reason || '').trim()) throw new ToolError('"reason" is required: the user reads it before approving.')
      const host = await dockerHost(args.host)
      if (host.aiAccess !== 'actions') throw new ToolError(`The user has not allowed AI agents to request actions on ${host.name} (they allow: ${host.aiAccess}). They can change it in KUA → Docker → edit the host; raising it needs the KUA desktop app.`)
      const plan = await request('/api/cloud/docker/actions', { method: 'POST', headers: headersFor(host), body: { action: args.action, container: args.container, kinds: args.cleanup, reason: args.reason } })
      return json({ ...plan, next: 'Waiting for the user to approve or reject it in the KUA desktop app (Docker → Requests). Tell them; read the outcome with get_docker_action. Do not request it again to get around a rejection.' })
    },

    async get_docker_action(args) {
      const host = await dockerHost(args.host)
      if (args.requestId) return json(await request(`/api/cloud/docker/actions/${encodeURIComponent(args.requestId)}`, { headers: headersFor(host) }))
      const body = await request(`/api/cloud/docker/actions${args.status ? `?status=${encodeURIComponent(args.status)}` : ''}`, { headers: headersFor(host) })
      return json({ host: host.name, actions: (body?.actions || []).slice(0, 20) })
    },

    async get_application_change(args) {
      if (!args.planId) throw new ToolError('"planId" is required.')
      return json(await request(`/api/kua-apps/changes/${encodeURIComponent(args.planId)}`))
    },
  })

  /** Providers turned off in KUA (a plugin that is off); none when KUA cannot say. */
  async function offProviders() {
    try {
      const body = await request('/api/plugins/providers', { timeoutMs: 3000 })
      return new Set((body?.providers || []).filter(item => item.active === false).map(item => item.id))
    } catch { return new Set() }
  }

  async function callTool(name, args = {}) {
    const handler = handlers[name]
    if (!handler) return { content: [{ type: 'text', text: `Unknown tool: ${name}` }], isError: true }
    // A tool, or a provider argument, of a plugin that is off: say where to turn it on.
    const provider = TOOL_PROVIDER[name] || (typeof args?.provider === 'string' ? args.provider : null)
    if (provider && !BASE_PROVIDERS.has(provider) && (await offProviders()).has(provider)) return { content: [{ type: 'text', text: pluginOffMessage(provider) }], isError: true }
    try {
      return { content: [{ type: 'text', text: await handler(args || {}) }] }
    } catch (err) {
      return { content: [{ type: 'text', text: err.message || String(err) }], isError: true }
    }
  }

  const ok = (id, result) => ({ jsonrpc: '2.0', id, result })
  const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } })

  /** One JSON-RPC message in, its response out (null for notifications). */
  async function handle(message) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      return message && 'id' in message ? fail(message.id ?? null, -32600, 'Invalid request') : null
    }
    const { id, method, params = {} } = message
    const isNotification = !('id' in message)
    switch (method) {
      case 'initialize': {
        const requested = params.protocolVersion
        const kua = locate ? await locate().catch(() => null) : null
        return ok(id, {
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'kua', title: 'KUA (Know Unified Administration)', version },
          instructions: [INSTRUCTIONS, connectionNote(kua, version)].filter(Boolean).join(' '),
          ...(kua ? { _meta: { kua } } : {}),
        })
      }
      case 'ping':
        return ok(id, {})
      case 'tools/list':
        return ok(id, { tools: toolsFor(await offProviders()) })
      case 'tools/call':
        if (typeof params.name !== 'string') return fail(id, -32602, 'Missing tool name')
        return ok(id, await callTool(params.name, params.arguments))
      default:
        return isNotification ? null : fail(id, -32601, `Method not found: ${method}`)
    }
  }

  return { handle, callTool }
}

/**
 * request() against a running KUA. Errors are written for the agent: KUA not
 * running, or the message KUA returned.
 */
export function httpRequest(baseUrl, { fetchImpl = globalThis.fetch, timeoutMs = 60000 } = {}) {
  return async (path, { headers = {}, method = 'GET', body: payload, timeoutMs: requestTimeoutMs = timeoutMs } = {}) => {
    let response
    try {
      response = await fetchImpl(new URL(path, baseUrl), {
        // Every request says it comes from an agent: KUA checks the plan includes agents.
        // A body is always JSON: without the header Express ignores it (and its filters).
        method, headers: { Accept: 'application/json', 'X-KUA-Actor': 'mcp', ...(payload === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        signal: AbortSignal.timeout(requestTimeoutMs),
      })
    } catch (err) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw new ToolError(`KUA request ${method} ${path} timed out after ${Math.ceil(requestTimeoutMs / 1000)} seconds. Reduce scan_limit or retry when the provider APIs are responsive.`)
      }
      // `unreachable`: mcp/server.mjs looks for the running KUA again (it may have restarted on another port).
      throw Object.assign(new ToolError(`KUA is not reachable at ${baseUrl} (${err.cause?.code || err.name || err.message}). Open KuaDashboard, or set KUA_URL to the address where it runs.`), { unreachable: true })
    }
    const text = await response.text()
    let body = null
    try { body = text ? JSON.parse(text) : null } catch { /* not JSON */ }
    if (!response.ok) {
      // The plan does not include agents (or this feature): say so plainly, the user decides.
      if (body?.code === 'PLAN_REQUIRED') {
        throw new ToolError(`${body.error || 'This is part of a paid KUA plan'}. Tell the user: it needs the ${body.required === 'team' ? 'Team' : 'Pro'} plan, available in KUA → Help & Options → Account. Do not retry.`)
      }
      // A provider whose plugin is off (#300): only the user turns it on.
      if (body?.code === 'PLUGIN_DISABLED') {
        throw new ToolError(`${body.error || 'This KUA plugin is turned off'} (PLUGIN_DISABLED). Tell the user: turn it on in KUA → Plugins/Connections. Do not retry until they do.`)
      }
      // The user turned agents off on this computer: only they turn it back on.
      if (body?.code === 'AGENTS_DISABLED') {
        throw new ToolError(`${body.error || 'AI agent access is turned off in KUA'}. Tell the user: turn on "AI agent access (MCP)" from the KUA tray icon, or with "Connect AI agents (MCP)" in an Advisor panel. Do not retry until they do.`)
      }
      // The code and current revision tell the agent what to do next (preview again, ask the user…).
      const detail = [body?.code, body?.revision !== undefined ? `current revision ${body.revision}` : null].filter(Boolean).join(', ')
      throw new ToolError(`KUA answered ${response.status}${detail ? ` (${detail})` : ''}: ${body?.error || text.slice(0, 300) || response.statusText}`)
    }
    return body
  }
}
