'use strict';

const otelRuntime = require('./lib/apm/otelBootstrap').startOtel();
const { redactText } = require('./lib/logRedaction');
const express    = require('express');
const { rateLimit } = require('express-rate-limit');
const http       = require('http');
const https      = require('https');
const net        = require('net');
const fs         = require('fs');
const os         = require('os');
const path       = require('path');
const stream     = require('stream');
const WebSocket  = require('ws');
const k8s        = require('@kubernetes/client-node');
const { requestKubeApi } = require('./lib/kubeApiRequest');
const { createKubeLogStream } = require('./lib/kubeLogStream');
// Exec credential plugins (aws eks get-token…) run asynchronously instead of
// client-node's spawnSync, which froze the whole server (lib/kubeExecCredentials.js).
const kubeExecCredentials = require('./lib/kubeExecCredentials').getExecCredentials();
const yaml       = require('./lib/yaml');
const { readEntrypoints } = require('./lib/kubeEntrypoints');
const { listServicesWithBackends } = require('./lib/kubeServices');
const { readPodRelations, readServiceBackends } = require('./lib/kubeRelations');
const { requireExpectedContext } = require('./lib/kubeContextGuard');
const { KubeResponseCache, kubeMutationScope } = require('./lib/kubeResponseCache');
const { activeProviders, providerAlternation, providerIds } = require('./lib/providers');
const { buildOverview, lastRestartAt, parseCpu, parseMemory, podProblem } = require('./lib/kubeOverview');
const { formatBytes, formatCpu, metricPayload, metricsApiUsage, nodeReference, podsMetricPayload, prometheusUsage, prometheusValue } = require('./lib/kubeMetrics');
const { collectKubernetesSecuritySources } = require('./lib/advisor/kubernetesSources');
const { adviseKubernetes } = require('./lib/advisor/kubernetes');
const {
  isValidNamespace, rangeWindow, timeseriesQueries, nodeUsageQueries, nodeQueries, promRegexOf, promString,
  parseMatrix, nodeMetricsFromPrometheus, summarizeSeries,
} = require('./lib/kubePrometheus');
const { closeApmDatabase, getApmDatabase } = require('./lib/apm/database');
const { closeArchitectureDatabase, getArchitectureDatabase } = require('./lib/architecture/database');
const { ApplicationRegistryService } = require('./lib/kua/applicationRegistryService');
const { ApplicationScopeService } = require('./lib/kua/applicationScopes');
const { captureKubernetesMetrics } = require('./lib/apm/opportunisticCapture');
const { serializeRdpBitmap } = require('./lib/rdpBitmap');
const {
  buildKubeConfig,
  kubeConfigPaths,
  readRegisteredKubeconfigPaths,
} = require('./lib/kubeConfigManager');

function loadEnvFileIfExists(filePath) {
  if (!fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = trimmed.indexOf('=');
    if (idx <= 0) continue;
    const key = trimmed.slice(0, idx).trim();
    let value = trimmed.slice(idx + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && !Object.prototype.hasOwnProperty.call(process.env, key)) {
      process.env[key] = value;
    }
  }
}

// Load runtime env files for local/dev and packaged app builds.
loadEnvFileIfExists(path.join(__dirname, '.env'));
loadEnvFileIfExists(path.join(__dirname, 'config', 'runtime.env'));

const app    = express();
// Preserve Express 4 query semantics while using Express 5's router.
app.set('query parser', 'extended');
const localHostGuard = require('./lib/localHostGuard').createLocalHostGuard();
// Before body parsing and all API routes: the unauthenticated local API must
// not be reachable through an arbitrary DNS name pointing to loopback (#133).
app.use('/api', localHostGuard.middleware);
app.use('/api', require('./lib/localRequestGuard').createLocalRequestGuard({ hostGuard: localHostGuard }).middleware);
const server = http.createServer(app);
const apmDatabase = getApmDatabase();
const architectureDatabase = getArchitectureDatabase();
const otlpGatewayStore = require('./lib/apm/otlpGateway').createOtlpGatewayStoreFromEnv();
const otlpCleanupInterval = setInterval(() => {
  try { otlpGatewayStore.cleanup(); } catch (error) { console.error('[otlp] Retention cleanup failed:', error.message); }
}, 24 * 60 * 60 * 1000);
otlpCleanupInterval.unref();
// First-party plugins (#193): what this computer has turned on. GitHub CI/CD and Vercel (#194).
const githubCicd = require('./lib/kua/githubCicd').createGithubCicd({ dataDir: require('./lib/account/account').resolveDataDir(), apmDatabase });
const pluginRegistry = require('./lib/plugins/pluginRegistry').createPluginRegistry({
  dataDir: require('./lib/account/account').resolveDataDir(),
  plugins: [
    require('./lib/plugins/builtinPlugins').githubCicdPlugin(githubCicd),
    require('./lib/plugins/builtinPlugins').vercelPlugin({ listProfiles: () => require('./lib/credentialStore').getStore().listProfiles() }),
    require('./lib/plugins/builtinPlugins').proxmoxPlugin({ listProfiles: () => require('./lib/credentialStore').getStore().listProfiles() }),
    require('./lib/plugins/builtinPlugins').mysqlPlugin({ listProfiles: () => require('./lib/credentialStore').getStore().listProfiles() }),
    require('./lib/plugins/builtinPlugins').dockerPlugin({ listProfiles: () => require('./lib/credentialStore').getStore().listProfiles() }),
  ],
});
// Whether a provider is on: always for the base clouds, else its plugin (lib/providers.js).
const providerActive = id => activeProviders(pluginRegistry).find(provider => provider.id === id)?.active !== false;
// The routes of a provider that is off answer PLUGIN_DISABLED, read on every request.
const providerGuard = id => (req, res, next) => {
  const provider = activeProviders(pluginRegistry).find(item => item.id === id);
  return provider?.plugin ? pluginRegistry.guard(provider.plugin)(req, res, next) : next();
};
const apmCleanupInterval = setInterval(() => {
  try {
    const removed = apmDatabase.cleanup();
    if (removed.metrics || removed.cursors || removed.runs || removed.usage) {
      console.log('[apm] Retention cleanup:', removed);
    }
  } catch (err) {
    console.error('[apm] Retention cleanup failed:', err.message);
  }
}, 24 * 60 * 60 * 1000);
apmCleanupInterval.unref();
// KUA Application contract (#149): scopes and local bindings for legacy applications, and the
// local registry moved to resource identity v2. Idempotent; runs after startup, off the request path.
setImmediate(() => {
  try {
    const registry = new ApplicationRegistryService({ database: apmDatabase, architectureDatabase });
    const result = new ApplicationScopeService({ database: apmDatabase, architectureDatabase, registry,
      log: (...args) => console.error('[kuapps]', ...args) }).migrate();
    if (result.scopesAdded || result.registry.migrated) console.log('[kuapps] Contract migration:', result);
    // Only runs from before this process started: a collection of this start keeps running.
    const interrupted = apmDatabase.closeInterruptedCollectionRuns({ startedBefore: new Date(Date.now() - process.uptime() * 1000).toISOString() });
    if (interrupted) console.log(`[apm] Closed ${interrupted} collection run(s) interrupted by a restart`);
    // AWS resources an older KUA observed as Kubernetes workloads (CloudFormation secrets).
    for (const applicationId of apmDatabase.removeMisclassifiedKubernetesResources()) {
      const application = apmDatabase.getApplication(applicationId);
      if (application) registry.reconcile(application);
      console.log('[kuapps] Removed AWS resources observed as Kubernetes workloads from', application?.name || applicationId);
    }
    // Every application is joined again with this version's rules (identity, one node per resource),
    // so an update applies without waiting for the next change (#239). Local only, no cloud call.
    let reconciled = 0;
    for (const application of apmDatabase.listApplications()) {
      try { registry.reconcile(application); reconciled += 1; } catch (error) {
        console.error('[kuapps] Reconcile at startup failed for', application.name, error.message);
      }
    }
    if (reconciled) console.log(`[kuapps] Reconciled ${reconciled} application(s) at startup`);
  } catch (err) {
    console.error('[kuapps] Contract migration failed:', err.message);
  }
});
// One response cache per provider served under /api/cloud/<id>/ (lib/providers.js).
const cloudResponseCaches = Object.fromEntries(providerIds('cloudApi')
  .map(provider => [provider, new KubeResponseCache({ freshMs: 30000, staleMs: 300000 })]));
const CLOUD_PROVIDER_PATTERN = providerAlternation('cloudApi');
const CLOUD_LIST_PATH = new RegExp(`^/api/cloud/(${CLOUD_PROVIDER_PATTERN})(/.*)$`);
const CLOUD_PROVIDER_PATH = new RegExp(`^/api/cloud/(${CLOUD_PROVIDER_PATTERN})(?:/|$)`);

// ─── Cloud integration routes ─────────────────────────────────────────────────
const envManagerRoutes  = require('./routes/envManager');
const gcpRoutes         = require('./routes/gcp');
const awsRoutes         = require('./routes/aws');
const { createApmRouter } = require('./routes/apm');
const { createArchitectureRouter } = require('./routes/architecture');
const { createKuaAppsRouter } = require('./routes/kuaApps');
const { createAwsDeploymentReader } = require('./lib/apm/awsDeploymentReader');
const { createAwsRegionalInventoryReader } = require('./lib/architecture/awsRegionalInventoryReader');
const { createAwsTemplateRelationshipReader } = require('./lib/architecture/awsTemplateRelationshipReader');
const vercelRoutes      = require('./routes/vercel');
const helmRoutes        = require('./routes/helm');
const systemToolsRoutes = require('./routes/systemTools');
const { createBackgroundTaskRegistry, createPeriodicTaskControls } = require('./lib/backgroundTaskRegistry');
const { createBackgroundTasksRouter } = require('./routes/backgroundTasks');
// Finished runs kept 7 days on this computer, for the task manager's history (#351).
const taskHistory = require('./lib/taskHistory').getTaskHistory();
const backgroundTaskRegistry = createBackgroundTaskRegistry({ history: taskHistory });
require('./lib/logScanRunner').attachTaskRegistry(backgroundTaskRegistry);
const localShellRoutes  = require('./routes/localShell');
const auditLogRoutes    = require('./routes/auditLog');
const auditLog          = require('./lib/auditLog');
const browserSampleRatio = Number(process.env.KUA_OTEL_BROWSER_SAMPLE_RATIO || 0.1);
if (!Number.isFinite(browserSampleRatio) || browserSampleRatio < 0 || browserSampleRatio > 1) {
  throw new Error('KUA_OTEL_BROWSER_SAMPLE_RATIO must be between 0 and 1');
}
const browserServiceName = String(process.env.KUA_OTEL_BROWSER_SERVICE_NAME || 'kuadashboard-frontend').slice(0, 120);
const otlpGatewayRouter = require('./lib/apm/otlpGateway').createOtlpGatewayRouter({
  store: otlpGatewayStore,
  auditLog,
  architectureDatabase,
  browserEnabled: process.env.KUA_OTEL_BROWSER_ENABLED === '1',
  browserSampleRatio,
  browserServiceName,
});
app.use('/api/observability/otlp', otlpGatewayRouter);
// Remote agents may reach only their authenticated ingestion and heartbeat routes.
// KUA's general API remains on its separately configured local HTTP listener.
const otlpTlsCertFile = process.env.KUA_OTLP_TLS_CERT_FILE;
const otlpTlsKeyFile = process.env.KUA_OTLP_TLS_KEY_FILE;
if (Boolean(otlpTlsCertFile) !== Boolean(otlpTlsKeyFile)) {
  throw new Error('KUA_OTLP_TLS_CERT_FILE and KUA_OTLP_TLS_KEY_FILE must be configured together');
}
let otlpTlsServer = null;
if (otlpTlsCertFile && otlpTlsKeyFile) {
  const otlpTlsApp = express();
  otlpTlsApp.use('/api/observability/otlp', (req, res, next) => {
    if (!require('./lib/apm/otlpGateway').isRemoteAgentRoute(req.method, req.path)) {
      return res.status(404).json({ error: 'NOT_FOUND' });
    }
    if (req.socket.encrypted !== true) return res.status(426).json({ error: 'TLS_REQUIRED' });
    return next();
  }, otlpGatewayRouter);
  otlpTlsServer = https.createServer({
    cert: fs.readFileSync(otlpTlsCertFile),
    key: fs.readFileSync(otlpTlsKeyFile),
    minVersion: 'TLSv1.2',
  }, otlpTlsApp);
}
const { AwsLambdaCollector } = require('./lib/apm/awsCollector');
const { KubeCollector } = require('./lib/apm/kubeCollector');
const { AwsMetricCollector } = require('./lib/apm/awsMetricCollector');
const { ApmScheduler, POLL_INTERVAL_MS } = require('./lib/apm/scheduler');
const apmScheduler = new ApmScheduler({
  database: apmDatabase,
  awsCollector: new AwsLambdaCollector({ database: apmDatabase }),
  kubeCollector: new KubeCollector({ database: apmDatabase }),
  awsMetricCollector: new AwsMetricCollector({ database: apmDatabase }),
  // Glue job runs (#286), free GetJobRuns.
  collectors: [
    new (require('./lib/apm/awsGlueCollector').AwsGlueCollector)({ database: apmDatabase }),
    // Cloud Run, Cloud SQL and VMs from Cloud Monitoring (#286).
    new (require('./lib/apm/gcpMonitoringCollector').GcpMonitoringCollector)({ database: apmDatabase }),
  ],
  taskRegistry: backgroundTaskRegistry,
});
const apmTask = backgroundTaskRegistry.register({
  id: 'apm.collection', name: 'Observability collection', type: 'scheduler', provider: 'mixed', intervalMs: POLL_INTERVAL_MS,
});
apmTask.setControls(createPeriodicTaskControls(apmScheduler, apmTask, { runNow: () => apmScheduler.runScheduled() }));
apmScheduler.start({ task: apmTask });
// Automatic refresh of cached logs with an interval (Pro/Team plans, lib/logAutoRefresh.js).
const logAutoRefreshModule = require('./lib/logAutoRefresh');
const logAutoRefresh = logAutoRefreshModule.getAutoRefresh({ providerActive });
const logRefreshTask = backgroundTaskRegistry.register({
  id: 'logs.refresh', name: 'Automatic log refresh', type: 'scheduler', provider: 'mixed', intervalMs: logAutoRefreshModule.TICK_MS,
});
logRefreshTask.setControls(createPeriodicTaskControls(logAutoRefresh, logRefreshTask, { runNow: () => logAutoRefresh.tick() }));
logAutoRefresh.start({ task: logRefreshTask });
// Logs of the resources attached to a KUA Application start caching when the user asks (#356).
const applicationLogCacheModule = require('./lib/kua/applicationLogCache');
applicationLogCacheModule.setApplicationLogCache(applicationLogCacheModule.createApplicationLogCache({
  apmDatabase, taskRegistry: backgroundTaskRegistry, providerActive,
}));
// Proxmox guest and node RRD data is local and free; keep its history on a one-minute cadence (#336).
const proxmoxTelemetry = require('./lib/proxmox/telemetryScheduler').createProxmoxTelemetryScheduler({ providerActive });
const proxmoxTelemetryTask = backgroundTaskRegistry.register({
  id: 'proxmox.telemetry', name: 'Proxmox telemetry collection', type: 'scheduler', provider: 'proxmox', intervalMs: 60 * 1000,
});
proxmoxTelemetryTask.setControls(createPeriodicTaskControls(proxmoxTelemetry, proxmoxTelemetryTask, { runNow: () => proxmoxTelemetry.tick() }));
proxmoxTelemetry.start({ task: proxmoxTelemetryTask });
// The cache follows the plan's budget at runtime (a downgrade trims it right away).
const logCacheBudgetWatcher = require('./lib/logCacheBudget').createBudgetWatcher({
  store: () => require('./lib/logCacheBudget').getBudgetStore(),
  cache: () => require('./lib/awsLogCache').getLogCache(),
});
logCacheBudgetWatcher.start();
// Keeps the plan of a linked KUA account current (every 6 h; cached for offline use).
require('./lib/account/account').getAccount().startAutoRefresh();
// GCP resource state polling: runs only for profiles that enabled it (off by default)
gcpRoutes.startStatePoller();
// Use noServer + manual upgrade routing to avoid the ws multi-server path conflict
// where the first WebSocket.Server's upgrade listener destroys sockets meant for the second.
const wss        = new WebSocket.Server({ noServer: true });
const wssExec    = new WebSocket.Server({ noServer: true });
const wssShell   = new WebSocket.Server({ noServer: true });
const wssEc2Shell = new WebSocket.Server({ noServer: true });
const wssEc2Rdp   = new WebSocket.Server({ noServer: true });
const wssAwsSsm   = new WebSocket.Server({ noServer: true });
const wssGcpLogs    = new WebSocket.Server({ noServer: true });
const wssGcpSsh     = new WebSocket.Server({ noServer: true });
const wssVercelLogs = new WebSocket.Server({ noServer: true });
const wssDockerExec = new WebSocket.Server({ noServer: true });
const { createConsoleSessions, mountConsoleRoutes, admitConsoleUpgrade } = require('./lib/consoleSessions');
const readOnlyMode = require('./lib/readOnlyMode').createReadOnlyMode({ audit: auditLog });
const consoleSessions = createConsoleSessions({
  audit: auditLog, getKubeConfig: () => currentKc, providerActive,
});

server.on('upgrade', (request, socket, head) => {
  if (!localHostGuard.admitUpgrade(request, socket)) return;
  const pathname = admitConsoleUpgrade(consoleSessions, request, socket);
  if (!pathname) return;
  if (!readOnlyMode.admitUpgrade(pathname, socket)) return;
  if (pathname === '/ws/logs') {
    wss.handleUpgrade(request, socket, head, ws => wss.emit('connection', ws, request));
  } else if (pathname === '/ws/exec') {
    wssExec.handleUpgrade(request, socket, head, ws => wssExec.emit('connection', ws, request));
  } else if (pathname === '/ws/shell') {
    wssShell.handleUpgrade(request, socket, head, ws => wssShell.emit('connection', ws, request));
  } else if (pathname === '/ws/ec2-shell') {
    wssEc2Shell.handleUpgrade(request, socket, head, ws => wssEc2Shell.emit('connection', ws, request));
  } else if (pathname === '/ws/ec2-rdp') {
    wssEc2Rdp.handleUpgrade(request, socket, head, ws => wssEc2Rdp.emit('connection', ws, request));
  } else if (pathname === '/ws/aws-ssm') {
    wssAwsSsm.handleUpgrade(request, socket, head, ws => wssAwsSsm.emit('connection', ws, request));
  } else if (pathname === '/ws/gcp-ssh') {
    wssGcpSsh.handleUpgrade(request, socket, head, ws => wssGcpSsh.emit('connection', ws, request));
  } else if (pathname === '/ws/gcp-logs') {
    wssGcpLogs.handleUpgrade(request, socket, head, ws => wssGcpLogs.emit('connection', ws, request));
  } else if (pathname === '/ws/docker-exec') {
    // A shell in a container of a Docker host (#197): part of its plugin, refused while it is off.
    if (!providerActive('docker')) { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    wssDockerExec.handleUpgrade(request, socket, head, ws => wssDockerExec.emit('connection', ws, request));
  } else if (pathname === '/ws/vercel-logs') {
    // Vercel logs are part of its plugin (#194): refused while it is off.
    if (!providerActive('vercel')) { socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); socket.destroy(); return; }
    wssVercelLogs.handleUpgrade(request, socket, head, ws => wssVercelLogs.emit('connection', ws, request));
  } else {
    socket.destroy();
  }
});

app.use(express.json({ limit: '10mb' }));

// Global read-only mode (lib/readOnlyMode.js): refuses changes to clouds and clusters in the
// backend, whatever the UI shows. After the body parser: a query is allowed only when it reads.
// Who each audit entry comes from (UI or agent) and the outcome of every change
// to clouds and clusters (lib/auditContext.js, lib/auditOutcome.js).
app.use('/api', require('./lib/auditContext').auditContextMiddleware);
app.use('/api', require('./lib/auditOutcome').createAuditOutcomeMiddleware({ audit: auditLog }));
app.use('/api', readOnlyMode.middleware);
// AI agents (MCP, X-KUA-Actor: mcp) need a plan with agents (lib/agentPlanGuard.js).
// Agents can also be turned off on this computer (tray panel, or Connect AI agents (MCP) in an Advisor panel).
const agentAccess = require('./lib/kua/agentAccess').createAgentAccess({ dataDir: require('./lib/account/account').resolveDataDir() });
app.use('/api', require('./lib/agentPlanGuard').createAgentPlanGuard({ agentAccess }));

// What KUA spends on AWS: priced SDK calls go to a local ledger (lib/usage),
// attributed to the profile and feature of the request that triggered them.
const { installAwsMeter, usageContextMiddleware } = require('./lib/usage/awsMeter');
const { getUsageLedger } = require('./lib/usage/ledger');
// What each KUApps request costs (#325): AWS calls, reconciliations and timings per UI task.
const { createTaskJournal, countTaskWork } = require('./lib/kua/taskJournal');
const kuappsTaskJournal = createTaskJournal();
installAwsMeter({ ledger: getUsageLedger(), onCall: () => countTaskWork('awsCalls') });
try { getUsageLedger().prune(); } catch (err) { console.warn('[usage] prune:', err.message); }
app.use('/api', usageContextMiddleware);
// Log text leaves the server sanitized, with the count of hidden secrets (#239).
app.use('/api', require('./lib/logRedaction').logRedactionMiddleware);
app.use(['/api/observability', '/api/kua-apps'], kuappsTaskJournal.middleware);
mountConsoleRoutes(app, consoleSessions);

for (const transport of [wss, wssExec, wssShell, wssEc2Shell, wssEc2Rdp, wssAwsSsm, wssGcpLogs, wssGcpSsh, wssVercelLogs, wssDockerExec]) {
  transport.on('connection', (ws, req) => consoleSessions.attach(ws, req.consoleSession));
}

const CLOUD_LIST_PATHS = {
  aws: new Set([
    '/regions', '/eks', '/ecs', '/ec2', '/ebs', '/lambda', '/apigateway', '/s3', '/ecr',
    '/vpc', '/eventbridge', '/stepfunctions', '/glue/jobs', '/glue/databases',
    '/athena/workgroups', '/rds', '/dynamodb', '/cloudfront', '/route53/zones',
    '/cognito/userpools', '/secrets', '/datapipeline', '/bedrock', '/lex',
    '/cloudformation/stacks',
  ]),
  gcp: new Set([
    '/cloudrun', '/gke', '/compute/vms', '/sql', '/storage/buckets', '/functions',
    '/pubsub/topics', '/secrets', '/artifact-registry', '/bigquery/datasets',
    '/workflows', '/dns/zones', '/firestore/databases', '/spanner/instances',
    '/memorystore/instances', '/tasks/queues', '/scheduler/jobs', '/build/builds',
    '/iam/service-accounts', '/cloudrun-jobs', '/pubsub/subscriptions', '/vpc/networks',
    '/monitoring/alerts', '/kms/keyrings',
  ]),
};
const cloudRevalidations = new Set();

function cloudListRequest(req) {
  const pathname = new URL(req.originalUrl, 'http://localhost').pathname;
  const match = pathname.match(CLOUD_LIST_PATH);
  if (!match) return null;
  const [, provider, relativePath] = match;
  const isVercelList = provider === 'vercel' && (
    ['/teams', '/projects', '/events', '/aliases', '/webhooks', '/edge-config'].includes(relativePath)
    || /^\/projects\/[^/]+\/(deployments|domains|cron)$/.test(relativePath)
    || /^\/deployments\/[^/]+\/(functions|checks)$/.test(relativePath)
    || /^\/domains\/[^/]+\/dns$/.test(relativePath)
  );
  if (!isVercelList && !CLOUD_LIST_PATHS[provider]?.has(relativePath)) return null;
  const profileId = req.get('X-Profile-Id') || '';
  const url = new URL(req.originalUrl, 'http://localhost');
  url.searchParams.sort();
  return { provider, key: `${profileId}\u0000${url.pathname}${url.search}`, profileId };
}

function revalidateCloudList(originalUrl, cacheRequest) {
  const revalidationKey = `${cacheRequest.provider}\u0000${cacheRequest.key}`;
  if (cloudRevalidations.has(revalidationKey)) return;
  const address = server.address();
  if (!address) return;
  cloudRevalidations.add(revalidationKey);
  const request = http.request({
    hostname: '127.0.0.1',
    port: address.port,
    path: originalUrl,
    method: 'GET',
    headers: {
      'X-KUA-Cache-Revalidate': '1',
      'X-Profile-Id': cacheRequest.profileId,
    },
  }, response => {
    response.resume();
    response.on('end', () => cloudRevalidations.delete(revalidationKey));
  });
  request.on('error', () => cloudRevalidations.delete(revalidationKey));
  request.end();
}

app.use('/api/cloud', (req, res, next) => {
  const pathname = new URL(req.originalUrl, 'http://localhost').pathname;
  const provider = pathname.match(CLOUD_PROVIDER_PATH)?.[1];
  if (req.method !== 'GET') {
    if (provider) {
      res.on('finish', () => {
        if (res.statusCode < 400) cloudResponseCaches[provider].clear();
      });
    }
    return next();
  }

  const cacheRequest = cloudListRequest(req);
  if (!cacheRequest) return next();
  const cache = cloudResponseCaches[cacheRequest.provider];
  const revalidating = req.get('X-KUA-Cache-Revalidate') === '1';
  const background = req.get('X-KUA-Background') === '1';
  const cached = background && !revalidating ? cache.read(cacheRequest.key) : null;
  if (cached) {
    res.setHeader('X-KUA-Cache', cached.state);
    res.json(cached.value);
    if (cached.state === 'stale') {
      setImmediate(() => revalidateCloudList(req.originalUrl, cacheRequest));
    }
    return;
  }

  const sendJson = res.json.bind(res);
  res.json = body => {
    if (res.statusCode < 400) cache.write(cacheRequest.key, body);
    res.setHeader('X-KUA-Cache', revalidating ? 'revalidated' : 'miss');
    return sendJson(body);
  };
  next();
});

// ─── Mount cloud routes ───────────────────────────────────────────────────────
app.use('/api/cloud/envs',    envManagerRoutes);
app.use('/api/cloud/gcp',     gcpRoutes);
app.use('/api/cloud/aws',     awsRoutes);
for (const provider of providerIds('observability')) {
  app.use(`/api/observability/${provider}`, providerGuard(provider), createApmRouter({
    database: apmDatabase,
    architectureDatabase,
    scheduler: apmScheduler,
    auditLog,
    provider,
    providerActive,
  }));
}
function reserveArchitectureAwsRequest(input) {
  const reservation = apmDatabase.reserveAwsRequests(input);
  if (!reservation.allowed) {
    throw Object.assign(new Error('AWS request budget exhausted'), {
      statusCode: 429,
      code: 'budget_exhausted',
    });
  }
}

app.use('/api/architecture', createArchitectureRouter({
  database: architectureDatabase,
  apmDatabase,
  postureStore: require('./lib/advisor/posture').getPostureStore(),
  auditLog,
  deploymentReader: createAwsDeploymentReader({
    beforeRequest: reserveArchitectureAwsRequest,
    includeAllResources: true,
  }),
  inventoryReader: createAwsRegionalInventoryReader({ beforeRequest: reserveArchitectureAwsRequest }),
  relationshipReader: createAwsTemplateRelationshipReader({ beforeRequest: reserveArchitectureAwsRequest }),
  // DORA in the product Advisor (#96): releases and commits of the applications that sync with GitHub.
  githubCicd,
  providerActive,
}));
// The team's shared space (Team plan): lib/sync/teamEngine.js.
const teamEngine = require('./lib/sync/teamEngine').createTeamEngine({
  account: require('./lib/account/account').getAccount,
  database: architectureDatabase,
  apmDatabase,
  dataDir: require('./lib/account/account').resolveDataDir(),
});
const teamSyncTask = backgroundTaskRegistry.register({
  id: 'team.sync', name: 'Team application sync', type: 'scheduler', provider: 'kua', intervalMs: require('./lib/sync/teamEngine').PASS_EVERY_MS,
});
teamSyncTask.setControls(createPeriodicTaskControls(teamEngine, teamSyncTask, { runNow: () => teamEngine.pass({ force: true }) }));
// KUA Applications kept in step between the computers of a KUA account (Pro/Team).
const syncEngine = require('./lib/sync/syncEngine').createSyncEngine({
  account: require('./lib/account/account').getAccount,
  database: architectureDatabase,
  apmDatabase,
  dataDir: require('./lib/account/account').resolveDataDir(),
});
const applicationSyncTask = backgroundTaskRegistry.register({
  id: 'apps.sync', name: 'Application sync', type: 'scheduler', provider: 'kua', intervalMs: require('./lib/sync/syncEngine').PASS_EVERY_MS,
});
applicationSyncTask.setControls(createPeriodicTaskControls(syncEngine, applicationSyncTask, { runNow: () => syncEngine.pass({ force: true }) }));
app.use('/api/plugins', require('./routes/plugins').createPluginsRouter({ registry: pluginRegistry, auditLog, providers: () => activeProviders(pluginRegistry) }));
app.use('/api/kua-apps', createKuaAppsRouter({
  database: architectureDatabase,
  apmDatabase,
  auditLog,
  syncEngine,
  teamEngine,
  // Plugin GitHub CI/CD (#238): read-only, through the GitHub CLI of this computer.
  githubCicd,
  plugins: pluginRegistry,
  // Whether AI agents may apply KUApps changes (#155): off until the user allows it.
  agentAccess,
  // Agents can turn collection on and run it, after a previewed cost (#285).
  apmScheduler,
  // Observed dependency map (#379): spans of the host agents bound to each application.
  otlpStore: otlpGatewayStore,
}));
// Sync passes every 2 minutes; the cloud is only asked when something changed.
syncEngine.start({ task: applicationSyncTask });
// The team's shared space: publishing this computer's applications and updating imported ones.
// A minute after the application sync, so the two passes never go to the account service together.
const teamSyncOffset = setTimeout(() => teamEngine.start(undefined, { task: teamSyncTask }), 60 * 1000);
teamSyncOffset.unref();
app.use('/api/cloud/vercel',  providerGuard('vercel'), vercelRoutes);
// Proxmox VE (#195): read-only, local network, behind its plugin.
app.use('/api/cloud/proxmox', providerGuard('proxmox'), require('./routes/proxmox').createProxmoxRouter());
// The undo of applied database changes, sealed (#539): agents' approved changes and the person's
// edits from the data viewer (#557) share it, since both carry the rows as they were.
const mysqlUndo = require('./lib/mysql/undoStore').createUndoStore({ directory: require('path').join(require('./lib/account/account').resolveDataDir(), 'mysql-undo') });
// MySQL changes agents propose (#534): previewed over HTTP, applied only through the IPC channel below.
const mysqlChanges = (() => {
  const { createMysqlChanges, createFileStore } = require('./lib/mysql/changes');
  const { createDatabaseClient, resolveMysqlProfile } = require('./routes/mysql');
  return createMysqlChanges({
    resolveProfile: id => resolveMysqlProfile(id),
    // Each connection's own engine: PostgreSQL changes run with its client (#546).
    createClient: profile => createDatabaseClient(profile),
    store: createFileStore(require('path').join(require('./lib/account/account').resolveDataDir(), 'mysql-changes.json')),
    undo: mysqlUndo,
    audit: auditLog,
  });
})();
// MySQL workload history (#541): sampled every 5 minutes while KUA runs, for the connections that
// record it, into the local APM database.
const mysqlWorkload = (() => {
  try {
    const { createWorkloadStore } = require('./lib/mysql/workload');
    const { createWorkloadSampler } = require('./lib/mysql/workloadSampler');
    const { createDatabaseClient, listWorkloadTargets, resolveMysqlProfile } = require('./routes/mysql');
    const store = createWorkloadStore(require('./lib/apm/database').getApmDatabase().db);
    const sampler = createWorkloadSampler({
      listTargets: () => listWorkloadTargets(),
      resolveProfile: id => resolveMysqlProfile(id),
      // Each connection's own engine: PostgreSQL ones sample with their own client (#546).
      createClient: profile => createDatabaseClient(profile),
      store,
      active: () => providerActive('mysql'),
    });
    sampler.start();
    return { store, sampler };
  } catch (error) {
    console.warn('[mysql] workload history unavailable:', error.message);
    return null;
  }
})();
const mysqlRouter = require('./routes/mysql').createMysqlRouter({ changes: mysqlChanges, workload: mysqlWorkload, undo: mysqlUndo });
app.use('/api/cloud/mysql',   providerGuard('mysql'), mysqlRouter);
// A deleted database connection takes its requests, workload history and undo with it (#556).
require('./lib/profileEvents').onProfileDeleted(profile => (profile.provider === 'mysql' ? mysqlRouter.forgetConnection(profile.id) : null));
// Docker hosts (#197) and their actions (#198): agents' requests wait in their own file for the person.
const dockerRouter = require('./routes/docker').createDockerRouter({
  actionStore: require('./lib/mysql/changes').createFileStore(require('path').join(require('./lib/account/account').resolveDataDir(), 'docker-actions.json')),
  audit: auditLog,
});
app.use('/api/cloud/docker', providerGuard('docker'), dockerRouter);
require('./lib/profileEvents').onProfileDeleted(profile => (profile.provider === 'docker' ? dockerRouter.forget(profile.id) : null));
// The KUA desktop app (electron/main.js) forks this server and sends here the changes a person
// approved in its native dialog. Nothing reachable over HTTP can send on this channel.
if (typeof process.send === 'function') {
  process.on('message', message => {
    // The desktop app's token for actions only it may take (lib/desktopGate.js, #539).
    if (message?.type === 'kua:desktop-token') { require('./lib/desktopGate').desktopGate.setToken(message.token); return; }
    if (!['mysql:get-change', 'mysql:apply-change'].includes(message?.type) || typeof message.planId !== 'string') return;
    const reply = body => { try { process.send({ type: `${message.type}:result`, requestId: message.requestId, ...body }); } catch { /* the app closed */ } };
    if (!providerActive('mysql')) return reply({ error: 'The MySQL plugin is turned off', code: 'PLUGIN_DISABLED' });
    const run = message.type === 'mysql:get-change'
      ? async () => mysqlChanges.reveal(mysqlChanges.get(message.planId))
      : () => require('./lib/auditContext').runAs('ui', () => mysqlChanges.apply(message.planId, { approvedBy: 'desktop', sqlHash: String(message.sqlHash || '') }));
    run().then(plan => reply({ plan }), error => reply({ error: error.message, code: error.kind || 'failed' }));
  });
}
// Kubernetes workload logs on the shared log cache (lib/kubeLogs).
app.use('/api/kube-logs', require('./lib/kubeLogs/routes').createKubeLogsRouter({
  k8s,
  getKubeConfig: () => currentKc,
  getContext: () => currentContext,
}));
app.use('/api/helm',          helmRoutes);
app.use('/api/system',        systemToolsRoutes);
app.use('/api/system/tasks/kuapps/journal', require('./routes/kuappsTaskJournal').createKuappsTaskJournalRouter({ journal: kuappsTaskJournal }));
// The KUApps task coordinator of each open application, as one task of the manager (#330).
const kuappsCoordinators = require('./lib/kua/coordinatorTasks').createCoordinatorTasks({ registry: backgroundTaskRegistry, journal: kuappsTaskJournal });
kuappsCoordinators.start();
app.use('/api/system/tasks/kuapps/coordinators', require('./routes/kuappsCoordinator').createKuappsCoordinatorRouter({ coordinators: kuappsCoordinators }));
app.use('/api/system/tasks', createBackgroundTasksRouter({ registry: backgroundTaskRegistry, history: taskHistory }));
// KUA account: sign-in, plan and billing (lib/account; control plane in lnavarrocarter/kua-control-plane).
app.use('/api/account', require('./routes/account').createAccountRouter());
// Scheduled Advisor analysis: the same routes the overviews call, on this KUA (lib/advisor/scheduler.js).
const advisorScheduler = (() => {
  const { createAdvisorScheduler, ScheduleStore, loopbackRequest } = require('./lib/advisor/scheduler');
  return createAdvisorScheduler({
    schedules: new ScheduleStore(apmDatabase.db),
    request: loopbackRequest(process.env.PORT || 7190),
    application: id => apmDatabase.getApplication(id),
    currentContext: () => currentContext,
    providerActive,
  });
})();
const advisorTask = backgroundTaskRegistry.register({
  id: 'advisor.scan', name: 'Scheduled Advisor analysis', type: 'scheduler', provider: 'mixed', intervalMs: require('./lib/advisor/scheduler').TICK_MS,
});
advisorTask.setControls(createPeriodicTaskControls(advisorScheduler, advisorTask, { runNow: () => advisorScheduler.tick() }));
// Advisor acceptances and posture history (mounted before the Kubernetes cache, which clears on POSTs).
// Alert webhooks (Team): every new posture alert, grouped per analysis, to Slack or Teams.
const advisorWebhooks = require('./lib/advisor/webhooks').getWebhookDispatcher();
try { require('./lib/advisor/posture').getPostureStore().onAlert(alert => advisorWebhooks.notify(alert)); } catch (err) { console.warn('[advisor] webhooks:', err.message); }
// Advisor decisions shared by the KUA team (Team plan): mirrored every 2 minutes, only for team members.
const teamAdvisor = require('./lib/advisor/teamAcceptances').getTeamAcceptances();
const syncTeamAdvisor = () => teamAdvisor.sync().catch(err => { if (!['SIGNED_OUT', 'OFFLINE', 'NO_TEAM'].includes(err.code)) console.warn('[advisor] team decisions:', err.message); });
const teamAdvisorFirst = setTimeout(syncTeamAdvisor, 30 * 1000);
const teamAdvisorTimer = setInterval(syncTeamAdvisor, 2 * 60 * 1000);
teamAdvisorFirst.unref();
teamAdvisorTimer.unref();
app.use('/api/advisor', require('./routes/advisor').createAdvisorRouter({ store: () => require('./lib/advisor/posture').getPostureStore(), scheduler: advisorScheduler, webhooks: advisorWebhooks, team: teamAdvisor, auditLog }));
app.use('/api/local',         localShellRoutes);
app.use('/api/audit',         auditLogRoutes);

app.use(express.static(path.join(__dirname, 'public'), {
  etag:         false,
  lastModified: false,
  setHeaders:   (res, filePath) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    res.setHeader('Pragma', 'no-cache');
    // Force UTF-8 charset so emojis/icons in JS/CSS render correctly
    if (filePath.endsWith('.js'))  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    if (filePath.endsWith('.css')) res.setHeader('Content-Type', 'text/css; charset=utf-8');
    if (filePath.endsWith('.html')) res.setHeader('Content-Type', 'text/html; charset=utf-8');
  },
}));

app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    // The MCP server checks it reached KUA (and which version) before using a port.
    app: 'kua',
    version: require('./package.json').version,
    status: 'healthy',
    apm: apmDatabase.health(),
    apmScheduler: apmScheduler.health(),
  });
});

// ─── KubeConfig state ─────────────────────────────────────────────────────────

let currentKc      = null;
let currentContext = "default"; // Placeholder until we load real contexts
const kubeResponseCache = new KubeResponseCache();

// Path where we persist imported contexts (merged kubeconfig)
const {
  mergedKubeconfig: MERGED_KUBECONFIG,
  registeredPaths: KUBECONFIG_PATHS,
} = kubeConfigPaths();

function expandUserPath(filePath = '') {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  return raw.startsWith('~/') ? path.join(os.homedir(), raw.slice(2)) : path.resolve(raw);
}

function writeRegisteredKubeconfigPaths(paths) {
  const kubeDir = path.join(os.homedir(), '.kube');
  if (!fs.existsSync(kubeDir)) fs.mkdirSync(kubeDir, { mode: 0o700, recursive: true });
  fs.writeFileSync(KUBECONFIG_PATHS, JSON.stringify({ paths }, null, 2), { mode: 0o600 });
}

function parseAndValidateKubeconfig(content) {
  let parsed;
  try { parsed = yaml.load(content); }
  catch (e) { throw new Error(`YAML parse error: ${e.message}`); }
  const validErr = validateKubeconfig(parsed);
  if (validErr) throw new Error(validErr);
  return parsed;
}

function loadKubeConfig(contextName) {
  const { kubeConfig, context, loaded } = buildKubeConfig(contextName);
  currentContext = context;
  currentKc = kubeConfig;
  kubeResponseCache.clear();
  // The cluster token is ready (or loading) before the UI asks for the first list.
  kubeExecCredentials.warm(kubeConfig);
  console.log(`[kubeconfig] Loaded ${loaded.length} file(s): ${loaded.join(', ')}`);
  console.log(`[kubeconfig] Active context: ${currentContext} (${kubeConfig.getContexts().length} contexts total)`);
  return kubeConfig;
}

loadKubeConfig(null);

// ─── Kubeconfig import ────────────────────────────────────────────────────────

/**
 * Validates a parsed kubeconfig object and returns an error message or null.
 */
function validateKubeconfig(obj) {
  if (!obj || typeof obj !== 'object')               return 'YAML did not parse to an object.';
  if (obj.kind && obj.kind !== 'Config')             return `Expected kind: Config, got: ${obj.kind}`;
  if (!Array.isArray(obj.clusters) || !obj.clusters.length)
                                                      return 'Missing or empty "clusters" array.';
  if (!Array.isArray(obj.users) || !obj.users.length)
                                                      return 'Missing or empty "users" array.';
  if (!Array.isArray(obj.contexts) || !obj.contexts.length)
                                                      return 'Missing or empty "contexts" array.';
  for (const c of obj.clusters) {
    if (!c.name)          return 'A cluster entry is missing "name".';
    if (!c.cluster)       return `Cluster "${c.name}" is missing the "cluster" field.`;
    if (!c.cluster.server)return `Cluster "${c.name}" is missing "cluster.server".`;
  }
  for (const u of obj.users) {
    if (!u.name) return 'A user entry is missing "name".';
  }
  for (const ctx of obj.contexts) {
    if (!ctx.name)             return 'A context entry is missing "name".';
    if (!ctx.context)          return `Context "${ctx.name}" is missing the "context" field.`;
    if (!ctx.context.cluster)  return `Context "${ctx.name}" is missing "context.cluster".`;
    if (!ctx.context.user)     return `Context "${ctx.name}" is missing "context.user".`;
  }
  return null;
}

app.post('/api/kubeconfig/import', (req, res) => {
  try {
    const { yamlContent } = req.body;
    if (!yamlContent) return res.status(400).json({ error: 'yamlContent required' });

    const parsed = parseAndValidateKubeconfig(yamlContent);

    // Load existing merged config (if any) to merge into it
    let merged = { apiVersion: 'v1', kind: 'Config', clusters: [], users: [], contexts: [], preferences: {} };
    if (fs.existsSync(MERGED_KUBECONFIG)) {
      try { merged = yaml.load(fs.readFileSync(MERGED_KUBECONFIG, 'utf8')) || merged; }
      catch (_) { /* start fresh if corrupt */ }
    }

    const addedContexts = [];
    parsed.clusters.forEach(c  => { if (!merged.clusters.find(x => x.name === c.name))     merged.clusters.push(c);  });
    parsed.users.forEach(u     => { if (!merged.users.find(x => x.name === u.name))         merged.users.push(u);     });
    parsed.contexts.forEach(ctx => {
      if (!merged.contexts.find(x => x.name === ctx.name)) {
        merged.contexts.push(ctx);
        addedContexts.push(ctx.name);
      }
    });

    // Write merged file (under ~/.kube/)
    const kubeDir = path.join(os.homedir(), '.kube');
    if (!fs.existsSync(kubeDir)) fs.mkdirSync(kubeDir, { mode: 0o700, recursive: true });
    fs.writeFileSync(MERGED_KUBECONFIG, yaml.dump(merged), { mode: 0o600 });

    // Reload global kubeconfig so new contexts are available immediately
    loadKubeConfig(null);

    auditLog.log({
      category: 'kubernetes', action: 'KubeConfig imported',
      resource: addedContexts.join(', ') || '(none)',
      details:  { added: addedContexts.length, contexts: addedContexts },
      level:    'info',
    });
    res.json({ success: true, added: addedContexts.length, contexts: addedContexts });
  } catch (err) { handleError(res, err); }
});

app.post('/api/kubeconfig/path', (req, res) => {
  try {
    const filePath = expandUserPath(req.body?.path || req.body?.filePath);
    if (!filePath) return res.status(400).json({ error: 'path required' });
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: `Kubeconfig file not found: ${filePath}` });
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return res.status(400).json({ error: 'path must point to a file' });
    const parsed = parseAndValidateKubeconfig(fs.readFileSync(filePath, 'utf8'));

    const paths = readRegisteredKubeconfigPaths();
    if (!paths.includes(filePath)) {
      paths.push(filePath);
      writeRegisteredKubeconfigPaths(paths);
    }

    loadKubeConfig(null);
    const contexts = (parsed.contexts || []).map(ctx => ctx.name);
    auditLog.log({
      category: 'kubernetes', action: 'KubeConfig path registered',
      resource: filePath, details: { contexts }, level: 'info',
    });
    res.json({ success: true, path: filePath, contexts });
  } catch (err) { handleError(res, err); }
});

function clients() {
  return {
    core:       currentKc.makeApiClient(k8s.CoreV1Api),
    rbac:       currentKc.makeApiClient(k8s.RbacAuthorizationV1Api),
    apps:       currentKc.makeApiClient(k8s.AppsV1Api),
    networking: currentKc.makeApiClient(k8s.NetworkingV1Api),
    batch:      currentKc.makeApiClient(k8s.BatchV1Api),
    autoscaling: currentKc.makeApiClient(k8s.AutoscalingV2Api),
    policy:     currentKc.makeApiClient(k8s.PolicyV1Api),
    storage:    currentKc.makeApiClient(k8s.StorageV1Api),
    coordination: currentKc.makeApiClient(k8s.CoordinationV1Api),
    discovery:  currentKc.makeApiClient(k8s.DiscoveryV1Api),
    admission:  currentKc.makeApiClient(k8s.AdmissionregistrationV1Api),
    scheduling: currentKc.makeApiClient(k8s.SchedulingV1Api),
    node:       currentKc.makeApiClient(k8s.NodeV1Api),
    custom:     currentKc.makeApiClient(k8s.CustomObjectsApi),
    log:        new k8s.Log(currentKc),
  };
}

function summarizeObject(obj = {}) {
  if (!obj || typeof obj !== 'object') return '-';
  return Object.entries(obj).map(([k, v]) => `${k}:${v}`).join(', ') || '-';
}

function selectorText(selector = {}) {
  const labels = Object.entries(selector.matchLabels || selector || {}).map(([k, v]) => `${k}=${v}`);
  const expressions = (selector.matchExpressions || []).map(expr => `${expr.key} ${expr.operator}${expr.values?.length ? ` (${expr.values.join(',')})` : ''}`);
  return [...labels, ...expressions].join(', ') || '-';
}

function listItems(result) { return result.body?.items || result.items || []; }

function yamlResponse(res, obj) { res.type('text/plain').send(yaml.dump(obj.body || obj)); }

function editableKubernetesObject(obj) {
  const editable = { ...obj, metadata: { ...(obj.metadata || {}) } };
  delete editable.status;
  [
    'creationTimestamp', 'deletionGracePeriodSeconds', 'deletionTimestamp',
    'generation', 'managedFields', 'resourceVersion', 'selfLink', 'uid',
  ].forEach(field => delete editable.metadata[field]);
  return editable;
}

// ─── Error helper ─────────────────────────────────────────────────────────────

function handleError(res, err) {
  const status  = err.statusCode || err.response?.statusCode || 500;
  const message = err.body?.message || err.message || 'Internal server error';
  console.error('[ERROR]', status, message);
  res.status(status).json({ error: message });
}

const PATCH_HEADERS = { headers: { 'Content-Type': 'application/strategic-merge-patch+json' } };
const JSON_PATCH_HEADERS = { headers: { 'Content-Type': 'application/json-patch+json' } };

function selectorToString(selector = {}) {
  const parts = [];
  Object.entries(selector.matchLabels || {}).forEach(([key, value]) => parts.push(`${key}=${value}`));
  (selector.matchExpressions || []).forEach(expr => {
    const values = (expr.values || []).join(',');
    if (expr.operator === 'In') parts.push(`${expr.key} in (${values})`);
    else if (expr.operator === 'NotIn') parts.push(`${expr.key} notin (${values})`);
    else if (expr.operator === 'Exists') parts.push(expr.key);
    else if (expr.operator === 'DoesNotExist') parts.push(`!${expr.key}`);
  });
  return parts.join(',');
}

function eventTime(evt = {}) {
  return evt.lastTimestamp || evt.eventTime || evt.metadata?.creationTimestamp || evt.firstTimestamp || null;
}

function normalizeEvent(evt = {}) {
  const involved = evt.involvedObject || evt.regarding || {};
  return {
    name: evt.metadata?.name,
    namespace: evt.metadata?.namespace || involved.namespace || '',
    type: evt.type || 'Normal',
    reason: evt.reason || '-',
    object: `${involved.kind || 'Object'}/${involved.name || '-'}`,
    objectKind: involved.kind || '',
    objectName: involved.name || '',
    objectNamespace: involved.namespace || evt.metadata?.namespace || '',
    message: evt.message || evt.note || '',
    source: evt.source?.component || evt.reportingController || evt.reportingInstance || '',
    count: evt.count || evt.series?.count || 1,
    firstTimestamp: evt.firstTimestamp || evt.eventTime || evt.metadata?.creationTimestamp,
    lastTimestamp: eventTime(evt),
    age: eventTime(evt),
  };
}

function isMetricsApiUnavailable(err) {
  const message = err.body?.message || err.message || '';
  return err.statusCode === 404 || /metrics\.k8s\.io|not found|the server could not find|not have a resource type/i.test(message);
}

function metricsUnavailable(res, err) {
  if (isMetricsApiUnavailable(err)) {
    res.status(503).json({ error: 'Kubernetes Metrics API is not available. Install Metrics Server or Prometheus for resource usage.' });
    return true;
  }
  return false;
}

function prometheusServiceScore(svc = {}) {
  const labels = svc.metadata?.labels || {};
  const name = (svc.metadata?.name || '').toLowerCase();
  const text = [name, svc.metadata?.namespace, ...Object.keys(labels), ...Object.values(labels)].join(' ').toLowerCase();
  if (/alertmanager|grafana|operator|node-exporter|kube-state-metrics/.test(text)) return 0;
  let score = 0;
  if (labels['app.kubernetes.io/name'] === 'prometheus' || labels.app === 'prometheus') score += 8;
  if (name.includes('prometheus')) score += 5;
  if ((svc.spec?.ports || []).some(port => Number(port.port) === 9090 || Number(port.targetPort) === 9090)) score += 4;
  if ((svc.spec?.ports || []).some(port => /web|http|prometheus/.test(String(port.name || '').toLowerCase()))) score += 2;
  return score;
}

async function discoverPrometheusServices() {
  const { core } = clients();
  const services = await core.listServiceForAllNamespaces();
  return listItems(services)
    .map(svc => ({ svc, score: prometheusServiceScore(svc) }))
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score)
    .map(({ svc }) => ({
      name: svc.metadata.name,
      namespace: svc.metadata.namespace,
      type: svc.spec?.type,
      ports: (svc.spec?.ports || []).map(p => ({ name: p.name, port: p.port, targetPort: p.targetPort })),
    }));
}

// Discovery lists every Service in the cluster, so reuse it per context
// instead of repeating it for each Prometheus query.
let prometheusDiscoveryTtlMs = 5 * 60 * 1000; // set from Options (PUT /api/system/cache-settings)
let prometheusDiscovery = null;

async function cachedPrometheusServices({ refresh = false } = {}) {
  const fresh = prometheusDiscovery
    && prometheusDiscovery.context === currentContext
    && Date.now() - prometheusDiscovery.at < prometheusDiscoveryTtlMs;
  if (fresh && !refresh) return prometheusDiscovery.services;
  const services = await discoverPrometheusServices();
  prometheusDiscovery = { context: currentContext, at: Date.now(), services };
  return services;
}

function serviceProxyCandidates(svc = {}) {
  const ports = svc.ports || [];
  const preferred = ports
    .filter(port => Number(port.port) === 9090 || /web|http|prometheus/.test(String(port.name || '').toLowerCase()));
  const ordered = preferred.length ? preferred : ports;
  const names = [svc.name];
  ordered.forEach(port => {
    if (port.name) names.push(`${svc.name}:${port.name}`, `http:${svc.name}:${port.name}`);
    if (port.port) names.push(`${svc.name}:${port.port}`, `http:${svc.name}:${port.port}`);
  });
  return [...new Set(names)];
}

async function kubeApiGet(pathname) {
  return requestKubeApi(currentKc, pathname);
}

// Service/proxy pair that last answered, per context, so each query does not
// walk every discovered service and port candidate again.
let prometheusTarget = null;

async function prometheusRequest(svc, proxyName, apiPath) {
  const raw = await kubeApiGet(`/api/v1/namespaces/${encodeURIComponent(svc.namespace)}/services/${proxyName}/proxy/api/v1/${apiPath}`);
  const body = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (body?.status !== 'success') throw new Error(body?.error || 'Prometheus query failed');
  return body;
}

function isPrometheusQueryRejection(err) {
  return (err?.statusCode === 400 || err?.statusCode === 422) && /"status"\s*:\s*"error"|bad_data|parse error/i.test(err.message || '');
}

async function prometheusApi(apiPath) {
  if (prometheusTarget?.context === currentContext) {
    try {
      return { body: await prometheusRequest(prometheusTarget.svc, prometheusTarget.proxyName, apiPath), service: prometheusTarget.svc };
    } catch (err) {
      if (isPrometheusQueryRejection(err)) throw err;
      /* fall back to trying every candidate */
    }
  }
  const services = await cachedPrometheusServices();
  let lastErr = null;
  for (const svc of services) {
    for (const proxyName of serviceProxyCandidates(svc)) {
      try {
        const body = await prometheusRequest(svc, proxyName, apiPath);
        prometheusTarget = { context: currentContext, svc, proxyName };
        return { body, service: svc };
      } catch (err) {
        // Prometheus answered and rejected the query: other candidates would
        // reject it too, so stop instead of walking every service and port.
        if (isPrometheusQueryRejection(err)) throw err;
        lastErr = err;
      }
    }
  }
  throw lastErr || new Error('No Prometheus service found');
}

function prometheusQuery(query) {
  return prometheusApi(`query?query=${encodeURIComponent(query)}`);
}

function prometheusQueryRange(query, { start, end, step }) {
  return prometheusApi(`query_range?query=${encodeURIComponent(query)}&start=${start}&end=${end}&step=${step}`);
}


async function prometheusMetricsForPods(namespace, pods = []) {
  const names = pods.map(pod => pod.metadata?.name).filter(Boolean);
  if (!names.length) throw new Error('No pods found for Prometheus metrics');
  const podMatcher = names.length === 1 ? `pod="${promString(names[0])}"` : `pod=~"${promRegexOf(names)}"`;
  const scope = `namespace="${promString(namespace)}",${podMatcher},container!="",container!="POD"`;
  const [cpuResult, memoryResult] = await Promise.all([
    prometheusQuery(`sum by (pod) (rate(container_cpu_usage_seconds_total{${scope}}[5m]))`),
    prometheusQuery(`sum by (pod) (container_memory_working_set_bytes{${scope}})`),
  ]);
  return podsMetricPayload(pods, prometheusUsage(pods, cpuResult.body, memoryResult.body), {
    source: `Prometheus (${cpuResult.service.namespace}/${cpuResult.service.name})`,
  });
}

async function prometheusMetricsForNode(name) {
  const { core } = clients();
  const queries = nodeQueries(name);
  const [cpuResult, memoryResult, nodeResult] = await Promise.all([
    prometheusQuery(queries.nodeExporter.cpu),
    prometheusQuery(queries.nodeExporter.memory),
    core.readNode(name),
  ]);
  let cores = prometheusValue(cpuResult.body);
  let memoryBytes = prometheusValue(memoryResult.body);
  let source = `Prometheus node-exporter (${cpuResult.service.namespace}/${cpuResult.service.name})`;
  if (cores == null && memoryBytes == null) {
    const [cpuFallback, memoryFallback] = await Promise.all([
      prometheusQuery(queries.cadvisor.cpu),
      prometheusQuery(queries.cadvisor.memory),
    ]);
    cores = prometheusValue(cpuFallback.body);
    memoryBytes = prometheusValue(memoryFallback.body);
    source = `Prometheus cAdvisor, containers only (${cpuFallback.service.namespace}/${cpuFallback.service.name})`;
  }
  const node = nodeResult.body || nodeResult || {};
  const cpuNano = cores == null ? null : cores * 1e9;
  return metricPayload({
    source,
    items: [{ name, cpu: formatCpu(cpuNano), memory: formatBytes(memoryBytes) }],
    cpuNano,
    memoryBytes,
    cpuReference: nodeReference(node, 'cpu'),
    memoryReference: nodeReference(node, 'memory'),
  });
}

async function resolveMetricPods(resourceType, namespace, name) {
  const { apps, core } = clients();
  if (resourceType === 'pods') {
    const pod = (await core.readNamespacedPod(name, namespace)).body;
    return [pod];
  }
  let selector = '';
  if (resourceType === 'deployments') selector = selectorToString((await apps.readNamespacedDeployment(name, namespace)).body.spec?.selector);
  else if (resourceType === 'statefulsets') selector = selectorToString((await apps.readNamespacedStatefulSet(name, namespace)).body.spec?.selector);
  else if (resourceType === 'daemonsets') selector = selectorToString((await apps.readNamespacedDaemonSet(name, namespace)).body.spec?.selector);
  else if (resourceType === 'services') {
    const service = (await core.readNamespacedService(name, namespace)).body;
    selector = Object.entries(service.spec?.selector || {}).map(([key, value]) => `${key}=${value}`).join(',');
  } else throw new Error(`Metrics are not supported for ${resourceType}`);
  if (!selector) throw new Error(`No pod selector found for ${resourceType}/${name}`);
  const pods = await core.listNamespacedPod(namespace, undefined, undefined, undefined, undefined, selector);
  return pods.body.items.filter(pod => !['Succeeded', 'Failed'].includes(pod.status?.phase));
}

async function resolveLogPods(resourceType, namespace, name, config = currentKc) {
  const core = config.makeApiClient(k8s.CoreV1Api);
  const apps = config.makeApiClient(k8s.AppsV1Api);
  let workload;
  if (!resourceType || resourceType === 'pods') {
    const podRes = await core.readNamespacedPod(name, namespace);
    return [{ name, containers: podRes.body.spec?.containers?.map(c => c.name) || [] }];
  }
  if (resourceType === 'deployments') {
    workload = (await apps.readNamespacedDeployment(name, namespace)).body;
  } else if (resourceType === 'statefulsets') {
    workload = (await apps.readNamespacedStatefulSet(name, namespace)).body;
  } else if (resourceType === 'daemonsets') {
    workload = (await apps.readNamespacedDaemonSet(name, namespace)).body;
  } else {
    throw new Error(`Unsupported log resource type: ${resourceType}`);
  }


  const labelSelector = selectorToString(workload.spec?.selector);
  if (!labelSelector) throw new Error(`No pod selector found for ${resourceType}/${name}`);
  const pods = await core.listNamespacedPod(namespace, undefined, undefined, undefined, undefined, labelSelector);
  return pods.body.items
    .filter(pod => pod.status?.phase !== 'Succeeded' && pod.status?.phase !== 'Failed')
    .map(pod => ({
      name: pod.metadata.name,
      containers: pod.spec?.containers?.map(c => c.name) || [],
    }));
}

const KUBE_CLUSTER_LISTS = new Set([
  'namespaces', 'nodes', 'pvs', 'storageclasses', 'ingressclasses',
  'priorityclasses', 'runtimeclasses', 'mutatingwebhookconfigurations',
  'validatingwebhookconfigurations',
]);
const KUBE_NAMESPACED_LISTS = new Set([
  'pods', 'deployments', 'statefulsets', 'daemonsets', 'replicasets', 'jobs',
  'cronjobs', 'services', 'endpointslices', 'endpoints', 'ingresses',
  'networkpolicies', 'configmaps', 'secrets', 'resourcequotas', 'limitranges',
  'hpas', 'pdbs', 'leases', 'pvcs', 'events',
]);
const kubeRevalidations = new Set();

function kubeListCacheKey(req) {
  const pathname = new URL(req.originalUrl, 'http://localhost').pathname;
  const parts = pathname.split('/').filter(Boolean);
  if (parts[0] !== 'api') return null;
  const isClusterList = parts.length === 2 && KUBE_CLUSTER_LISTS.has(parts[1]);
  const isNamespacedList = parts.length === 3 && KUBE_NAMESPACED_LISTS.has(parts[2]);
  return isClusterList || isNamespacedList ? `${currentContext}\u0000${pathname}` : null;
}

function revalidateKubeList(originalUrl, key) {
  if (kubeRevalidations.has(key)) return;
  const address = server.address();
  if (!address) return;
  kubeRevalidations.add(key);
  const request = http.request({
    hostname: '127.0.0.1',
    port: address.port,
    path: originalUrl,
    method: 'GET',
    headers: { 'X-KUA-Cache-Revalidate': '1' },
  }, response => {
    response.resume();
    response.on('end', () => kubeRevalidations.delete(key));
  });
  request.on('error', () => kubeRevalidations.delete(key));
  request.end();
}

app.use('/api', (req, res, next) => {
  if (req.method !== 'GET') {
    // Writes confirmed for a kube context are refused if the active one changed.
    if (!requireExpectedContext(req, res, currentContext)) return;
    res.on('finish', () => {
      if (res.statusCode >= 400) return;
      const pathname = new URL(req.originalUrl, 'http://localhost').pathname;
      let kind;
      if (pathname === '/api/apply') {
        try { kind = yaml.load(req.body?.yamlContent || '')?.kind; } catch { /* clear everything */ }
      }
      const scope = kubeMutationScope(pathname, { kind });
      if (scope) kubeResponseCache.invalidate(scope);
      else kubeResponseCache.clear();
    });
    return next();
  }

  const key = kubeListCacheKey(req);
  if (!key) return next();
  const revalidating = req.get('X-KUA-Cache-Revalidate') === '1';
  const forceRefresh = req.query.refresh === '1';
  const cached = !revalidating && !forceRefresh ? kubeResponseCache.read(key) : null;
  if (cached) {
    res.setHeader('X-KUA-Cache', cached.state);
    res.json(cached.value);
    if (cached.state === 'stale') setImmediate(() => revalidateKubeList(req.originalUrl, key));
    return;
  }

  const sendJson = res.json.bind(res);
  res.json = body => {
    if (res.statusCode < 400 && Array.isArray(body)) kubeResponseCache.write(key, body);
    res.setHeader('X-KUA-Cache', revalidating ? 'revalidated' : 'miss');
    return sendJson(body);
  };
  next();
});

// ─── Cache settings (Options) ─────────────────────────────────────────────────
// The UI sends its Kubernetes cache choices on start and on every change.
// Lists are served from memory while fresh, then revalidated in the background
// while stale (at least 2 min, or 4× the fresh window).

function cacheSettingsResponse() {
  return {
    kubeListCacheSec: Math.round(kubeResponseCache.freshMs / 1000),
    kubeListStaleSec: Math.round(kubeResponseCache.staleMs / 1000),
    kubePrometheusDiscoveryMin: Math.round(prometheusDiscoveryTtlMs / 60000),
    metricHistoryDays: metricHistoryRetentionDays(),
  };
}

// Retention of the local metric history (lib/metricHistory.js), in days.
function metricHistoryRetentionDays() {
  try { return require('./lib/metricHistory').getMetricHistory().retentionDays; } catch { return null; }
}

app.get('/api/system/cache-settings', (_req, res) => res.json(cacheSettingsResponse()));

// Read-only mode: { enabled, forced }. KUA_READ_ONLY=1 forces it on (409 on change).
app.get('/api/system/read-only', (_req, res) => res.json(readOnlyMode.state()));
app.put('/api/system/read-only', (req, res) => {
  if (typeof req.body?.enabled !== 'boolean') return res.status(400).json({ error: 'enabled must be true or false' });
  try { res.json(readOnlyMode.setEnabled(req.body.enabled)); } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

app.put('/api/system/cache-settings', (req, res) => {
  const listSec = Number(req.body?.kubeListCacheSec);
  const discoveryMin = Number(req.body?.kubePrometheusDiscoveryMin);
  if (req.body?.kubeListCacheSec !== undefined && !(listSec >= 0 && listSec <= 600)) return res.status(400).json({ error: 'kubeListCacheSec must be 0–600' });
  if (req.body?.kubePrometheusDiscoveryMin !== undefined && !(discoveryMin >= 1 && discoveryMin <= 120)) return res.status(400).json({ error: 'kubePrometheusDiscoveryMin must be 1–120' });
  const historyDays = Number(req.body?.metricHistoryDays);
  if (req.body?.metricHistoryDays !== undefined && !(historyDays >= 1 && historyDays <= 400)) return res.status(400).json({ error: 'metricHistoryDays must be 1–400' });
  if (req.body?.kubeListCacheSec !== undefined) {
    kubeResponseCache.configure({ freshMs: listSec * 1000, staleMs: Math.max(120, listSec * 4) * 1000 });
  }
  if (req.body?.kubePrometheusDiscoveryMin !== undefined) prometheusDiscoveryTtlMs = discoveryMin * 60000;
  if (req.body?.metricHistoryDays !== undefined) {
    try { require('./lib/metricHistory').getMetricHistory().setRetentionDays(historyDays); } catch (err) { console.warn('[metric-history]', err.message); }
  }
  res.json(cacheSettingsResponse());
});

// ─── Contexts & Namespaces ────────────────────────────────────────────────────

app.get('/api/contexts', (_req, res) => {
  try {
    // Use the already-loaded global kc (includes default + merged extra)
    const contexts = currentKc.getContexts().map(c => ({
      name:      c.name,
      cluster:   c.cluster,
      user:      c.user,
      namespace: c.namespace || 'default',
      isCurrent: c.name === currentContext,
    }));
    res.json({ contexts, current: currentContext });
  } catch (err) { handleError(res, err); }
});

app.post('/api/contexts/switch', (req, res) => {
  try {
    const { context } = req.body;
    if (!context) return res.status(400).json({ error: 'context required' });
    loadKubeConfig(context);
    auditLog.log({
      category: 'kubernetes', action: 'Context switched',
      resource: context, context,
    });
    res.json({ success: true, current: currentContext });
  } catch (err) { handleError(res, err); }
});

app.delete('/api/contexts/:name', (req, res) => {
  try {
    const { name } = req.params;
    // Only allow deleting from the merged (imported) kubeconfig, not system ones
    if (!fs.existsSync(MERGED_KUBECONFIG))
      return res.status(404).json({ error: 'No imported contexts found' });
    let merged;
    try { merged = yaml.load(fs.readFileSync(MERGED_KUBECONFIG, 'utf8')); }
    catch (e) { return res.status(500).json({ error: 'Could not read merged kubeconfig' }); }
    const ctxIdx = merged.contexts?.findIndex(c => c.name === name);
    if (ctxIdx === -1 || ctxIdx === undefined)
      return res.status(404).json({ error: `Context "${name}" not found in imported configs` });
    const ctx         = merged.contexts[ctxIdx];
    const clusterName = ctx.context?.cluster;
    const userName    = ctx.context?.user;
    // Remove context, and its cluster/user if not referenced by other contexts
    merged.contexts.splice(ctxIdx, 1);
    const stillUsesCluster = merged.contexts.some(c => c.context?.cluster === clusterName);
    const stillUsesUser    = merged.contexts.some(c => c.context?.user    === userName);
    if (!stillUsesCluster) merged.clusters = merged.clusters.filter(c => c.name !== clusterName);
    if (!stillUsesUser)    merged.users    = merged.users.filter(u => u.name !== userName);
    fs.writeFileSync(MERGED_KUBECONFIG, yaml.dump(merged), { mode: 0o600 });
    // Reload — if deleted context was active, fallback to first available
    const next = name === currentContext ? null : currentContext;
    loadKubeConfig(next);
    auditLog.log({
      category: 'kubernetes', action: 'Context deleted',
      resource: name, level: 'warning',
    });
    res.json({ success: true, removed: name, current: currentContext });
  } catch (err) { handleError(res, err); }
});

app.get('/api/namespaces', async (_req, res) => {
  try {
    const { core } = clients();
    const result   = await core.listNamespace();
    res.json(result.body.items.map(ns => ({
      name:   ns.metadata.name,
      status: ns.status.phase,
      age:    ns.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/namespaces/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    const result = await core.readNamespace(req.params.name);
    yamlResponse(res, result);
  } catch (err) { handleError(res, err); }
});

// Explicitly requested inventory: no probes, cloud calls or secret reads.
app.get('/api/entrypoints', async (req, res) => {
  try {
    const context = currentContext;
    const result = await readEntrypoints(clients(), String(req.query.namespace || 'all'));
    res.json({ context, ...result });
  } catch (err) { handleError(res, err); }
});

// ─── Overview ─────────────────────────────────────────────────────────────────

// Cluster health summary: pods of the selected namespace (or all), nodes and
// usage of the whole cluster. Every source settles on its own so a missing
// permission or Metrics API degrades one section instead of the whole view.
app.get('/api/overview', async (req, res) => {
  try {
    const namespace = String(req.query.namespace || 'all');
    const all = namespace === 'all';
    const overviewClients = clients();
    const { core, apps, custom, networking, policy, autoscaling } = overviewClients;
    const settle = promise => promise.then(result => ({ ok: true, value: listItems(result) }), error => ({ ok: false, error }));
    // NetworkPolicies, PDBs, HPAs, Ingresses and Services only feed the Advisor.
    let [pods, nodes, deployments, statefulsets, daemonsets, events, nodeMetrics, networkPolicies, pdbs, hpas, ingresses, services, securitySources] = await Promise.all([
      settle(all ? core.listPodForAllNamespaces() : core.listNamespacedPod(namespace)),
      settle(core.listNode()),
      settle(all ? apps.listDeploymentForAllNamespaces() : apps.listNamespacedDeployment(namespace)),
      settle(all ? apps.listStatefulSetForAllNamespaces() : apps.listNamespacedStatefulSet(namespace)),
      settle(all ? apps.listDaemonSetForAllNamespaces() : apps.listNamespacedDaemonSet(namespace)),
      settle(all ? core.listEventForAllNamespaces() : core.listNamespacedEvent(namespace)),
      settle(custom.listClusterCustomObject('metrics.k8s.io', 'v1beta1', 'nodes')),
      settle(all ? networking.listNetworkPolicyForAllNamespaces() : networking.listNamespacedNetworkPolicy(namespace)),
      settle(all ? policy.listPodDisruptionBudgetForAllNamespaces() : policy.listNamespacedPodDisruptionBudget(namespace)),
      settle(all ? autoscaling.listHorizontalPodAutoscalerForAllNamespaces() : autoscaling.listNamespacedHorizontalPodAutoscaler(namespace)),
      settle(all ? networking.listIngressForAllNamespaces() : networking.listNamespacedIngress(namespace)),
      settle(all ? core.listServiceForAllNamespaces() : core.listNamespacedService(namespace)),
      collectKubernetesSecuritySources(overviewClients, namespace),
    ]);
    let prometheus;
    try {
      const services = await cachedPrometheusServices();
      prometheus = { available: services.length > 0, service: services[0] ? `${services[0].namespace}/${services[0].name}` : null };
    } catch (err) {
      prometheus = { available: false, error: err.body?.message || err.message };
    }
    // Without metrics-server, take current node usage from Prometheus.
    let metricsSource = 'metrics.k8s.io';
    if (!nodeMetrics.ok && prometheus.available) {
      try {
        const queries = nodeUsageQueries();
        const [cpu, memory] = await Promise.all([prometheusQuery(queries.cpu), prometheusQuery(queries.memory)]);
        const items = nodeMetricsFromPrometheus(cpu.body, memory.body);
        if (items.length) {
          nodeMetrics = { ok: true, value: items };
          metricsSource = 'prometheus';
        }
      } catch { /* keep the metrics-server error */ }
    }
    const overview = buildOverview({
      namespace,
      sources: { pods, nodes, deployments, statefulsets, daemonsets, events, nodeMetrics },
      metricsSource,
      prometheus,
    });
    let advisor;
    try {
      advisor = adviseKubernetes({
        namespace,
        sources: { pods, nodes, deployments, statefulsets, daemonsets, networkPolicies, pdbs, hpas, ingresses, services, ...securitySources },
        usage: overview.nodes?.usage || null,
      });
    } catch (err) {
      advisor = { error: err.message };
    }
    // Acceptances per cluster, history per cluster and namespace (lib/advisor/posture.js).
    const posture = require('./lib/advisor/posture');
    let store = null;
    try { store = posture.getPostureStore(); } catch (err) { console.warn('[advisor] posture:', err.message); }
    // The cluster's API server names it for decisions a KUA team shares (lib/advisor/teamAcceptances.js).
    const clusterServer = (() => { try { return currentKc.getCurrentCluster()?.server || null; } catch { return null; } })();
    const teamScope = require('./lib/advisor/teamAcceptances').teamScopeOf('kubernetes', { clusterServer });
    const scopes = posture.scopeKeys('kubernetes', { context: currentContext, namespace, teamScope });
    res.json({ ...overview, advisor: posture.finalizeAdvisor(advisor, { scopes, store }) });
  } catch (err) { handleError(res, err); }
});

// Prometheus trends for the Overview charts. Each series settles on its own,
// so a missing exporter (e.g. no kube-state-metrics) only empties its chart.
app.get('/api/overview/timeseries', async (req, res) => {
  try {
    const namespace = String(req.query.namespace || 'all');
    const window = rangeWindow(String(req.query.range || '1h'));
    if (!isValidNamespace(namespace)) return res.status(400).json({ error: 'Invalid namespace' });
    if (!window) return res.status(400).json({ error: 'Invalid range' });
    let services;
    try {
      services = await cachedPrometheusServices();
    } catch (err) {
      return res.json({ available: false, error: err.body?.message || err.message, namespace, ...window });
    }
    if (!services.length) return res.json({ available: false, namespace, ...window });
    const queries = timeseriesQueries(namespace, window.step);
    let service = services[0];
    const entries = await Promise.all(Object.entries(queries).map(async ([key, { query, ...meta }]) => {
      try {
        const result = await prometheusQueryRange(query, window);
        service = result.service;
        const points = parseMatrix(result.body);
        return [key, { ...meta, points, ...summarizeSeries(points) }];
      } catch (err) {
        return [key, { ...meta, points: [], error: err.body?.message || err.message }];
      }
    }));
    res.json({
      available: true,
      service: `${service.namespace}/${service.name}`,
      namespace,
      ...window,
      series: Object.fromEntries(entries),
    });
  } catch (err) { handleError(res, err); }
});

// ─── Pods ─────────────────────────────────────────────────────────────────────

app.get('/api/:namespace/pods', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all'
      ? await core.listPodForAllNamespaces()
      : await core.listNamespacedPod(namespace);

    res.json(result.body.items.map(pod => {
      const rawPorts = containerPorts(pod.spec.containers);
      return {
      name:       pod.metadata.name,
      namespace:  pod.metadata.namespace,
      status:     pod.status.phase || 'Unknown',
      reason:     podProblem(pod),
      ready:      `${pod.status.containerStatuses?.filter(c => c.ready).length ?? 0}/${pod.status.containerStatuses?.length ?? 0}`,
      restarts:   pod.status.containerStatuses?.reduce((s, c) => s + c.restartCount, 0) ?? 0,
      lastRestartAt: lastRestartAt(pod) || null,
      age:        pod.metadata.creationTimestamp,
      nodeName:   pod.spec.nodeName || '-',
      containers: pod.spec.containers.map(c => c.name),
      envCount:   containerEnvCount(pod.spec.containers),
      rawPorts,
      ports:      portsDisplay(rawPorts),
    };
    }));
  } catch (err) { handleError(res, err); }
});

function containerEnvCount(containers = []) {
  return (containers || []).reduce((sum, container) => sum + (container.env?.length || 0), 0);
}

function containerPorts(containers = []) {
  return (containers || []).flatMap(container => (container.ports || []).map(port => ({
    name: port.name || '',
    port: port.containerPort,
    targetPort: port.containerPort,
    protocol: port.protocol || 'TCP',
    container: container.name,
  })));
}

function portsDisplay(ports = []) {
  return ports.length ? ports.map(port => `${port.name ? `${port.name}:` : ''}${port.port}/${port.protocol || 'TCP'}`).join(', ') : '-';
}

// Owners, node and Services of a pod, for the inspector's Relations section.
app.get('/api/:namespace/pods/:name/relations', async (req, res) => {
  try {
    res.json(await readPodRelations(clients(), req.params.namespace, req.params.name));
  } catch (err) { handleError(res, err); }
});

// Why a Service has or lacks backends: matching pods, ready pods and endpoints.
app.get('/api/:namespace/services/:name/backends', async (req, res) => {
  try {
    res.json(await readServiceBackends(clients(), req.params.namespace, req.params.name));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/pods/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    const result = await core.readNamespacedPod(name, namespace);
    res.type('text/plain').send(yaml.dump(result.body));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/pods/:name/metrics', async (req, res) => {
  const { namespace, name } = req.params;
  try {
    const { core, custom } = clients();
    const [podResult, result] = await Promise.all([
      core.readNamespacedPod(name, namespace),
      custom.getNamespacedCustomObject('metrics.k8s.io', 'v1beta1', namespace, 'pods', name),
    ]);
    const pod = podResult.body;
    const body = result.body || result || {};
    const containers = body.containers || [];
    res.json(podsMetricPayload([pod], metricsApiUsage([pod], [{ ...body, metadata: { ...body.metadata, name } }]), {
      timestamp: body.timestamp,
      window: body.window,
      containers: containers.map(c => ({ name: c.name, cpu: c.usage?.cpu, memory: c.usage?.memory })),
    }));
  } catch (err) {
    if (isMetricsApiUnavailable(err)) {
      try {
        const { core } = clients();
        const pod = (await core.readNamespacedPod(name, namespace)).body;
        return res.json(await prometheusMetricsForPods(namespace, [pod]));
      } catch (promErr) {
        return res.status(503).json({ error: `Metrics API unavailable and Prometheus query failed: ${promErr.message}` });
      }
    }
    if (metricsUnavailable(res, err)) return;
    handleError(res, err);
  }
});

app.get('/api/:namespace/:resourceType/:name/metrics', async (req, res) => {
  const { namespace, resourceType, name } = req.params;
  let pods = [];
  try {
    const { custom } = clients();
    pods = await resolveMetricPods(resourceType, namespace, name);
    const podNames = new Set(pods.map(pod => pod.metadata.name));
    const metricsResult = await custom.listNamespacedCustomObject('metrics.k8s.io', 'v1beta1', namespace, 'pods');
    const metricItems = (metricsResult.body?.items || metricsResult.items || []).filter(item => podNames.has(item.metadata?.name));
    const containers = metricItems.flatMap(item => (item.containers || []).map(c => ({ pod: item.metadata?.name, name: c.name, cpu: c.usage?.cpu, memory: c.usage?.memory })));
    const payload = podsMetricPayload(pods, metricsApiUsage(pods, metricItems), {
      timestamp: metricItems[0]?.timestamp,
      window: metricItems[0]?.window,
      containers,
    });
    try {
      captureKubernetesMetrics({
        database: apmDatabase,
        kubeContext: currentContext,
        namespace,
        resourceType,
        name,
        metrics: payload,
      });
    } catch (captureError) {
      console.error('[apm] Opportunistic Kubernetes capture failed:', captureError.message);
    }
    res.json(payload);
  } catch (err) {
    if (isMetricsApiUnavailable(err)) {
      try {
        if (!pods.length) pods = await resolveMetricPods(resourceType, namespace, name);
        return res.json(await prometheusMetricsForPods(namespace, pods));
      } catch (promErr) {
        return res.status(503).json({ error: `Metrics API unavailable and Prometheus query failed: ${promErr.message}` });
      }
    }
    if (metricsUnavailable(res, err)) return;
    handleError(res, err);
  }
});

app.get('/api/monitoring/prometheus/status', async (_req, res) => {
  try {
    const matches = await cachedPrometheusServices({ refresh: true });
    res.json({ available: matches.length > 0, services: matches });
  } catch (err) { handleError(res, err); }
});

app.delete('/api/:namespace/pods/:name', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    await core.deleteNamespacedPod(name, namespace);
    auditLog.log({
      category: 'kubernetes', action: 'Pod deleted',
      resource: `${namespace}/${name}`, level: 'warning',
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

// ─── Deployments ──────────────────────────────────────────────────────────────

app.get('/api/:namespace/deployments', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all'
      ? await apps.listDeploymentForAllNamespaces()
      : await apps.listNamespacedDeployment(namespace);

    res.json(result.body.items.map(d => {
      const containers = d.spec.template.spec.containers || [];
      const rawPorts = containerPorts(containers);
      return {
      name:      d.metadata.name,
      namespace: d.metadata.namespace,
      ready:     `${d.status.readyReplicas ?? 0}/${d.spec.replicas ?? 0}`,
      replicas:  d.spec.replicas ?? 0,
      age:       d.metadata.creationTimestamp,
      images:    containers.map(c => c.image),
      containers: containers.map(c => c.name),
      envCount:  containerEnvCount(containers),
      rawPorts,
      ports:     portsDisplay(rawPorts),
    };
    }));
  } catch (err) { handleError(res, err); }
});

const RESTARTABLE_WORKLOADS = {
  deployments:  { patch: 'patchNamespacedDeployment',  label: 'Deployment' },
  statefulsets: { patch: 'patchNamespacedStatefulSet', label: 'StatefulSet' },
  daemonsets:   { patch: 'patchNamespacedDaemonSet',   label: 'DaemonSet' },
};
for (const [kind, workload] of Object.entries(RESTARTABLE_WORKLOADS)) {
  app.post(`/api/:namespace/${kind}/:name/restart`, async (req, res) => {
    try {
      const { apps } = clients();
      const { namespace, name } = req.params;
      const patch = { spec: { template: { metadata: {
        annotations: { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() }
      }}}};
      await apps[workload.patch](name, namespace, patch,
        undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS);
      auditLog.log({
        category: 'kubernetes', action: `${workload.label} restarted`,
        resource: `${namespace}/${name}`, context: currentContext,
      });
      res.json({ success: true });
    } catch (err) { handleError(res, err); }
  });
}

// POST /api/:namespace/deployments/:name/set-image  body: { container, image }
app.post('/api/:namespace/deployments/:name/set-image', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    const { container, image } = req.body;
    if (!container || !image) return res.status(400).json({ error: 'container and image are required' });
    // Strategic merge patch: update exactly one container's image
    const patch = {
      spec: {
        template: {
          spec: {
            containers: [{ name: container, image }]
          }
        }
      }
    };
    await apps.patchNamespacedDeployment(name, namespace, patch,
      undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS);
    auditLog.log({
      category: 'kubernetes', action: 'Deployment image updated',
      resource: `${namespace}/${name}`, details: { container, image },
      context: currentContext,
    });
    res.json({ success: true, container, image });
  } catch (err) { handleError(res, err); }
});

app.post('/api/:namespace/deployments/:name/scale', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    const replicas = parseInt(req.body.replicas, 10);
    if (isNaN(replicas) || replicas < 0) return res.status(400).json({ error: 'Invalid replicas' });
    await apps.patchNamespacedDeployment(name, namespace, { spec: { replicas } },
      undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS);
    auditLog.log({
      category: 'kubernetes', action: 'Deployment scaled',
      resource: `${namespace}/${name}`, details: { replicas },
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.put('/api/:namespace/deployments/:name/env', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    const containers = Array.isArray(req.body?.containers) ? req.body.containers : [];
    if (!containers.length) return res.status(400).json({ error: 'containers required' });

    const current = (await apps.readNamespacedDeployment(name, namespace)).body;
    const templateContainers = current.spec?.template?.spec?.containers || [];
    const operations = [];

    containers.forEach(containerPatch => {
      const containerName = String(containerPatch.name || '').trim();
      if (!containerName) throw new Error('container name required');
      const index = templateContainers.findIndex(container => container.name === containerName);
      if (index === -1) throw new Error(`Container not found: ${containerName}`);

      const env = Array.isArray(containerPatch.env) ? containerPatch.env.map(item => {
        const envName = String(item.name || '').trim();
        if (!envName) throw new Error(`Invalid env name in ${containerName}`);
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(envName)) throw new Error(`Invalid env name: ${envName}`);
        if (item.valueFrom && typeof item.valueFrom === 'object') return { name: envName, valueFrom: item.valueFrom };
        return { name: envName, value: String(item.value ?? '') };
      }) : [];

      operations.push({
        op: templateContainers[index].env ? 'replace' : 'add',
        path: `/spec/template/spec/containers/${index}/env`,
        value: env,
      });
    });

    await apps.patchNamespacedDeployment(name, namespace, operations,
      undefined, undefined, undefined, undefined, undefined, JSON_PATCH_HEADERS);
    auditLog.log({
      category: 'kubernetes', action: 'Deployment environment updated',
      resource: `${namespace}/${name}`, details: { containers: containers.map(container => container.name) },
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.delete('/api/:namespace/deployments/:name', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    await apps.deleteNamespacedDeployment(name, namespace);
    auditLog.log({
      category: 'kubernetes', action: 'Deployment deleted',
      resource: `${namespace}/${name}`, level: 'warning',
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/deployments/:name/yaml', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    const result = await apps.readNamespacedDeployment(name, namespace);
    res.type('text/plain').send(yaml.dump(result.body));
  } catch (err) { handleError(res, err); }
});

// ─── StatefulSets ─────────────────────────────────────────────────────────────

app.get('/api/:namespace/statefulsets', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all'
      ? await apps.listStatefulSetForAllNamespaces()
      : await apps.listNamespacedStatefulSet(namespace);

    res.json(result.body.items.map(ss => {
      const containers = ss.spec.template.spec.containers || [];
      const rawPorts = containerPorts(containers);
      return {
      name:      ss.metadata.name,
      namespace: ss.metadata.namespace,
      ready:     `${ss.status.readyReplicas ?? 0}/${ss.spec.replicas ?? 0}`,
      replicas:  ss.spec.replicas ?? 0,
      age:       ss.metadata.creationTimestamp,
      containers: containers.map(c => c.name),
      envCount:  containerEnvCount(containers),
      rawPorts,
      ports:     portsDisplay(rawPorts),
    };
    }));
  } catch (err) { handleError(res, err); }
});

app.post('/api/:namespace/statefulsets/:name/scale', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    const replicas = parseInt(req.body.replicas, 10);
    if (isNaN(replicas) || replicas < 0) return res.status(400).json({ error: 'Invalid replicas' });
    await apps.patchNamespacedStatefulSet(name, namespace, { spec: { replicas } },
      undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS);
    auditLog.log({
      category: 'kubernetes', action: 'StatefulSet scaled',
      resource: `${namespace}/${name}`, details: { replicas },
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.delete('/api/:namespace/statefulsets/:name', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    await apps.deleteNamespacedStatefulSet(name, namespace);
    auditLog.log({
      category: 'kubernetes', action: 'StatefulSet deleted',
      resource: `${namespace}/${name}`, level: 'warning',
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/statefulsets/:name/yaml', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    const result = await apps.readNamespacedStatefulSet(name, namespace);
    res.type('text/plain').send(yaml.dump(result.body));
  } catch (err) { handleError(res, err); }
});

// ─── DaemonSets ───────────────────────────────────────────────────────────────

app.get('/api/:namespace/daemonsets', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all'
      ? await apps.listDaemonSetForAllNamespaces()
      : await apps.listNamespacedDaemonSet(namespace);

    res.json(result.body.items.map(ds => {
      const containers = ds.spec.template.spec.containers || [];
      const rawPorts = containerPorts(containers);
      return {
      name:      ds.metadata.name,
      namespace: ds.metadata.namespace,
      desired:   ds.status.desiredNumberScheduled ?? 0,
      current:   ds.status.currentNumberScheduled ?? 0,
      ready:     ds.status.numberReady ?? 0,
      age:       ds.metadata.creationTimestamp,
      containers: containers.map(c => c.name),
      envCount:  containerEnvCount(containers),
      rawPorts,
      ports:     portsDisplay(rawPorts),
    };
    }));
  } catch (err) { handleError(res, err); }
});

app.delete('/api/:namespace/daemonsets/:name', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    await apps.deleteNamespacedDaemonSet(name, namespace);
    auditLog.log({
      category: 'kubernetes', action: 'DaemonSet deleted',
      resource: `${namespace}/${name}`, level: 'warning',
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/daemonsets/:name/yaml', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    const result = await apps.readNamespacedDaemonSet(name, namespace);
    res.type('text/plain').send(yaml.dump(result.body));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/replicasets', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await apps.listReplicaSetForAllNamespaces() : await apps.listNamespacedReplicaSet(namespace);
    res.json(listItems(result).map(rs => ({
      name: rs.metadata.name,
      namespace: rs.metadata.namespace,
      desired: rs.spec?.replicas ?? 0,
      current: rs.status?.replicas ?? 0,
      ready: rs.status?.readyReplicas ?? 0,
      owner: (rs.metadata.ownerReferences || []).map(o => `${o.kind}/${o.name}`).join(', ') || '-',
      age: rs.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/replicasets/:name/yaml', async (req, res) => {
  try {
    const { apps } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await apps.readNamespacedReplicaSet(name, namespace));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/jobs', async (req, res) => {
  try {
    const { batch } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await batch.listJobForAllNamespaces() : await batch.listNamespacedJob(namespace);
    res.json(listItems(result).map(job => ({
      name: job.metadata.name,
      namespace: job.metadata.namespace,
      completions: `${job.status?.succeeded ?? 0}/${job.spec?.completions ?? 1}`,
      active: job.status?.active ?? 0,
      failed: job.status?.failed ?? 0,
      age: job.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/jobs/:name/yaml', async (req, res) => {
  try {
    const { batch } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await batch.readNamespacedJob(name, namespace));
  } catch (err) { handleError(res, err); }
});


app.get('/api/pvs', async (_req, res) => {
  try {
    const { core } = clients();
    const result = await core.listPersistentVolume();
    res.json(listItems(result).map(pv => ({
      name: pv.metadata.name,
      status: pv.status?.phase || '-',
      capacity: pv.spec?.capacity?.storage || '-',
      storageClass: pv.spec?.storageClassName || '-',
      reclaimPolicy: pv.spec?.persistentVolumeReclaimPolicy || '-',
      claim: pv.spec?.claimRef ? `${pv.spec.claimRef.namespace}/${pv.spec.claimRef.name}` : '-',
      age: pv.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/pvs/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    yamlResponse(res, await core.readPersistentVolume(req.params.name));
  } catch (err) { handleError(res, err); }
});

app.get('/api/storageclasses', async (_req, res) => {
  try {
    const { storage } = clients();
    const result = await storage.listStorageClass();
    res.json(listItems(result).map(sc => ({ name: sc.metadata.name, provisioner: sc.provisioner || '-', reclaimPolicy: sc.reclaimPolicy || '-', volumeBindingMode: sc.volumeBindingMode || '-', age: sc.metadata.creationTimestamp })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/storageclasses/:name/yaml', async (req, res) => {
  try {
    const { storage } = clients();
    yamlResponse(res, await storage.readStorageClass(req.params.name));
  } catch (err) { handleError(res, err); }
});
app.get('/api/:namespace/cronjobs', async (req, res) => {
  try {
    const { batch } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await batch.listCronJobForAllNamespaces() : await batch.listNamespacedCronJob(namespace);
    res.json(listItems(result).map(cj => ({
      name: cj.metadata.name,
      namespace: cj.metadata.namespace,
      schedule: cj.spec?.schedule || '-',
      suspend: cj.spec?.suspend ? 'Yes' : 'No',
      active: cj.status?.active?.length || 0,
      lastSchedule: cj.status?.lastScheduleTime || '-',
      age: cj.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/cronjobs/:name/yaml', async (req, res) => {
  try {
    const { batch } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await batch.readNamespacedCronJob(name, namespace));
  } catch (err) { handleError(res, err); }
});

// ─── Services ─────────────────────────────────────────────────────────────────

app.get('/api/:namespace/services', async (req, res) => {
  try {
    res.json(await listServicesWithBackends(clients(), req.params.namespace));
  } catch (err) { handleError(res, err); }
});

app.delete('/api/:namespace/services/:name', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    await core.deleteNamespacedService(name, namespace);
    auditLog.log({
      category: 'kubernetes', action: 'Service deleted',
      resource: `${namespace}/${name}`, level: 'warning',
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

// Port-forward state: map localPort -> { server, id }
const portForwards = new Map();

async function resolveServiceForwardTarget(namespace, name, requestedPort) {
  const { core } = clients();
  const svcRes = await core.readNamespacedService(name, namespace);
  const service = svcRes.body;
  const selector = service.spec?.selector || {};
  const labelSel = Object.entries(selector).map(([k, v]) => `${k}=${v}`).join(',');
  if (!labelSel) throw new Error(`Service ${namespace}/${name} has no selector; port-forward needs a backing pod.`);

  const servicePort = (service.spec?.ports || []).find(port => Number(port.port) === requestedPort || Number(port.targetPort) === requestedPort) || service.spec?.ports?.[0];
  if (!servicePort) throw new Error(`Service ${namespace}/${name} has no ports.`);

  const podsRes = await core.listNamespacedPod(namespace, undefined, undefined, undefined, undefined, labelSel);
  const pod = podsRes.body.items.find(item => item.status.phase === 'Running' && item.status.containerStatuses?.some(c => c.ready))
    || podsRes.body.items.find(item => item.status.phase === 'Running')
    || podsRes.body.items[0];
  if (!pod) throw new Error(`No pods found for service ${namespace}/${name}.`);

  let targetPort = servicePort.targetPort ?? servicePort.port;
  if (typeof targetPort === 'string') {
    const named = (pod.spec?.containers || []).flatMap(container => container.ports || []).find(port => port.name === targetPort);
    if (!named?.containerPort) throw new Error(`Target port "${targetPort}" was not found in pod ${pod.metadata.name}.`);
    targetPort = named.containerPort;
  }

  return { podName: pod.metadata.name, targetPort: Number(targetPort), resourceType: 'services' };
}

async function resolvePodForwardTarget(namespace, name, requestedPort) {
  const { core } = clients();
  await core.readNamespacedPod(name, namespace);
  return { podName: name, targetPort: requestedPort, resourceType: 'pods' };
}

async function startPortForward(req, res, resourceType) {
  try {
    const { namespace, name } = req.params;
    const { localPort, remotePort } = req.body;
    const lp = parseInt(localPort, 10);
    const rp = parseInt(remotePort, 10);
    if (!lp || !rp || lp < 1024 || lp > 65535 || rp < 1 || rp > 65535)
      return res.status(400).json({ error: 'Invalid ports (localPort 1024-65535, remotePort 1-65535)' });
    if (portForwards.has(lp))
      return res.status(409).json({ error: `Port ${lp} is already forwarded` });

    const target = resourceType === 'pods'
      ? await resolvePodForwardTarget(namespace, name, rp)
      : await resolveServiceForwardTarget(namespace, name, rp);
    const forward = new k8s.PortForward(currentKc);
    const tcpServer = net.createServer(async socket => {
      try {
        await forward.portForward(namespace, target.podName, [target.targetPort], socket, null, socket);
      } catch (e) { socket.destroy(); }
    });

    tcpServer.listen(lp, '127.0.0.1', () => {
      const id = `${resourceType}/${namespace}/${name}:${lp}->${rp}`;
      portForwards.set(lp, { server: tcpServer, id, namespace, name, localPort: lp, remotePort: rp, targetPort: target.targetPort, podName: target.podName, resourceType });
      auditLog.log({
        category: 'kubernetes', action: 'Port forward started',
        resource: `${namespace}/${name}`, details: { localPort: lp, remotePort: rp, targetPort: target.targetPort, podName: target.podName, resourceType },
        context: currentContext,
      });
      res.json({ success: true, id, localPort: lp, remotePort: rp, targetPort: target.targetPort, podName: target.podName, resourceType });
    });
    tcpServer.on('error', err => {
      portForwards.delete(lp);
      if (!res.headersSent) handleError(res, err);
    });
  } catch (err) { handleError(res, err); }
}

app.post('/api/:namespace/services/:name/portforward', async (req, res) => {
  startPortForward(req, res, 'services');
});

app.post('/api/:namespace/pods/:name/portforward', async (req, res) => {
  startPortForward(req, res, 'pods');
});

app.delete('/api/portforward/:localPort', (req, res) => {
  const lp = parseInt(req.params.localPort, 10);
  const pf = portForwards.get(lp);
  if (!pf) return res.status(404).json({ error: 'Port forward not found' });
  auditLog.log({
    category: 'kubernetes', action: 'Port forward stopped',
    resource: pf.id, details: { localPort: lp },
    context: currentContext,
  });
  pf.server.close();
  portForwards.delete(lp);
  res.json({ success: true });
});

app.get('/api/portforwards', (_req, res) => {
  const list = [];
  portForwards.forEach(v => list.push({ id: v.id, localPort: v.localPort, remotePort: v.remotePort, targetPort: v.targetPort, podName: v.podName, namespace: v.namespace, name: v.name, resourceType: v.resourceType }));
  res.json(list);
});

app.get('/api/:namespace/services/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    const result = await core.readNamespacedService(name, namespace);
    res.type('text/plain').send(yaml.dump(result.body));
  } catch (err) { handleError(res, err); }
});

// ─── Ingresses ────────────────────────────────────────────────────────────────

app.get('/api/:namespace/ingresses', async (req, res) => {
  try {
    const { networking } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all'
      ? await networking.listIngressForAllNamespaces()
      : await networking.listNamespacedIngress(namespace);

    res.json(result.body.items.map(ing => {
      const annotations = ing.metadata.annotations || {};
      const hosts = (ing.spec.rules || []).map(rule => rule.host || '*').filter(Boolean);
      const paths = (ing.spec.rules || []).flatMap(rule =>
        (rule.http?.paths || []).map(path => `${rule.host || '*'}${path.path || '/'} -> ${path.backend?.service?.name || path.backend?.resource?.name || '-'}`)
      );
      const address = (ing.status.loadBalancer?.ingress || [])
        .map(item => item.hostname || item.ip)
        .filter(Boolean)
        .join(', ');
      const firstPath = (ing.spec.rules || []).flatMap(rule => rule.http?.paths || [])[0]?.path || '/';
      const primaryHost = hosts.find(host => host && host !== '*') || address.split(', ')[0] || '';
      const tlsHosts = new Set((ing.spec.tls || []).flatMap(tls => tls.hosts || []));
      const scheme = ing.spec.tls?.length && (!primaryHost || tlsHosts.has(primaryHost) || !tlsHosts.size) ? 'https' : 'http';
      const normalizedPath = firstPath.startsWith('/') ? firstPath : `/${firstPath}`;
      const url = primaryHost ? `${scheme}://${primaryHost}${normalizedPath === '/' ? '' : normalizedPath}` : '';
      return {
        name:      ing.metadata.name,
        namespace: ing.metadata.namespace,
        class:     ing.spec.ingressClassName || annotations['kubernetes.io/ingress.class'] || '-',
        hosts:     hosts.join(', ') || '-',
        paths:     paths.join(', ') || '-',
        address:   address || '-',
        url:       url || '-',
        tls:       ing.spec.tls ? 'Yes' : 'No',
        age:       ing.metadata.creationTimestamp,
      };
    }));
  } catch (err) { handleError(res, err); }
});

app.delete('/api/:namespace/ingresses/:name', async (req, res) => {
  try {
    const { networking } = clients();
    const { namespace, name } = req.params;
    await networking.deleteNamespacedIngress(name, namespace);
    auditLog.log({
      category: 'kubernetes', action: 'Ingress deleted',
      resource: `${namespace}/${name}`, level: 'warning',
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/ingresses/:name/yaml', async (req, res) => {
  try {
    const { networking } = clients();
    const { namespace, name } = req.params;
    const result = await networking.readNamespacedIngress(name, namespace);
    res.type('text/plain').send(yaml.dump(result.body));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/endpoints', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await core.listEndpointsForAllNamespaces() : await core.listNamespacedEndpoints(namespace);
    res.json(listItems(result).map(ep => ({
      name: ep.metadata.name,
      namespace: ep.metadata.namespace,
      endpoints: (ep.subsets || []).reduce((sum, subset) => sum + (subset.addresses?.length || 0), 0),
      ports: (ep.subsets || []).flatMap(subset => subset.ports || []).map(port => `${port.port}/${port.protocol || 'TCP'}`).join(', ') || '-',
      age: ep.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/endpoints/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await core.readNamespacedEndpoints(name, namespace));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/endpointslices', async (req, res) => {
  try {
    const { discovery } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await discovery.listEndpointSliceForAllNamespaces() : await discovery.listNamespacedEndpointSlice(namespace);
    res.json(listItems(result).map(slice => ({
      name: slice.metadata.name,
      namespace: slice.metadata.namespace,
      addressType: slice.addressType || '-',
      endpoints: slice.endpoints?.length || 0,
      ports: (slice.ports || []).map(port => `${port.name || port.port || '-'}:${port.port || '-'}${port.protocol ? `/${port.protocol}` : ''}`).join(', ') || '-',
      age: slice.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/endpointslices/:name/yaml', async (req, res) => {
  try {
    const { discovery } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await discovery.readNamespacedEndpointSlice(name, namespace));
  } catch (err) { handleError(res, err); }
});

app.get('/api/ingressclasses', async (_req, res) => {
  try {
    const { networking } = clients();
    const result = await networking.listIngressClass();
    res.json(listItems(result).map(item => ({ name: item.metadata.name, controller: item.spec?.controller || '-', parameters: item.spec?.parameters?.name || '-', age: item.metadata.creationTimestamp })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/ingressclasses/:name/yaml', async (req, res) => {
  try {
    const { networking } = clients();
    yamlResponse(res, await networking.readIngressClass(req.params.name));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/networkpolicies', async (req, res) => {
  try {
    const { networking } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await networking.listNetworkPolicyForAllNamespaces() : await networking.listNamespacedNetworkPolicy(namespace);
    res.json(listItems(result).map(np => ({
      name: np.metadata.name,
      namespace: np.metadata.namespace,
      podSelector: selectorText(np.spec?.podSelector),
      types: (np.spec?.policyTypes || []).join(', ') || '-',
      ingress: np.spec?.ingress?.length || 0,
      egress: np.spec?.egress?.length || 0,
      age: np.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/networkpolicies/:name/yaml', async (req, res) => {
  try {
    const { networking } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await networking.readNamespacedNetworkPolicy(name, namespace));
  } catch (err) { handleError(res, err); }
});

// ─── ConfigMaps ───────────────────────────────────────────────────────────────

app.get('/api/:namespace/configmaps', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all'
      ? await core.listConfigMapForAllNamespaces()
      : await core.listNamespacedConfigMap(namespace);

    res.json(result.body.items.map(cm => ({
      name:      cm.metadata.name,
      namespace: cm.metadata.namespace,
      keys:      Object.keys(cm.data || {}).length,
      age:       cm.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.delete('/api/:namespace/configmaps/:name', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    await core.deleteNamespacedConfigMap(name, namespace);
    auditLog.log({
      category: 'kubernetes', action: 'ConfigMap deleted',
      resource: `${namespace}/${name}`, level: 'warning',
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/configmaps/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    const result = await core.readNamespacedConfigMap(name, namespace);
    res.type('text/plain').send(yaml.dump(result.body));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/configmaps/:name/data', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    const result = await core.readNamespacedConfigMap(name, namespace);
    res.json({ data: result.body.data || {}, binaryKeys: Object.keys(result.body.binaryData || {}) });
  } catch (err) { handleError(res, err); }
});

app.put('/api/:namespace/configmaps/:name/data', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    const data = normalizeTextData(req.body?.data);
    const current = (await core.readNamespacedConfigMap(name, namespace)).body;
    current.data = data;
    await core.replaceNamespacedConfigMap(name, namespace, current);
    auditLog.log({
      category: 'kubernetes', action: 'ConfigMap data updated',
      resource: `${namespace}/${name}`, details: { keys: Object.keys(data) },
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

// ─── Secrets ──────────────────────────────────────────────────────────────────

app.get('/api/:namespace/secrets', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all'
      ? await core.listSecretForAllNamespaces()
      : await core.listNamespacedSecret(namespace);

    res.json(result.body.items.map(s => ({
      name:      s.metadata.name,
      namespace: s.metadata.namespace,
      type:      s.type,
      keys:      Object.keys(s.data || {}).length,
      age:       s.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.delete('/api/:namespace/secrets/:name', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    await core.deleteNamespacedSecret(name, namespace);
    auditLog.log({
      category: 'kubernetes', action: 'Secret deleted',
      resource: `${namespace}/${name}`, level: 'critical',
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/secrets/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    const result = await core.readNamespacedSecret(name, namespace);
    if (result.body.data) {
      Object.keys(result.body.data).forEach(k => { result.body.data[k] = '[REDACTED]'; });
    }
    res.type('text/plain').send(yaml.dump(result.body));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/secrets/:name/data', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    const result = await core.readNamespacedSecret(name, namespace);
    const data = {};
    Object.entries(result.body.data || {}).forEach(([key, value]) => {
      data[key] = Buffer.from(String(value || ''), 'base64').toString('utf8');
    });
    res.json({ type: result.body.type, immutable: !!result.body.immutable, data });
  } catch (err) { handleError(res, err); }
});

app.put('/api/:namespace/secrets/:name/data', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    const plainData = normalizeTextData(req.body?.data);
    const data = Object.fromEntries(Object.entries(plainData).map(([key, value]) => [key, Buffer.from(value, 'utf8').toString('base64')]));
    const current = (await core.readNamespacedSecret(name, namespace)).body;
    current.data = data;
    await core.replaceNamespacedSecret(name, namespace, current);
    auditLog.log({
      category: 'kubernetes', action: 'Secret data updated',
      resource: `${namespace}/${name}`, details: { keys: Object.keys(data) }, level: 'warning',
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

function normalizeTextData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('data object required');
  const normalized = {};
  Object.entries(data).forEach(([key, value]) => {
    const name = String(key || '').trim();
    if (!name) throw new Error('data keys cannot be empty');
    normalized[name] = String(value ?? '');
  });
  return normalized;
}

app.get('/api/:namespace/resourcequotas', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await core.listResourceQuotaForAllNamespaces() : await core.listNamespacedResourceQuota(namespace);
    res.json(listItems(result).map(rq => ({ name: rq.metadata.name, namespace: rq.metadata.namespace, hard: summarizeObject(rq.status?.hard), used: summarizeObject(rq.status?.used), age: rq.metadata.creationTimestamp })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/resourcequotas/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await core.readNamespacedResourceQuota(name, namespace));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/limitranges', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await core.listLimitRangeForAllNamespaces() : await core.listNamespacedLimitRange(namespace);
    res.json(listItems(result).map(lr => ({ name: lr.metadata.name, namespace: lr.metadata.namespace, types: (lr.spec?.limits || []).map(item => item.type).join(', ') || '-', items: lr.spec?.limits?.length || 0, age: lr.metadata.creationTimestamp })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/limitranges/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await core.readNamespacedLimitRange(name, namespace));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/hpas', async (req, res) => {
  try {
    const { autoscaling } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await autoscaling.listHorizontalPodAutoscalerForAllNamespaces() : await autoscaling.listNamespacedHorizontalPodAutoscaler(namespace);
    res.json(listItems(result).map(hpa => ({
      name: hpa.metadata.name,
      namespace: hpa.metadata.namespace,
      target: `${hpa.spec?.scaleTargetRef?.kind || '-'}/${hpa.spec?.scaleTargetRef?.name || '-'}`,
      min: hpa.spec?.minReplicas ?? '-',
      max: hpa.spec?.maxReplicas ?? '-',
      current: hpa.status?.currentReplicas ?? 0,
      age: hpa.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/hpas/:name/yaml', async (req, res) => {
  try {
    const { autoscaling } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await autoscaling.readNamespacedHorizontalPodAutoscaler(name, namespace));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/pdbs', async (req, res) => {
  try {
    const { policy } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await policy.listPodDisruptionBudgetForAllNamespaces() : await policy.listNamespacedPodDisruptionBudget(namespace);
    res.json(listItems(result).map(pdb => ({ name: pdb.metadata.name, namespace: pdb.metadata.namespace, minAvailable: pdb.spec?.minAvailable ?? '-', maxUnavailable: pdb.spec?.maxUnavailable ?? '-', allowed: pdb.status?.disruptionsAllowed ?? 0, age: pdb.metadata.creationTimestamp })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/pdbs/:name/yaml', async (req, res) => {
  try {
    const { policy } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await policy.readNamespacedPodDisruptionBudget(name, namespace));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/leases', async (req, res) => {
  try {
    const { coordination } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all' ? await coordination.listLeaseForAllNamespaces() : await coordination.listNamespacedLease(namespace);
    res.json(listItems(result).map(lease => ({ name: lease.metadata.name, namespace: lease.metadata.namespace, holder: lease.spec?.holderIdentity || '-', renewTime: lease.spec?.renewTime || '-', age: lease.metadata.creationTimestamp })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/leases/:name/yaml', async (req, res) => {
  try {
    const { coordination } = clients();
    const { namespace, name } = req.params;
    yamlResponse(res, await coordination.readNamespacedLease(name, namespace));
  } catch (err) { handleError(res, err); }
});

// ─── PersistentVolumeClaims ───────────────────────────────────────────────────

app.get('/api/:namespace/pvcs', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all'
      ? await core.listPersistentVolumeClaimForAllNamespaces()
      : await core.listNamespacedPersistentVolumeClaim(namespace);

    res.json(result.body.items.map(pvc => ({
      name:         pvc.metadata.name,
      namespace:    pvc.metadata.namespace,
      status:       pvc.status.phase || 'Unknown',
      storageClass: pvc.spec.storageClassName || '-',
      capacity:     pvc.status.capacity?.storage || '-',
      accessModes:  pvc.spec.accessModes?.join(', ') || '-',
      age:          pvc.metadata.creationTimestamp,
    })));
  } catch (err) { handleError(res, err); }
});

app.delete('/api/:namespace/pvcs/:name', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    await core.deleteNamespacedPersistentVolumeClaim(name, namespace);
    auditLog.log({
      category: 'kubernetes', action: 'PVC deleted',
      resource: `${namespace}/${name}`, level: 'critical',
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/pvcs/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace, name } = req.params;
    const result = await core.readNamespacedPersistentVolumeClaim(name, namespace);
    res.type('text/plain').send(yaml.dump(result.body));
  } catch (err) { handleError(res, err); }
});

// ─── Nodes ────────────────────────────────────────────────────────────────────

app.get('/api/nodes', async (_req, res) => {
  try {
    const { core } = clients();
    const result   = await core.listNode();

    res.json(result.body.items.map(node => {
      const conds        = node.status.conditions || [];
      const ready        = conds.find(c => c.type === 'Ready')?.status === 'True';
      const unschedulable = node.spec.unschedulable || false;
      const roles        = Object.keys(node.metadata.labels || {})
        .filter(l => l.startsWith('node-role.kubernetes.io/'))
        .map(l => l.replace('node-role.kubernetes.io/', ''))
        .join(', ') || 'worker';

      return {
        name:          node.metadata.name,
        status:        ready ? 'Ready' : 'NotReady',
        unschedulable,
        roles,
        age:           node.metadata.creationTimestamp,
        version:       node.status.nodeInfo?.kubeletVersion || '-',
        os:            node.status.nodeInfo?.osImage || '-',
        cpu:           node.status.capacity?.cpu || '-',
        memory:        node.status.capacity?.memory || '-',
      };
    }));
  } catch (err) { handleError(res, err); }
});

app.get('/api/nodes/:name/yaml', async (req, res) => {
  try {
    const { core } = clients();
    const result   = await core.readNode(req.params.name);
    res.type('text/plain').send(yaml.dump(result.body));
  } catch (err) { handleError(res, err); }
});

app.get('/api/nodes/:name/metrics', async (req, res) => {
  const { name } = req.params;
  try {
    const { core, custom } = clients();
    const [nodeResult, metricsResult] = await Promise.all([
      core.readNode(name),
      custom.getClusterCustomObject('metrics.k8s.io', 'v1beta1', 'nodes', name),
    ]);
    const node = nodeResult.body || nodeResult || {};
    const body = metricsResult.body || metricsResult || {};
    const cpuNano = body.usage?.cpu ? parseCpu(body.usage.cpu) : null;
    const memoryBytes = body.usage?.memory ? parseMemory(body.usage.memory) : null;
    res.json(metricPayload({
      timestamp: body.timestamp,
      window: body.window,
      items: [{ name, cpu: formatCpu(cpuNano), memory: formatBytes(memoryBytes) }],
      cpuNano,
      memoryBytes,
      cpuReference: nodeReference(node, 'cpu'),
      memoryReference: nodeReference(node, 'memory'),
    }));
  } catch (err) {
    if (isMetricsApiUnavailable(err)) {
      try {
        return res.json(await prometheusMetricsForNode(name));
      } catch (promErr) {
        return res.status(503).json({ error: `Metrics API unavailable and Prometheus query failed: ${promErr.message}` });
      }
    }
    if (metricsUnavailable(res, err)) return;
    handleError(res, err);
  }
});

app.get('/api/priorityclasses', async (_req, res) => {
  try {
    const { scheduling } = clients();
    const result = await scheduling.listPriorityClass();
    res.json(listItems(result).map(pc => ({ name: pc.metadata.name, value: pc.value, globalDefault: pc.globalDefault ? 'Yes' : 'No', description: pc.description || '-', age: pc.metadata.creationTimestamp })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/priorityclasses/:name/yaml', async (req, res) => {
  try {
    const { scheduling } = clients();
    yamlResponse(res, await scheduling.readPriorityClass(req.params.name));
  } catch (err) { handleError(res, err); }
});

app.get('/api/runtimeclasses', async (_req, res) => {
  try {
    const { node } = clients();
    const result = await node.listRuntimeClass();
    res.json(listItems(result).map(rc => ({ name: rc.metadata.name, handler: rc.handler || '-', overhead: rc.overhead ? 'Yes' : 'No', scheduling: rc.scheduling ? 'Yes' : 'No', age: rc.metadata.creationTimestamp })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/runtimeclasses/:name/yaml', async (req, res) => {
  try {
    const { node } = clients();
    yamlResponse(res, await node.readRuntimeClass(req.params.name));
  } catch (err) { handleError(res, err); }
});

app.get('/api/mutatingwebhookconfigurations', async (_req, res) => {
  try {
    const { admission } = clients();
    const result = await admission.listMutatingWebhookConfiguration();
    res.json(listItems(result).map(wh => ({ name: wh.metadata.name, webhooks: wh.webhooks?.length || 0, age: wh.metadata.creationTimestamp })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/mutatingwebhookconfigurations/:name/yaml', async (req, res) => {
  try {
    const { admission } = clients();
    yamlResponse(res, await admission.readMutatingWebhookConfiguration(req.params.name));
  } catch (err) { handleError(res, err); }
});

app.get('/api/validatingwebhookconfigurations', async (_req, res) => {
  try {
    const { admission } = clients();
    const result = await admission.listValidatingWebhookConfiguration();
    res.json(listItems(result).map(wh => ({ name: wh.metadata.name, webhooks: wh.webhooks?.length || 0, age: wh.metadata.creationTimestamp })));
  } catch (err) { handleError(res, err); }
});

app.get('/api/validatingwebhookconfigurations/:name/yaml', async (req, res) => {
  try {
    const { admission } = clients();
    yamlResponse(res, await admission.readValidatingWebhookConfiguration(req.params.name));
  } catch (err) { handleError(res, err); }
});

app.post('/api/nodes/:name/cordon', async (req, res) => {
  try {
    const { core } = clients();
    const { name } = req.params;
    const unschedulable = req.body.cordon !== false;
    await core.patchNode(name, { spec: { unschedulable } },
      undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS);
    auditLog.log({
      category: 'kubernetes',
      action: unschedulable ? 'Node cordoned' : 'Node uncordoned',
      resource: name, level: 'warning', context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

app.post('/api/nodes/:name/drain', async (req, res) => {
  try {
    const { core } = clients();
    const { name } = req.params;

    // 1. Cordon
    await core.patchNode(name, { spec: { unschedulable: true } },
      undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS);

    // 2. List all non-DaemonSet, non-mirror pods on the node
    const podsRes = await core.listPodForAllNamespaces({ fieldSelector: `spec.nodeName=${name}` });
    const pods = podsRes.body.items.filter(pod => {
      const owners = pod.metadata.ownerReferences || [];
      return !owners.some(o => o.kind === 'DaemonSet')
          && !pod.metadata.annotations?.['kubernetes.io/config.mirror'];
    });

    // 3. Evict them
    const results = await Promise.allSettled(
      pods.map(pod => core.createNamespacedPodEviction(
        pod.metadata.name,
        pod.metadata.namespace,
        {
          apiVersion: 'policy/v1',
          kind:       'Eviction',
          metadata:   { name: pod.metadata.name, namespace: pod.metadata.namespace },
        }
      ))
    );

    const evicted  = results.filter(r => r.status === 'fulfilled').length;
    const failed   = results.filter(r => r.status === 'rejected').length;
    auditLog.log({
      category: 'kubernetes', action: 'Node drained',
      resource: name, details: { evicted, failed },
      level: 'critical', context: currentContext,
    });
    res.json({ success: true, evicted, failed });
  } catch (err) { handleError(res, err); }
});

// ─── Events ───────────────────────────────────────────────────────────────────

app.get('/api/events/related', async (req, res) => {
  try {
    const { core } = clients();
    const kind = String(req.query.kind || '').toLowerCase();
    const name = String(req.query.name || '');
    const namespace = String(req.query.namespace || '');
    if (!kind || !name) return res.status(400).json({ error: 'kind and name are required' });
    const result = namespace
      ? await core.listNamespacedEvent(namespace)
      : await core.listEventForAllNamespaces();
    const events = listItems(result)
      .map(normalizeEvent)
      .filter(evt => evt.objectKind.toLowerCase() === kind && evt.objectName === name)
      .sort((a, b) => new Date(b.lastTimestamp || 0) - new Date(a.lastTimestamp || 0));
    const warnings = events.filter(evt => String(evt.type).toLowerCase() === 'warning').length;
    res.json({ total: events.length, warnings, events });
  } catch (err) { handleError(res, err); }
});

app.get('/api/:namespace/events', async (req, res) => {
  try {
    const { core } = clients();
    const { namespace } = req.params;
    const result = namespace === 'all'
      ? await core.listEventForAllNamespaces()
      : await core.listNamespacedEvent(namespace);

    res.json(result.body.items.map(normalizeEvent));
  } catch (err) { handleError(res, err); }
});

// ─── Apply YAML ───────────────────────────────────────────────────────────────

app.put('/api/apply', async (req, res) => {
  try {
    const { yamlContent } = req.body;
    if (!yamlContent) return res.status(400).json({ error: 'yamlContent required' });

    let obj;
    try {
      obj = yaml.load(yamlContent);
    } catch (err) {
      const mark = err.mark ? `line ${err.mark.line + 1}, column ${err.mark.column + 1}: ` : '';
      return res.status(400).json({ error: `YAML validation error: ${mark}${err.reason || err.message}` });
    }
    if (!obj || typeof obj !== 'object') return res.status(400).json({ error: 'YAML must contain a Kubernetes object' });
    const kind      = obj.kind;
    const ns        = obj.metadata?.namespace || 'default';
    const name      = obj.metadata?.name;
    if (!kind) return res.status(400).json({ error: 'YAML validation error: missing kind' });
    if (!name) return res.status(400).json({ error: 'YAML validation error: missing metadata.name' });
    const { core, apps, networking } = clients();
    const patch = editableKubernetesObject(obj);

    const handlers = {
      Deployment:             () => apps.patchNamespacedDeployment(name, ns, patch, undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS),
      StatefulSet:            () => apps.patchNamespacedStatefulSet(name, ns, patch, undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS),
      DaemonSet:              () => apps.patchNamespacedDaemonSet(name, ns, patch, undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS),
      Service:                () => core.patchNamespacedService(name, ns, patch, undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS),
      ConfigMap:              () => core.patchNamespacedConfigMap(name, ns, patch, undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS),
      Secret:                 () => core.patchNamespacedSecret(name, ns, patch, undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS),
      Ingress:                () => networking.patchNamespacedIngress(name, ns, patch, undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS),
      PersistentVolumeClaim:  () => core.patchNamespacedPersistentVolumeClaim(name, ns, patch, undefined, undefined, undefined, undefined, undefined, PATCH_HEADERS),
    };

    if (!handlers[kind]) return res.status(400).json({ error: `Unsupported kind: ${kind}` });
    await handlers[kind]();
    auditLog.log({
      category: 'kubernetes', action: 'YAML applied',
      resource: `${kind}/${ns}/${name}`, details: { kind, namespace: ns },
      context: currentContext,
    });
    res.json({ success: true });
  } catch (err) { handleError(res, err); }
});

// ─── WebSocket – Log streaming ────────────────────────────────────────────────

wss.on('connection', (ws, request) => {
  let currentStreams = [];
  let currentReqs    = [];
  let streamGeneration = 0;

  function stopStream() {
    streamGeneration += 1;
    currentReqs.forEach(req => {
      try {
        if (typeof req.abort    === 'function') req.abort();
        if (typeof req.destroy  === 'function') req.destroy();
      } catch (_) {}
    });
    currentStreams.forEach(s => { try { s.destroy(); } catch (_) {} });
    currentReqs = [];
    currentStreams = [];
  }

  ws.on('message', async raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }

    if (msg.action === 'stop') { stopStream(); return; }

    if (msg.action === 'start') {
      stopStream();
      const generation = streamGeneration;
      const { namespace, name: pod, resourceType = 'pods', container, selectedPod } = request.consoleSession.session.target;
      const { previous, tailLines = 200 } = msg;

      try {
        const config = request.consoleSession.authority.kubeConfig;
        const log = new k8s.Log(config);
        const pods = await resolveLogPods(resourceType, namespace, pod, config);
        if (generation !== streamGeneration || ws.readyState !== WebSocket.OPEN) return;
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'targets', pods: pods.map(target => target.name) }));
        }
        const selectedPods = pods.filter(target =>
          (!selectedPod || target.name === selectedPod)
          && (!container || target.containers.includes(container))
        );
        if (!selectedPods.length) {
          throw new Error(`No pods found for ${resourceType}/${pod}${selectedPod ? ` matching ${selectedPod}` : ''}${container ? ` with container ${container}` : ''}`);
        }
        for (const targetPod of selectedPods) {
          const targetContainer = container || targetPod.containers[0];
          if (!targetContainer) throw new Error(`No containers found for pod ${targetPod.name}`);
          const logStream = createKubeLogStream({
            onData(chunk) {
              if (generation === streamGeneration && ws.readyState === WebSocket.OPEN)
                ws.send(JSON.stringify({ type: 'log', pod: targetPod.name, data: redactText(chunk.toString('utf-8')) }));
            },
            onError(err) {
              if (generation === streamGeneration && ws.readyState === WebSocket.OPEN)
                ws.send(JSON.stringify({ type: 'error', data: `${targetPod.name}: ${err.message}` }));
            },
          });
          currentStreams.push(logStream);

          const req = await log.log(
            namespace, targetPod.name, targetContainer, logStream,
            { follow: true, tailLines, previous: !!previous }
          );
          if (generation !== streamGeneration || ws.readyState !== WebSocket.OPEN) {
            req.abort();
            logStream.destroy();
            return;
          }
          currentReqs.push(req);
        }
      } catch (err) {
        if (generation !== streamGeneration) return;
        stopStream();
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ type: 'error', data: err.message }));
      }
    }
  });

  ws.on('close', stopStream);
});

// ─── WebSocket – Exec (interactive shell) ────────────────────────────────────

wssExec.on('connection', (ws, request) => {
  let stdin  = null;
  let execWs = null;

  function stopExec() {
    if (stdin)  { try { stdin.destroy();  } catch (_) {} stdin  = null; }
    if (execWs) { try { execWs.close();   } catch (_) {} execWs = null; }
  }

  ws.on('message', async raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }

    if (msg.action === 'stop') { stopExec(); return; }

    // Send stdin data to running shell
    if (msg.action === 'stdin') {
      if (stdin && !stdin.destroyed) stdin.push(msg.data);
      return;
    }

    if (msg.action === 'start') {
      stopExec();
      const { namespace, name: pod, container } = request.consoleSession.session.target;
      try {
        const exec   = new k8s.Exec(request.consoleSession.authority.kubeConfig);
        const stdout = new stream.PassThrough();
        const stderr = new stream.PassThrough();
        stdin = new stream.PassThrough();

        stdout.on('data', chunk => {
          if (ws.readyState === WebSocket.OPEN)
            ws.send(JSON.stringify({ type: 'out', data: chunk.toString('utf-8') }));
        });
        stderr.on('data', chunk => {
          if (ws.readyState === WebSocket.OPEN)
            ws.send(JSON.stringify({ type: 'err', data: chunk.toString('utf-8') }));
        });

        // tty: false — pipe mode, no TTY. Avoids immediate shell exit caused by
        // missing terminal resize when tty:true is used without a real PTY.
        execWs = await exec.exec(
          namespace, pod, container || null, ['/bin/sh'],
          stdout, stderr, stdin, false,
          status => {
            if (ws.readyState === WebSocket.OPEN)
              ws.send(JSON.stringify({ type: 'done', code: status?.status === 'Success' ? 0 : 1 }));
          }
        );

        execWs.on('error', err => {
          if (ws.readyState === WebSocket.OPEN)
            ws.send(JSON.stringify({ type: 'error', data: err.message }));
        });
        execWs.on('close', () => {
          stdin = null; execWs = null;
        });

        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ type: 'connected', pod, container }));
      } catch (err) {
        if (ws.readyState === WebSocket.OPEN)
          ws.send(JSON.stringify({ type: 'error', data: err.message }));
      }
    }
  });

  ws.on('close', stopExec);
});

// ─── WebSocket – Docker exec (#197) ──────────────────────────────────────────
// A shell in a running container of the ticket's Docker host: lib/docker/exec.js.
wssDockerExec.on('connection', (ws, request) => {
  const { session, authority } = request.consoleSession;
  const shell = require('./lib/docker/exec').createDockerShell({
    open: () => require('./routes/docker').openDockerHost(authority.docker.hostId),
    container: session.target.name,
    send: message => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message)); },
  });
  ws.on('message', raw => shell.message(raw));
  ws.on('close', () => shell.close());
});

// ─── WebSocket – Local Shell ──────────────────────────────────────────────────
// Spawns a local shell process (PowerShell on Windows, $SHELL on Unix).
// Security: only accepts connections from localhost.
// Protocol (same JSON envelope as exec WS):
//   client → server:  { action: 'stdin', data: string }
//                     { action: 'stop' }
//                     { action: 'resize', cols: n, rows: n }  (future node-pty)
//   server → client:  { type: 'connected', shell, cwd }
//                     { type: 'out',  data: string }
//                     { type: 'err',  data: string }
//                     { type: 'done', code: number }
//                     { type: 'error', data: string }

const { spawn } = require('child_process');

/** Strip ANSI/VT escape codes from shell output before sending to client */
function stripAnsi(text) {
  return text
    .replace(/\x1b\[[\x30-\x3F]*[\x20-\x2F]*[\x40-\x7E]/g, '') // CSI sequences (colors, cursor, DEC private e.g. ?2004h)
    .replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '')            // OSC sequences (title, etc.)
    .replace(/\x1b[()][A-B0-9]/g, '')                            // charset sequences
    .replace(/\x1b[@-_]/g, '')                                   // 2-byte ESC sequences
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '');              // other ctrl chars except \n \r \t
}

wssShell.on('connection', (ws, req) => {
  // Only allow localhost connections
  const remote = req.socket.remoteAddress;
  const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLocal) {
    ws.close(1008, 'Local connections only');
    return;
  }

  const isWin   = process.platform === 'win32';
  const shell   = isWin ? 'powershell.exe' : (process.env.SHELL || '/bin/bash');
  const args    = isWin ? ['-NoLogo', '-NoProfile'] : [];
  const initCwd = os.homedir();

  // Marker used to extract CWD from shell output without polluting visible output
  const CWD_MARKER = '##KUA_CWD##';
  // Probe injected after every stdin line to detect the new working directory
  const cwdProbe = isWin
    ? `\nWrite-Host "${CWD_MARKER}$($PWD.Path)${CWD_MARKER}"\n`
    : `\necho "${CWD_MARKER}$(pwd)${CWD_MARKER}"\n`;
  // Regex to match the marker line in raw output — uses lazy .*? not a broken char class
  const CWD_RE = new RegExp(`${CWD_MARKER}(.*?)${CWD_MARKER}`);

  let proc = null;
  // Buffer for assembling multi-chunk lines so we can reliably detect the marker
  let outBuf = '';

  function flushBuf(ws) {
    const lines = outBuf.split('\n');
    outBuf = lines.pop(); // keep incomplete last line in buffer
    for (const line of lines) {
      // Suppress any line that contains our marker (the Write-Host echo AND the output line)
      if (line.includes(CWD_MARKER)) {
        const m = line.match(CWD_RE);
        if (m) {
          const cwd = m[1].trim();
          // Only accept real paths — ignore the echoed command line where
          // the match would contain shell syntax like $($PWD.Path)
          const isRealPath = /^([A-Za-z]:[\\\/]|\/)/.test(cwd) && !cwd.includes('$');
          if (isRealPath && ws.readyState === WebSocket.OPEN)
            ws.send(JSON.stringify({ type: 'cwd', path: cwd }));
        }
        // Either way: do NOT forward this line to the client
        continue;
      }
      const clean = stripAnsi(line);
      if (clean && ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: 'out', data: clean }));
    }
  }

  function start() {
    proc = spawn(shell, args, {
      cwd:         initCwd,
      env:         { ...process.env, TERM: 'dumb' },
      shell:       false,
      windowsHide: true,
    });

    if (ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify({ type: 'connected', shell, cwd: initCwd }));

    proc.stdout.on('data', chunk => {
      outBuf += chunk.toString('utf8');
      flushBuf(ws);
    });

    proc.stderr.on('data', chunk => {
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: 'err', data: stripAnsi(chunk.toString('utf8')) }));
    });

    proc.on('error', err => {
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: 'error', data: err.message }));
    });

    proc.on('close', code => {
      proc = null;
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ type: 'done', code: code ?? 0 }));
    });
  }

  start();

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }

    if (msg.action === 'stop') {
      if (proc && !proc.killed) proc.kill();
      return;
    }
    if (msg.action === 'restart') {
      if (proc && !proc.killed) proc.kill();
      setTimeout(start, 200);
      return;
    }
    if (msg.action === 'stdin') {
      if (proc && !proc.killed) {
        try {
          // Write the user's command, then inject the CWD probe so the
          // frontend's file browser stays in sync with the shell's directory.
          // The probe output is intercepted server-side and never shown to the user.
          const data = msg.data.endsWith('\n') ? msg.data : msg.data + '\n';
          proc.stdin.write(data + cwdProbe);
        } catch (_) {}
      }
    }
  });

  ws.on('close', () => {
    if (proc && !proc.killed) proc.kill();
  });
});

// ─── WebSocket – EC2 SSH Shell ────────────────────────────────────────────────
// Protocol (client → server):
//   First message:  { action: 'connect', host, user, keyPath, port? }
//   Then:           { action: 'stdin', data: string }
//                   { action: 'resize', cols, rows }
//                   { action: 'stop' }
// Protocol (server → client):
//   { type: 'connected', host, user }
//   { type: 'out',  data: string }
//   { type: 'err',  data: string }
//   { type: 'done', code: number }
//   { type: 'error', data: string }

wssEc2Shell.on('connection', (ws, req) => {
  const remote = req.socket.remoteAddress;
  const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLocal) {
    ws.close(1008, 'Local connections only');
    return;
  }

  let sshConn   = null;
  let sshStream = null;

  function send(obj) {
    if (ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify(obj));
  }

  function cleanup() {
    if (sshStream) { try { sshStream.end(); } catch (_) {} sshStream = null; }
    if (sshConn)   { try { sshConn.end();    } catch (_) {} sshConn   = null; }
  }

  ws.on('message', rawMsg => {
    let msg;
    try { msg = JSON.parse(rawMsg); } catch (_) { return; }

    if (msg.action === 'connect') {
      const { Client } = require('ssh2');
      const { host, user, port = 22 } = req.consoleSession.session.target;

      cleanup();
      sshConn = new Client();

      sshConn.on('ready', () => {
        sshConn.shell({ term: 'dumb', cols: 220, rows: 50 }, (err, stream) => {
          if (err) {
            send({ type: 'error', data: 'SSH shell failed' });
            cleanup();
            return;
          }
          sshStream = stream;
          send({ type: 'connected', host, user });

          stream.on('data', chunk => {
            send({ type: 'out', data: stripAnsi(chunk.toString('utf8')) });
          });

          stream.stderr.on('data', chunk => {
            send({ type: 'err', data: stripAnsi(chunk.toString('utf8')) });
          });

          stream.on('close', (code) => {
            send({ type: 'done', code: code ?? 0 });
            cleanup();
          });
        });
      });

      sshConn.on('error', () => {
        send({ type: 'error', data: 'SSH connection failed' });
        cleanup();
      });

      sshConn.on('end', () => {
        if (sshStream) {
          send({ type: 'done', code: 0 });
          cleanup();
        }
      });

      const connectOpts = { host, port, username: user, ...req.consoleSession.authority.ssh };

      try {
        sshConn.connect(connectOpts);
      } catch (_) {
        send({ type: 'error', data: 'Invalid SSH connection credentials' });
        cleanup();
      }
      return;
    }

    if (msg.action === 'stdin' && sshStream) {
      try { sshStream.write(msg.data); } catch (_) {}
      return;
    }

    if (msg.action === 'resize' && sshStream) {
      try { sshStream.setWindow(msg.rows || 50, msg.cols || 220, 0, 0); } catch (_) {}
      return;
    }

    if (msg.action === 'stop') {
      cleanup();
      send({ type: 'done', code: 0 });
    }
  });

  ws.on('close', () => { cleanup(); });
});

// ─── WebSocket – GCP VM SSH (ephemeral key) ───────────────────────────────────
// Same wire protocol as /ws/ec2-shell, plus { type: 'status', data } progress
// messages. Target (name, zone, addressType) and GCP auth come from the
// validated console session; the key pair is generated per connection (see
// lib/gcpSsh.js) and kept only in this process.

wssGcpSsh.on('connection', (ws, req) => {
  const remote = req.socket.remoteAddress;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
    ws.close(1008, 'Local connections only');
    return;
  }

  let sshConn = null;
  let sshStream = null;
  let closed = false;

  const send = obj => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };
  function cleanup() {
    if (sshStream) { try { sshStream.end(); } catch (_) {} sshStream = null; }
    if (sshConn)   { try { sshConn.end(); } catch (_) {} sshConn = null; }
  }

  // New metadata keys take a few seconds to reach authorized_keys; retry auth.
  function connectWithRetry(opts, attempt = 1) {
    const { Client } = require('ssh2');
    cleanup();
    const conn = new Client();
    sshConn = conn;
    conn.on('ready', () => {
      conn.shell({ term: 'dumb', cols: 220, rows: 50 }, (err, stream) => {
        if (err) { send({ type: 'error', data: 'SSH shell failed' }); cleanup(); return; }
        sshStream = stream;
        send({ type: 'connected', host: opts.host, user: opts.username });
        stream.on('data', chunk => send({ type: 'out', data: stripAnsi(chunk.toString('utf8')) }));
        stream.stderr.on('data', chunk => send({ type: 'err', data: stripAnsi(chunk.toString('utf8')) }));
        stream.on('close', code => { send({ type: 'done', code: code ?? 0 }); cleanup(); });
      });
    });
    conn.on('error', err => {
      if (closed || sshConn !== conn) return;
      const retryable = err.level === 'client-authentication' || /ECONNREFUSED|ETIMEDOUT|ECONNRESET/.test(err.code || err.message || '');
      if (retryable && attempt < 8) {
        send({ type: 'status', data: `Waiting for the VM to accept the key (${attempt}/7)…` });
        setTimeout(() => { if (!closed) connectWithRetry(opts, attempt + 1); }, 3000);
        return;
      }
      send({ type: 'error', data: err.level === 'client-authentication'
        ? `SSH authentication failed for ${opts.username}. Check that the VM allows SSH keys (OS Login permissions or metadata keys).`
        : `SSH connection to ${opts.host}:22 failed (${err.code || err.message}). Check the firewall allows TCP 22 from this machine.` });
      cleanup();
    });
    conn.on('end', () => { if (sshConn === conn && sshStream) { send({ type: 'done', code: 0 }); cleanup(); } });
    conn.connect({ host: opts.host, port: opts.port, username: opts.username, privateKey: opts.privateKey, readyTimeout: 15000 });
  }

  ws.on('message', async rawMsg => {
    let msg;
    try { msg = JSON.parse(rawMsg); } catch (_) { return; }

    if (msg.action === 'connect') {
      const { name, zone, addressType } = req.consoleSession.session.target;
      const authCtx = req.consoleSession.authority.gcp;
      const { gcpFetch } = require('./routes/gcp');
      const { prepareGcpSsh } = require('./lib/gcpSsh');
      const project = req.consoleSession.session.project || authCtx.projectId;
      const fetchJson = (url, method = 'GET', body) => gcpFetch(url, authCtx, method, body);
      const waitZoneOperation = async (opZone, operation) => {
        let op = operation;
        for (let i = 0; i < 20 && op?.status !== 'DONE'; i++) {
          op = await fetchJson(`https://compute.googleapis.com/compute/v1/projects/${project}/zones/${opZone}/operations/${op.name}/wait`, 'POST');
        }
        if (op?.error?.errors?.length) throw new Error(op.error.errors.map(e => e.message).join('; '));
      };
      try {
        send({ type: 'status', data: `Checking your KUA SSH key for ${name}…` });
        const prepared = await prepareGcpSsh({ authCtx, project, zone, name, addressType }, { fetchJson, waitZoneOperation });
        if (closed) return;
        const where = prepared.mode === 'oslogin' ? 'your OS Login profile' : 'the VM metadata';
        const until = new Date(prepared.expiresAt).toLocaleString();
        send({ type: 'status', data: prepared.reused
          ? `Reusing your KUA key already trusted by ${where} (valid until ${until}). Connecting to ${prepared.username}@${prepared.host}…`
          : `KUA key added to ${where} (valid until ${until}). Connecting to ${prepared.username}@${prepared.host}…` });
        gcpRoutes.recordUserAction(req.consoleSession.session.profileId, project, 'gcp-vm', `${zone}/${name}`, name, 'ssh',
          { user: prepared.username, mode: prepared.mode, keyRenewed: !prepared.reused });
        if (!prepared.reused) {
          auditLog.log({
            category: 'gcp', action: 'VM SSH key authorized', resource: `${zone}/${name}`,
            context: req.consoleSession.session.profileId, details: { mode: prepared.mode, user: prepared.username, expiresAt: new Date(prepared.expiresAt).toISOString() },
          });
        }
        connectWithRetry(prepared);
      } catch (err) {
        let text = err.message || 'SSH preparation failed';
        try { text = JSON.parse(text).error?.message || text; } catch (_) {}
        send({ type: 'error', data: text });
      }
      return;
    }
    if (msg.action === 'stdin' && sshStream) { try { sshStream.write(msg.data); } catch (_) {} return; }
    if (msg.action === 'resize' && sshStream) { try { sshStream.setWindow(msg.rows || 50, msg.cols || 220, 0, 0); } catch (_) {} return; }
    if (msg.action === 'stop') { cleanup(); send({ type: 'done', code: 0 }); }
  });

  ws.on('close', () => { closed = true; cleanup(); });
});

// ─── WebSocket – EC2 RDP Canvas ───────────────────────────────────────────────
// Protocol (client → server):
//   { action: 'connect' } — target/credentials come from the validated session.
//   { action: 'mouse', x, y, button, isDown }
//   { action: 'key',   code, isDown, extended? }
//   { action: 'stop' }
// Protocol (server → client):
//   { type: 'connected', width, height }
//   { type: 'bitmap', x, y, w, h, bpp, data: base64 }
//   { type: 'error',  data: string }
//   { type: 'done' }
//
// ⚠  node-rdpjs-2 does NOT support NLA (CredSSP). The Windows instance must
//    allow Classic RDP Security:
//    System Properties → Remote → "Allow connections from computers running
//    any version of Remote Desktop (less secure)"

wssEc2Rdp.on('connection', (ws, req) => {
  const remote = req.socket.remoteAddress;
  const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLocal) { ws.close(1008, 'Local connections only'); return; }

  let rdpClient = null;

  function send(obj) {
    if (ws.readyState === WebSocket.OPEN)
      ws.send(JSON.stringify(obj));
  }

  function cleanup() {
    if (rdpClient) {
      try { rdpClient.close(); } catch (_) {}
      rdpClient = null;
    }
  }

  ws.on('message', rawMsg => {
    let msg;
    try { msg = JSON.parse(rawMsg); } catch (_) { return; }

    // ── Connect ──────────────────────────────────────────────────────────────
    if (msg.action === 'connect') {
      const rdp = require('node-rdpjs-2');
      const {
        host, port = 3389,
        user = 'Administrator', domain = '',
        width = 1280, height = 800,
      } = req.consoleSession.session.target;
      const { password } = req.consoleSession.authority.rdp;

      if (!host)     { send({ type: 'error', data: 'host is required' }); return; }
      if (!password) { send({ type: 'error', data: 'password is required' }); return; }

      cleanup();

      rdpClient = rdp.createClient({
        logLevel:         'ERROR',
        domain,
        userName:         user,
        password,
        enablePerf:       true,
        autoLogin:        true,
        decompress:       true,
        screen:           { width, height },
        locale:           'en',
        enableGlyphCache: true,
      });

      rdpClient.on('connect', () => {
        send({ type: 'connected', width, height });
      });

      rdpClient.on('bitmap', bitmap => {
        send({
          type: 'bitmap',
          ...serializeRdpBitmap(bitmap),
        });
      });

      rdpClient.on('close', () => {
        send({ type: 'done' });
        cleanup();
      });

      rdpClient.on('error', err => {
        send({ type: 'error', data: err.message || String(err) });
        cleanup();
      });

      rdpClient.connect(host, port);
      return;
    }

    // ── Mouse ────────────────────────────────────────────────────────────────
    if (msg.action === 'mouse' && rdpClient) {
      try { rdpClient.sendPointerEvent(msg.x, msg.y, msg.button || 0, !!msg.isDown); } catch (_) {}
      return;
    }

    // ── Keyboard (scan code) ─────────────────────────────────────────────────
    if (msg.action === 'key' && rdpClient) {
      try { rdpClient.sendKeyEventScancode(msg.code, !!msg.isDown); } catch (_) {}
      return;
    }

    // ── Stop ─────────────────────────────────────────────────────────────────
    if (msg.action === 'stop') {
      cleanup();
      send({ type: 'done' });
    }
  });

  ws.on('close', () => { cleanup(); });
});

// ─── WebSocket – AWS SSM Session Manager ───────────────────────────────────────
// Protocol (client → server):
//   First message:  { action: 'connect' }   (profile/instance come from the ticket, never the client)
//   Then:           { action: 'stdin', data: string }
//                   { action: 'stop' }
// Protocol (server → client):
//   { type: 'connected', instanceId }
//   { type: 'out',  data: string }
//   { type: 'err',  data: string }
//   { type: 'done', code: number }
//   { type: 'error', data: string }
//
// The interactive data channel is AWS's proprietary binary WebSocket protocol with no
// public spec and no AWS-SDK-for-JS support — this delegates it to AWS's own
// `session-manager-plugin` binary (the same thing `aws ssm start-session` shells out to),
// see docs/architecture/console-sessions.md.

wssAwsSsm.on('connection', (ws, req) => {
  const remote = req.socket.remoteAddress;
  const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLocal) { ws.close(1008, 'Local connections only'); return; }

  const { createSsmBroker } = require('./lib/awsSsmBroker');
  const broker = createSsmBroker();
  let child = null;
  let client = null;
  let sessionId = null;

  function send(obj) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function cleanup() {
    if (child) { try { child.kill(); } catch (_) {} child = null; }
    const pendingClient = client;
    const pendingSessionId = sessionId;
    client = null;
    sessionId = null;
    if (pendingClient && pendingSessionId) broker.terminateSession(pendingClient, pendingSessionId);
  }

  ws.on('message', async rawMsg => {
    let msg;
    try { msg = JSON.parse(rawMsg); } catch (_) { return; }

    if (msg.action === 'connect') {
      cleanup();
      const { profileId, target } = req.consoleSession.session;
      try {
        const started = await broker.startSession({ profileId, instanceId: target.instanceId });
        client = started.client;
        sessionId = started.response.SessionId;
        child = broker.spawnPlugin(started);
        send({ type: 'connected', instanceId: target.instanceId });

        child.stdout.on('data', chunk => send({ type: 'out', data: stripAnsi(chunk.toString('utf8')) }));
        child.stderr.on('data', chunk => send({ type: 'err', data: stripAnsi(chunk.toString('utf8')) }));
        child.on('exit', code => { send({ type: 'done', code: code ?? 0 }); cleanup(); });
        child.on('error', () => { send({ type: 'error', data: 'session-manager-plugin failed to start' }); cleanup(); });
      } catch (err) {
        const status = err.$metadata?.httpStatusCode;
        send({ type: 'error', data: status === 403 ? 'Access denied for this profile/instance' : 'Unable to start SSM session' });
        cleanup();
      }
      return;
    }

    if (msg.action === 'stdin' && child) {
      try { child.stdin.write(msg.data); } catch (_) {}
      return;
    }

    if (msg.action === 'stop') {
      cleanup();
      send({ type: 'done', code: 0 });
    }
  });

  ws.on('close', () => { cleanup(); });
});

// ─── WebSocket – GCP Cloud Logging tail (Cloud Run) ────────────────────────────
// Protocol (client → server): {action:'start'} | {action:'stop'}   (project/region/
// service come from the ticket-resolved session, never the client message)
// Protocol (server → client): {type:'log', data} | {type:'error', data}
// One-way, follow-mode — same shape as /ws/logs, never sends `done`.

wssGcpLogs.on('connection', (ws, req) => {
  const remote = req.socket.remoteAddress;
  const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLocal) { ws.close(1008, 'Local connections only'); return; }

  const { createGcpLogsBroker } = require('./lib/gcpLogsBroker');
  const broker = createGcpLogsBroker();
  let pollTimer = null;
  let stopped = true;

  function send(obj) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function stopPolling() {
    stopped = true;
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }

  async function poll(sinceTimestamp) {
    if (stopped) return;
    try {
      const { profileId, project, region } = req.consoleSession.session;
      const { name: service } = req.consoleSession.session.target;
      const { entries, nextSince } = await broker.fetchEntries({ profileId, project, region, service, sinceTimestamp });
      for (const entry of entries) send({ type: 'log', data: `[${entry.severity}] ${redactText(entry.message)}` });
      if (!stopped) pollTimer = setTimeout(() => poll(nextSince), 3000);
    } catch (err) {
      send({ type: 'error', data: err.message });
      stopPolling();
    }
  }

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (msg.action === 'start') {
      stopPolling();
      stopped = false;
      poll(new Date().toISOString());
    } else if (msg.action === 'stop') {
      stopPolling();
    }
  });

  ws.on('close', () => stopPolling());
});

// ─── WebSocket – Vercel deployment logs ────────────────────────────────────────
// Protocol (client → server): {action:'start'} | {action:'stop'}   (deployment id
// comes from the ticket-resolved session, never the client message)
// Protocol (server → client): {type:'log', data} | {type:'error', data}
// One-way, follow-mode (wraps the same upstream SSE the existing HTTP proxy uses) —
// same shape as /ws/logs, never sends `done`.

wssVercelLogs.on('connection', (ws, req) => {
  const remote = req.socket.remoteAddress;
  const isLocal = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
  if (!isLocal) { ws.close(1008, 'Local connections only'); return; }

  const { createVercelLogsBroker } = require('./lib/vercelLogsBroker');
  const broker = createVercelLogsBroker();
  let handle = null;

  function send(obj) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }

  function cleanup() {
    if (handle) { try { handle.stop(); } catch (_) {} handle = null; }
  }

  ws.on('message', async raw => {
    let msg;
    try { msg = JSON.parse(raw); } catch (_) { return; }
    if (msg.action === 'start') {
      cleanup();
      try {
        const { profileId } = req.consoleSession.session;
        const { name: deploymentId } = req.consoleSession.session.target;
        handle = await broker.streamDeploymentLogs({ profileId, deploymentId }, {
          onEntry: text => send({ type: 'log', data: redactText(text) }),
          onError: err => send({ type: 'error', data: err.message }),
        });
      } catch (err) {
        send({ type: 'error', data: err.message });
      }
    } else if (msg.action === 'stop') {
      cleanup();
    }
  });

  ws.on('close', () => cleanup());
});

// For any GET that doesn't match an API route or static file, serve index.html
// so the Vue SPA can handle client-side routing.
app.get('/{*path}', rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
}), (req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// ─── Start ────────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 7190;
// Loopback only by default: the API has no authentication and manages
// credentials, clusters and shells. KUA_HOST=0.0.0.0 exposes it on purpose.
const HOST = process.env.KUA_HOST || '127.0.0.1';
server.listen(PORT, HOST, () => {
  console.log(`\n  KuaDashboard running → http://localhost:${PORT}`);
  if (HOST !== '127.0.0.1') console.log(`  Listening on ${HOST}: the API has no authentication, so anyone who reaches this address controls KUA.`);
  console.log(`  Context: ${currentContext}\n`);
  // ~/.kuadashboard/run/kua-<port>.json: how the MCP server finds this KUA without KUA_URL.
  try {
    unregisterInstance = require('./lib/mcp/runtime').registerInstance({
      port: server.address().port,
      version: require('./package.json').version,
      packaged: path.basename(__dirname) === 'app.asar',
    });
    // ~/.kuadashboard/run/mcp-launch.json: how the Claude Code plugin starts this KUA's MCP server (#305).
    const { mcpLaunch } = require('./lib/mcp/launch');
    require('./lib/mcp/runtime').recordLaunch({
      launch: mcpLaunch({ execPath: process.execPath, electron: process.versions.electron, rootDir: __dirname }),
      version: require('./package.json').version,
      packaged: path.basename(__dirname) === 'app.asar',
    });
    // A Claude Code plugin installed from this computer follows this KUA's version (#305).
    const { claudePluginDir, pluginSourceDir, syncClaudePlugin } = require('./lib/mcp/claudePlugin');
    if (fs.existsSync(claudePluginDir())) syncClaudePlugin({ sourceDir: pluginSourceDir(__dirname) });
  } catch (err) { console.warn('[mcp] could not record this instance:', err.message); }
  // Starts after listening: scheduled runs call this KUA on the loopback address.
  advisorScheduler.start({ task: advisorTask });
});
if (otlpTlsServer) {
  const otlpTlsPort = Number(process.env.KUA_OTLP_TLS_PORT || 7443);
  const otlpTlsHost = process.env.KUA_OTLP_TLS_HOST || '127.0.0.1';
  if (!Number.isInteger(otlpTlsPort) || otlpTlsPort < 1 || otlpTlsPort > 65535) {
    throw new Error('KUA_OTLP_TLS_PORT must be an integer between 1 and 65535');
  }
  otlpTlsServer.listen(otlpTlsPort, otlpTlsHost, () => {
    console.log(`[otlp] Remote ingestion listener → https://${otlpTlsHost}:${otlpTlsPort}/api/observability/otlp (agent ingestion and heartbeat only)`);
  });
}

let unregisterInstance = () => {};
process.on('exit', () => unregisterInstance());

let shuttingDown = false;

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(apmCleanupInterval);
  clearInterval(otlpCleanupInterval);
  apmScheduler.stop();
  require('./lib/logAutoRefresh').getAutoRefresh().stop();
  logCacheBudgetWatcher.stop();
  require('./lib/account/account').getAccount().stopAutoRefresh();
  syncEngine.stop();
  clearTimeout(teamSyncOffset);
  teamEngine.stop();
  gcpRoutes.stopStatePoller();
  advisorScheduler.stop();
  clearTimeout(teamAdvisorFirst);
  clearInterval(teamAdvisorTimer);
  console.log(`[server] ${signal} received, shutting down`);

  const forceExit = setTimeout(() => {
    otlpGatewayStore.close();
    closeApmDatabase();
    closeArchitectureDatabase();
    process.exit(1);
  }, 5000);
  forceExit.unref();

  Promise.resolve(otelRuntime.shutdown()).catch(error => {
    console.warn('[otel] Could not flush spans during shutdown:', error.message);
  }).then(() => server.close(() => {
    const finishShutdown = () => {
      clearTimeout(forceExit);
      otlpGatewayStore.close();
      closeApmDatabase();
      closeArchitectureDatabase();
      process.exit(0);
    };
    if (otlpTlsServer?.listening) otlpTlsServer.close(finishShutdown);
    else finishShutdown();
  }));
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
