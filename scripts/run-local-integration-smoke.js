'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');
const { OtlpGatewayStore } = require('../lib/apm/otlpGateway');
const { ArchitectureDatabase } = require('../lib/architecture/database');

async function run(directory) {
  const root = path.resolve(__dirname, '..');
  for (const file of ['.env', 'config/runtime.env']) {
    const filePath = path.join(root, file);
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8').split(/\r?\n/).some(line => line.trim() && !line.trim().startsWith('#'))) {
      throw new Error(`Isolated smoke requires a clean worktree without assignments in ${file}`);
    }
  }
  const home = path.join(directory, 'home');
  const data = path.join(directory, 'data');
  const run = path.join(directory, 'run');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.mkdirSync(data, { mode: 0o700 });
  fs.mkdirSync(run, { mode: 0o700 });
  const store = new OtlpGatewayStore({ filePath: path.join(data, 'apm-otlp.sqlite3') });
  let agent;
  try {
    const issued = store.issueEnrollmentToken();
    agent = store.enroll({ contractVersion: 1, name: 'Isolated smoke', agentVersion: '2.1-test', capabilities: ['traces', 'metrics'] }, issued.token);
  } finally { store.close(); }
  const architecture = new ArchitectureDatabase({ filePath: path.join(data, 'architecture.sqlite3') });
  let project;
  try {
    project = architecture.createProject({ profileId: 'smoke-local', name: 'Isolated integration' });
    const graph = architecture.getGraph(project.id);
    architecture.saveGraph(project.id, { ...graph.document, nodes: [
      { id: 'web', name: 'smoke-web', provider: 'generic', resourceType: 'service' },
      { id: 'api', name: 'smoke-api', provider: 'generic', resourceType: 'service' },
    ], edges: [
      { id: 'web-api', sourceNodeId: 'web', targetNodeId: 'api', relationType: 'calls', status: 'manual' },
    ] }, { expectedRevision: graph.revision });
  } finally { architecture.close(); }

  // An allowlisted environment and an empty HOME avoid real profiles, CLI credentials and keyrings.
  const env = {
    PATH: process.env.PATH,
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, XDG_DATA_HOME: home,
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(directory, 'no-session-bus')}`,
    KUA_DATA_DIR: data, KUA_RUN_DIR: run, KUBECONFIG: path.join(home, 'no-kubeconfig'),
    KUA_CONTROL_PLANE_URL: 'http://127.0.0.1:1',
    KUA_READ_ONLY: '1', KUA_HOST: '127.0.0.1', PORT: '0',
    KUADASHBOARD_STORE: 'file', AWS_EC2_METADATA_DISABLED: 'true',
    KUA_OTEL_ENABLED: '1', KUA_OTEL_AGENT_TOKEN: agent.token,
    KUA_OTEL_SERVICE_NAME: 'smoke-api', KUA_OTEL_SAMPLE_RATIO: '1',
    KUA_OTEL_BROWSER_ENABLED: '1', KUA_OTEL_BROWSER_SERVICE_NAME: 'smoke-web',
    KUA_OTEL_BROWSER_SAMPLE_RATIO: '1',
  };
  // Discover an ephemeral port before restarting with a self-targeted exporter.
  const child = spawn(process.execPath, ['server.js'], { cwd: root, env: { ...env, KUA_OTEL_ENABLED: '0' }, stdio: 'ignore' });
  let exited = once(child, 'exit');
  let active = child;
  async function stop() {
    if (active.exitCode !== null || active.signalCode !== null) return;
    active.kill('SIGTERM');
    let timer;
    try {
      await Promise.race([exited, new Promise((_, reject) => {
        timer = setTimeout(() => { active.kill('SIGKILL'); reject(new Error('Integration server shutdown timed out')); }, 10_000);
      })]);
    } finally { clearTimeout(timer); }
  }
  async function ready() {
    for (let attempt = 0; attempt < 120; attempt += 1) {
      if (active.exitCode !== null || active.signalCode !== null) throw new Error('Integration server exited before readiness');
      const file = fs.readdirSync(run).find(name => /^kua-\d+\.json$/.test(name));
      if (file) {
        const record = JSON.parse(fs.readFileSync(path.join(run, file), 'utf8'));
        const base = `http://127.0.0.1:${record.port}`;
        const response = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(2000) });
        if (response.ok) return base;
      }
      await delay(100);
    }
    throw new Error('Integration server readiness timed out');
  }
  try {
    const first = await ready();
    const port = new URL(first).port;
    await stop();
    active = spawn(process.execPath, ['server.js'], {
      cwd: root, env: { ...env, PORT: port, KUA_OTEL_ENDPOINT: `${first}/api/observability/otlp` }, stdio: 'ignore',
    });
    exited = once(active, 'exit');
    const base = await ready();
    async function request(url, options = {}) {
      return fetch(`${base}${url}`, { ...options, signal: AbortSignal.timeout(5000) });
    }
    assert.equal((await request('/')).status, 200);
    assert.deepEqual(await (await request('/api/system/read-only')).json(), { enabled: true, forced: true });
    const profiles = await (await request('/api/cloud/envs/profiles')).json();
    assert.deepEqual(profiles, [], 'isolated smoke must not discover real profiles');
    const traceId = randomBytes(16).toString('hex');
    const browserSpanId = randomBytes(8).toString('hex');
    const now = BigInt(Date.now()) * 1_000_000n;
    const browser = await request('/api/observability/otlp/browser/v1/traces', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base, 'Sec-Fetch-Site': 'same-origin' },
      body: JSON.stringify({ resourceSpans: [{
        resource: { attributes: [{ key: 'service.name', value: { stringValue: 'smoke-web' } }] },
        scopeSpans: [{ spans: [{ traceId, spanId: browserSpanId, name: 'GET', kind: 3,
          startTimeUnixNano: String(now), endTimeUnixNano: String(now + 1_000_000n) }] }],
      }] }),
    });
    assert.equal(browser.status, 200);
    const app = await request('/api/kua-apps/applications', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', traceparent: `00-${traceId}-${browserSpanId}-01` },
      body: JSON.stringify({ name: 'Smoke application' }),
    });
    assert.equal(app.status, 201);
    let trace;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await request(`/api/observability/otlp/traces/${traceId}/architecture?projectId=${project.id}`, { headers: { 'X-Profile-Id': 'smoke-local' } });
      assert.equal(response.status, 200);
      trace = await response.json();
      if (trace.spans.some(span => span.serviceName === 'smoke-api' && span.databaseTarget?.system === 'sqlite')) break;
      await delay(100);
    }
    const browserSpan = trace.spans.find(span => span.spanId === browserSpanId);
    assert.equal(browserSpan?.serviceName, 'smoke-web');
    assert.equal(browserSpan.architecture.node.id, 'web');
    const serverSpan = trace.spans.find(span => span.parentSpanId === browserSpanId && span.kind === 2);
    assert.equal(serverSpan?.serviceName, 'smoke-api', 'Node must preserve the incoming W3C parent');
    assert.equal(serverSpan.architecture.node.id, 'api');
    const sqliteSpans = trace.spans.filter(span => span.databaseTarget?.system === 'sqlite');
    assert.ok(sqliteSpans.length > 0, 'the real request must produce SQLite client spans');
    const spansById = new Map(trace.spans.map(span => [span.spanId, span]));
    for (const sqlite of sqliteSpans) {
      let ancestor = sqlite;
      const visited = new Set();
      while (ancestor && ancestor.spanId !== serverSpan.spanId && !visited.has(ancestor.spanId)) {
        visited.add(ancestor.spanId);
        ancestor = spansById.get(ancestor.parentSpanId);
      }
      assert.equal(ancestor?.spanId, serverSpan.spanId, 'SQLite must be a descendant of the real HTTP server span');
    }
    assert.equal(trace.coverage, 'partial', 'client-only SQLite evidence must not imply a database server span');
    assert.ok(!JSON.stringify(trace).includes(agent.token), 'trace output must not expose the agent token');
    const revoke = await request(`/api/observability/otlp/agents/${agent.agentId}`, { method: 'DELETE' });
    assert.equal(revoke.status, 200);
    const denied = await request('/api/observability/otlp/v1/metrics', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${agent.token}` },
      body: JSON.stringify({ resourceMetrics: [] }),
    });
    assert.equal(denied.status, 401);
    // The fallback that reads index.html is rate limited; no cloud route is exercised.
    let limited = false;
    for (let index = 0; index < 302; index += 1) {
      const response = await request('/smoke-spa-fallback');
      await response.arrayBuffer();
      if (response.status === 429) { limited = true; break; }
      assert.equal(response.status, 200);
    }
    assert.equal(limited, true);
    assert.equal((await request('/api/health')).status, 200, 'SPA throttling must not block API health');
    console.log('PASS: isolated UI/API, forced read-only, empty profiles, browser-relay -> instrumented Node -> SQLite trace, agent revocation, SPA rate limit.');
    console.log('Browser span is a relay fixture; no real browser automation or cloud/OAuth connection is claimed.');
  } finally {
    await stop();
  }
}

async function main() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-integration-'));
  try { await run(directory); }
  finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
