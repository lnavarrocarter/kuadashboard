'use strict';

// End-to-end trace test for #414. A real headless browser loads a page
// instrumented with the OpenTelemetry web SDK; its fetch calls go through a
// Node.js frontend to a Node.js API and service (official Node.js
// auto-instrumentation), optionally to PostgreSQL and through a RabbitMQ queue
// to a worker. Every service exports to the host agent's local relay; browser
// spans go through the frontend to the relay's browser route. The test then
// projects the trace onto an Architecture graph and checks propagation,
// partial coverage, load balancer evidence, redaction, sampling, isolation
// and removal.
//
// KUA_HOST_AGENT_BIN    absolute path of the built agent (required)
// CHROME_BIN            Chrome/Chromium (default: first found on PATH)
// KUA_SMOKE_PG_URL      postgres://user:password@host:port/db   (optional)
// KUA_SMOKE_AMQP_URL    amqp://user:password@host:port          (optional)
// KUA_SMOKE_MYSQL_URL   mysql://user:password@host:port/db      (optional; a host name other than PostgreSQL's)
// Needs network access to the npm registry.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const { OtlpGatewayStore, createOtlpGatewayRouter } = require('../lib/apm/otlpGateway');
const { projectTraceToArchitecture } = require('../lib/apm/traceProjection');
const { ApmDatabase } = require('../lib/apm/database');
const { createDependencyMapService } = require('../lib/apm/dependencyMapService');

const execute = promisify(execFile);
const children = [];
const SECRET = 'card-4111-1111-secret';

// Two projects, as in a real deployment: the Node.js services and the browser
// bundle (the web SDK pins an older @opentelemetry/api peer than the Node one).
const NODE_PACKAGES = ['@opentelemetry/auto-instrumentations-node@0.83.1', '@opentelemetry/api@1.10.0', 'pg@8.23.1', 'amqplib@2.4.0', 'mysql2@3.26.1'];
const WEB_PACKAGES = ['esbuild@0.28.2', '@opentelemetry/api@1.9.1', '@opentelemetry/sdk-trace-web@2.12.0', '@opentelemetry/exporter-trace-otlp-http@0.223.0',
  '@opentelemetry/instrumentation@0.223.0', '@opentelemetry/instrumentation-fetch@0.223.0', '@opentelemetry/resources@2.12.0', '@opentelemetry/core@2.12.0'];

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function start(command, args, env, name, cwd) {
  const child = spawn(command, args, { cwd, env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  const keep = chunk => { output = (output + chunk).slice(-3000); };
  child.stdout.on('data', keep);
  child.stderr.on('data', keep);
  child.logs = () => output;
  child.label = name;
  children.push(child);
  return child;
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(8000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

async function until(predicate, message, seconds = 60) {
  for (let i = 0; i < seconds * 4; i += 1) {
    if (await predicate()) return;
    await delay(250);
  }
  throw new Error(typeof message === 'function' ? message() : message);
}

function get(url) {
  return new Promise(resolve => {
    const req = http.get(url, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve(0));
  });
}

async function portOpen(port) {
  return new Promise(resolve => {
    const socket = net.connect(port, '127.0.0.1', () => { socket.destroy(); resolve(true); });
    socket.on('error', () => resolve(false));
  });
}

function findChrome() {
  if (process.env.CHROME_BIN) return process.env.CHROME_BIN;
  for (const name of ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser']) {
    try { return execFileSync('which', [name], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* next */ }
  }
  throw new Error('No Chrome/Chromium found; set CHROME_BIN');
}

// Drives headless Chrome over the DevTools protocol (no extra dependency).
async function runBrowser(chrome, url, dir) {
  const port = await freePort();
  const browser = start(chrome, ['--headless=new', '--no-sandbox', '--disable-gpu', '--no-first-run', `--user-data-dir=${path.join(dir, 'chrome')}`,
    `--remote-debugging-port=${port}`, 'about:blank'], {}, 'chrome');
  let target;
  await until(async () => {
    try { target = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find(item => item.type === 'page'); } catch { /* starting */ }
    return Boolean(target);
  }, 'Chrome did not start');
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  let id = 0;
  const pending = new Map();
  ws.onmessage = event => {
    const message = JSON.parse(event.data);
    if (message.id && pending.has(message.id)) { pending.get(message.id)(message); pending.delete(message.id); }
  };
  const send = (method, params = {}) => new Promise(resolve => { id += 1; pending.set(id, resolve); ws.send(JSON.stringify({ id, method, params })); });
  await send('Page.navigate', { url });
  await until(async () => (await send('Runtime.evaluate', { expression: 'window.__kuaDone === true', returnByValue: true })).result?.result?.value === true,
    `The page did not finish. Chrome: ${browser.logs()}`, 45);
  const results = (await send('Runtime.evaluate', { expression: 'JSON.stringify(window.__kuaResults)', returnByValue: true })).result.result.value;
  ws.close();
  await stop(browser);
  return JSON.parse(results);
}

function envLines(text) {
  return Object.fromEntries(text.trim().split('\n').map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

async function main() {
  const binary = process.env.KUA_HOST_AGENT_BIN;
  assert.ok(binary && path.isAbsolute(binary), 'KUA_HOST_AGENT_BIN must identify the built agent by absolute path');
  const chrome = findChrome();
  const pgUrl = process.env.KUA_SMOKE_PG_URL || '';
  const amqpUrl = process.env.KUA_SMOKE_AMQP_URL || '';
  const mysqlUrl = process.env.KUA_SMOKE_MYSQL_URL || '';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-e2e-'));
  const store = new OtlpGatewayStore({ filePath: ':memory:' });
  const app = express();
  // Every refused ingestion, to explain a missing span when a check fails.
  const refused = [];
  app.use((req, res, next) => {
    const json = res.json.bind(res);
    res.json = body => { if (res.statusCode >= 400 && refused.length < 20) refused.push([req.path, res.statusCode, body?.code || body?.error]); return json(body); };
    next();
  });
  app.use('/api/observability/otlp', createOtlpGatewayRouter({ store }));
  const gateway = http.createServer(app);
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  try {
    // Application packages and the browser bundle.
    const web = path.join(dir, 'web');
    fs.mkdirSync(web);
    for (const [cwd, packages] of [[dir, NODE_PACKAGES], [web, WEB_PACKAGES]]) {
      fs.writeFileSync(path.join(cwd, 'package.json'), '{"private":true}');
      await execute('npm', ['install', '--no-audit', '--no-fund', '--silent', ...packages], { cwd, timeout: 600_000 });
    }
    fs.writeFileSync(path.join(web, 'page.js'), `
import { WebTracerProvider, BatchSpanProcessor } from '@opentelemetry/sdk-trace-web'
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http'
import { registerInstrumentations } from '@opentelemetry/instrumentation'
import { FetchInstrumentation } from '@opentelemetry/instrumentation-fetch'
import { resourceFromAttributes } from '@opentelemetry/resources'
const provider = new WebTracerProvider({
  resource: resourceFromAttributes({ 'service.name': 'shop-web', 'cloud.resource_id': 'arn:aws:lambda:us-east-1:1:function:payments' }),
  spanProcessors: [new BatchSpanProcessor(new OTLPTraceExporter({ url: '/otel/v1/traces' }), { scheduledDelayMillis: 200 })],
})
provider.register()
registerInstrumentations({ instrumentations: [new FetchInstrumentation({ ignoreUrls: [/\\/otel\\//] })] })
;(async () => {
  const results = []
  for (const route of ['/api/order?card=${SECRET}', '/api/order?fail=1']) results.push((await fetch(route)).status)
  // The fetch instrumentation ends its spans shortly after the response (resource timing).
  await new Promise(resolve => setTimeout(resolve, 1500))
  await provider.forceFlush()
  window.__kuaResults = results
  window.__kuaDone = true
})()
`);
    await execute(path.join(web, 'node_modules', '.bin', 'esbuild'), ['page.js', '--bundle', '--format=iife', `--outfile=${path.join(dir, 'bundle.js')}`, '--log-level=error'], { cwd: web });

    // Agent with the relay and its browser route.
    const relayPort = await freePort();
    const state = path.join(dir, 'state');
    fs.mkdirSync(state, { mode: 0o700 });
    const config = path.join(dir, 'config.json');
    fs.writeFileSync(config, JSON.stringify({
      endpoint: `http://127.0.0.1:${gateway.address().port}/api/observability/otlp`, name: 'Shop host', intervalSeconds: 10,
      integrations: { otlpRelay: { enabled: true, port: relayPort, browser: { enabled: true, services: ['shop-web'], spansPerMinute: 600 } } },
    }), { mode: 0o600 });
    const token = path.join(dir, 'token');
    fs.writeFileSync(token, store.issueEnrollmentToken().token, { mode: 0o600 });
    await execute(binary, ['enroll', '-config', config, '-state-dir', state, '-token-file', token]);
    fs.unlinkSync(token);
    const identity = JSON.parse(fs.readFileSync(path.join(state, 'identity.json'), 'utf8'));
    start(binary, ['run', '-config', config, '-state-dir', state], {}, 'agent');
    await until(() => portOpen(relayPort), 'The relay never listened');

    // Services, each instrumented only through `kua-host instrument node -env`.
    const ports = { frontend: await freePort(), api: await freePort(), service: await freePort() };
    const envFor = async service => ({ ...envLines((await execute(binary, ['instrument', 'node', '-service', service, '-port', String(relayPort), '-env'])).stdout),
      OTEL_BSP_SCHEDULE_DELAY: '300', PG_URL: pgUrl, AMQP_URL: amqpUrl, MYSQL_URL: mysqlUrl, PORTS: JSON.stringify(ports), RELAY_PORT: String(relayPort), APP_DIR: dir });
    fs.writeFileSync(path.join(dir, 'frontend.js'), `
const http = require('node:http'), fs = require('node:fs'), path = require('node:path')
const ports = JSON.parse(process.env.PORTS)
const forward = (req, res, port, target) => {
  const upstream = http.request({ host: '127.0.0.1', port, method: req.method, path: target, headers: req.headers }, r => { res.writeHead(r.statusCode, r.headers); r.pipe(res) })
  upstream.on('error', () => { res.writeHead(502); res.end() })
  req.pipe(upstream)
}
http.createServer((req, res) => {
  if (req.url === '/') { res.setHeader('content-type', 'text/html'); return res.end('<html><body><script src="/bundle.js"></script></body></html>') }
  if (req.url === '/bundle.js') { res.setHeader('content-type', 'text/javascript'); return res.end(fs.readFileSync(path.join(process.env.APP_DIR, 'bundle.js'))) }
  // Browser spans: proxied to the agent relay's browser route on this host.
  if (req.method === 'POST' && req.url === '/otel/v1/traces') return forward(req, res, Number(process.env.RELAY_PORT), '/browser/v1/traces')
  if (req.url.startsWith('/api/')) return forward(req, res, ports.api, req.url)
  res.writeHead(404); res.end()
}).listen(ports.frontend, '127.0.0.1')
`);
    fs.writeFileSync(path.join(dir, 'api.js'), `
const http = require('node:http')
const ports = JSON.parse(process.env.PORTS)
http.createServer((req, res) => {
  const fail = req.url.includes('fail=1')
  http.get({ host: '127.0.0.1', port: ports.service, path: fail ? '/charge?fail=1' : '/charge' }, r => { r.resume(); res.writeHead(r.statusCode); res.end() })
    .on('error', () => { res.writeHead(502); res.end() })
}).listen(ports.api, '127.0.0.1')
`);
    fs.writeFileSync(path.join(dir, 'service.js'), `
const http = require('node:http')
const ports = JSON.parse(process.env.PORTS)
const pool = process.env.PG_URL ? new (require('pg').Pool)({ connectionString: process.env.PG_URL }) : null
const mysql = process.env.MYSQL_URL ? require('mysql2/promise').createPool(process.env.MYSQL_URL) : null
let channel = null
if (process.env.AMQP_URL) require('amqplib').connect(process.env.AMQP_URL).then(async c => { channel = await c.createChannel(); await channel.assertQueue('orders') })
http.createServer(async (req, res) => {
  try {
    if (req.url.includes('fail=1')) throw new Error('payment declined')
    // A parameter value that must never reach KUA.
    if (pool) await pool.query('SELECT $1::text AS card', ['${SECRET}'])
    if (mysql) await mysql.query('SELECT ? AS card', ['${SECRET}'])
    if (channel) channel.sendToQueue('orders', Buffer.from('order-1'))
    res.writeHead(200); res.end('ok')
  } catch (error) { res.writeHead(500); res.end() }
}).listen(ports.service, '127.0.0.1')
`);
    fs.writeFileSync(path.join(dir, 'worker.js'), `
require('amqplib').connect(process.env.AMQP_URL).then(async c => {
  const channel = await c.createChannel()
  await channel.assertQueue('orders')
  channel.consume('orders', message => channel.ack(message))
})
`);
    const services = [['frontend.js', 'shop-frontend'], ['api.js', 'shop-api'], ['service.js', 'shop-service'], ...(amqpUrl ? [['worker.js', 'shop-worker']] : [])];
    const running = [];
    for (const [file, name] of services) running.push(start(process.execPath, [file], await envFor(name), name, dir));
    for (const port of Object.values(ports)) await until(() => portOpen(port), `A service did not start: ${running.map(c => c.logs()).join('\n')}`);
    await delay(amqpUrl ? 2000 : 500);

    const statuses = await runBrowser(chrome, `http://127.0.0.1:${ports.frontend}/`, dir);
    assert.deepEqual(statuses, [200, 500]);

    const spans = () => store.db.prepare(`SELECT trace_id AS traceId, span_id AS spanId, parent_span_id AS parentSpanId, service_name AS service,
      span_name AS name, span_kind AS kind, status_code AS status, resource_json AS resource, attributes_json AS attributes FROM otlp_spans`).all();
    // Two browser fetches: the order one reaches the service, the failing one stops at
    // the API. Rows come back in no particular order, so pick by what the trace holds.
    const browserSpan = () => {
      const all = spans();
      const reached = new Set(all.filter(s => s.service === 'shop-service').map(s => s.traceId));
      return all.find(s => s.service === 'shop-web' && s.kind === 3 && s.name.includes('GET') && reached.has(s.traceId));
    };
    await until(() => browserSpan(),
      () => `The browser trace did not reach the service. Traces: ${JSON.stringify(Object.entries(spans().reduce((acc, s) => { (acc[s.traceId.slice(0, 8)] ||= []).push(`${s.service}:${s.kind}:${s.name}${s.parentSpanId ? '' : ':root'}`); return acc }, {})))}; gateway refused: ${JSON.stringify(refused)}; relay: ${JSON.stringify(store.queryMetrics({ agentId: identity.agentId, service: 'kua-host' }).filter(p => p.metricName === 'kua.relay.spans' || p.metricName === 'kua.integration.status').slice(0, 6).map(p => [p.metricName, p.attributes.point, p.value]))}`);
    // Wait for the slowest exporters (database and queue spans).
    await delay(2500);
    const ok = browserSpan();
    const trace = spans().filter(s => s.traceId === ok.traceId);
    const serviceOf = service => trace.filter(s => s.service === service);

    // Propagation: browser fetch -> frontend -> api -> service, one trace.
    const frontendServer = serviceOf('shop-frontend').find(s => s.kind === 2);
    assert.ok(frontendServer && frontendServer.parentSpanId === ok.spanId, 'The frontend server span does not continue the browser fetch span');
    for (const service of ['shop-api', 'shop-service']) assert.ok(serviceOf(service).some(s => s.kind === 2), `${service} server span missing from the trace`);
    // Errors: the failing request is an error in the service.
    const failTrace = spans().filter(s => s.traceId !== ok.traceId && s.service === 'shop-service' && s.kind === 2);
    assert.ok(failTrace.some(s => s.status === 2), 'The failing request is not an error span');

    // Isolation and redaction: the browser cannot claim an identity; no secrets or SQL text are stored.
    assert.ok(!('cloud.resource_id' in JSON.parse(ok.resource)) && !('host.id' in JSON.parse(ok.resource)), 'The browser resource kept an identity claim');
    assert.equal(JSON.parse(frontendServer.resource)['host.id'], identity.hostId, 'Server spans are not associated with the agent host');
    const everything = JSON.stringify(spans());
    assert.ok(!everything.includes(SECRET), 'A request or query value reached KUA');
    assert.ok(!/SELECT \$1|SELECT \? AS card/.test(everything), 'SQL text reached KUA');

    let dbSpan = null;
    if (pgUrl) {
      dbSpan = serviceOf('shop-service').find(s => s.kind === 3 && JSON.parse(s.attributes)['db.system.name'] === 'postgresql');
      assert.ok(dbSpan, `No PostgreSQL client span in the trace: ${JSON.stringify(serviceOf('shop-service').map(s => [s.name, s.kind]))}`);
    }
    let mysqlSpan = null;
    if (mysqlUrl) {
      mysqlSpan = serviceOf('shop-service').find(s => s.kind === 3 && ['mysql', 'mariadb'].includes(JSON.parse(s.attributes)['db.system.name']));
      assert.ok(mysqlSpan, `No MySQL client span in the trace: ${JSON.stringify(serviceOf('shop-service').map(s => [s.name, s.kind]))}`);
    }
    let consumer = null;
    if (amqpUrl) {
      const producer = serviceOf('shop-service').find(s => s.kind === 4);
      await until(() => spans().some(s => s.service === 'shop-worker' && s.kind === 5 && s.traceId === ok.traceId), 'The consumer span is not in the producer trace');
      consumer = spans().find(s => s.service === 'shop-worker' && s.kind === 5 && s.traceId === ok.traceId);
      assert.ok(producer && consumer.parentSpanId === producer.spanId, 'The consumer does not continue the producer span');
    }

    // Projection onto Architecture: a load balancer between browser and
    // frontend, a queue between service and worker, the database by address.
    const dbHost = pgUrl ? new URL(pgUrl).hostname : 'db.local';
    // Every service here listens on 127.0.0.1: a database on that same address would
    // also match the browser's calls to the frontend by peer address.
    assert.notEqual(dbHost, '127.0.0.1', 'Use a PostgreSQL host name other than 127.0.0.1 (for example localhost)');
    const nodes = [
      { id: 'web', name: 'shop-web' }, { id: 'lb', name: 'shop-alb', resourceType: 'aws-alb' }, { id: 'frontend', name: 'shop-frontend' },
      { id: 'api', name: 'shop-api' }, { id: 'service', name: 'shop-service' }, { id: 'queue', name: 'orders', resourceType: 'rabbitmq-queue' },
      { id: 'worker', name: 'shop-worker' }, { id: 'db', name: 'orders-db', resourceType: 'postgresql', address: dbHost },
      ...(mysqlUrl ? [{ id: 'mydb', name: 'catalog-db', resourceType: 'mysql', address: new URL(mysqlUrl).hostname }] : []),
    ];
    const edge = (id, sourceNodeId, targetNodeId) => ({ id, sourceNodeId, targetNodeId, status: 'confirmed', relationType: 'routes_to' });
    const graph = { document: { nodes, edges: [edge('e1', 'web', 'lb'), edge('e2', 'lb', 'frontend'), edge('e3', 'frontend', 'api'),
      edge('e4', 'api', 'service'), edge('e5', 'service', 'queue'), edge('e6', 'queue', 'worker'), edge('e7', 'service', 'db'), ...(mysqlUrl ? [edge('e8', 'service', 'mydb')] : [])] } };
    const projection = projectTraceToArchitecture(store.getTrace(ok.traceId), { id: 'p', name: 'shop', profileId: 'local' }, graph);
    const byId = new Map(projection.spans.map(s => [s.spanId, s]));
    const browserSegment = projection.segments.find(s => byId.get(s.fromSpanId)?.serviceName === 'shop-web' && byId.get(s.toSpanId)?.serviceName === 'shop-frontend');
    assert.equal(browserSegment.status, 'partial', 'The load balancer hop must be inventory evidence, not an observed span');
    assert.deepEqual(browserSegment.inventoryNodes.map(n => n.id), ['lb']);
    assert.ok(browserSegment.inventoryEdges.every(e => e.observedSpan === false));
    const apiSegment = projection.segments.find(s => byId.get(s.fromSpanId)?.serviceName === 'shop-api' && byId.get(s.toSpanId)?.serviceName === 'shop-service');
    assert.equal(apiSegment?.status, 'observed', 'A directly traced hop must be observed');
    assert.equal(projection.coverage, 'partial', 'A trace with unobserved hops must never be reported as complete');
    if (dbSpan) {
      const target = byId.get(dbSpan.spanId).databaseTarget;
      assert.equal(target.status, 'matched');
      assert.equal(target.node.id, 'db');
      assert.ok(projection.gaps.some(g => g.reason === 'database_server_span_unobserved'), 'The database server side must stay unobserved');
    }
    if (mysqlSpan) {
      const target = byId.get(mysqlSpan.spanId).databaseTarget;
      assert.deepEqual([target.status, target.node.id], ['matched', 'mydb'], 'A MySQL client span links to its database by address');
    }
    if (consumer) {
      const queueSegment = projection.segments.find(s => s.toSpanId === consumer.spanId);
      assert.equal(queueSegment.status, 'partial');
      assert.deepEqual(queueSegment.inventoryNodes.map(n => n.id), ['queue']);
    }
    // An unmapped hop stays partial, never an invented chain.
    const withoutApi = { document: { nodes: nodes.filter(n => n.id !== 'api'), edges: graph.document.edges } };
    const gap = projectTraceToArchitecture(store.getTrace(ok.traceId), { id: 'p', name: 'shop', profileId: 'local' }, withoutApi);
    assert.ok(gap.gaps.some(g => g.reason === 'child_resource_unmapped' || g.reason === 'parent_resource_unmapped'));
    assert.equal(gap.coverage, 'partial');

    // Dependency map (#379): the stored map of an application bound to this
    // agent, built from the same traces, with evidence and an explained confidence.
    const apmDatabase = new ApmDatabase({ filePath: ':memory:' });
    try {
      const application = apmDatabase.createApplication({ profileId: 'local', region: 'local', name: 'shop' });
      apmDatabase.updateArchitectureProjectLink(application.id, 'p');
      const architectureDatabase = { getProject: id => (id === 'p' ? { id, name: 'shop', profileId: 'local' } : null), getGraph: id => (id === 'p' ? graph : null) };
      const dependencies = createDependencyMapService({ apmDatabase, architectureDatabase, otlpStore: store });
      const agentId = store.listAgents().find(agent => agent.status === 'active').id;
      const other = store.enroll({ contractVersion: 1, name: 'another-team', agentVersion: '0.1.0', capabilities: ['traces'] }, store.issueEnrollmentToken().token).agentId;
      dependencies.bindAgents(apmDatabase.getApplication(application.id), [other]);
      assert.equal(dependencies.view(apmDatabase.getApplication(application.id)).relationships.filter(r => r.observed).length, 0,
        'Another team\'s agent must not see these traces');
      dependencies.bindAgents(apmDatabase.getApplication(application.id), [agentId]);
      const map = dependencies.view(apmDatabase.getApplication(application.id)).relationships;
      const find = (s, t) => map.find(r => r.observed && r.sourceNodeId === s && r.targetNodeId === t);
      const browserHop = find('web', 'frontend');
      assert.ok(browserHop, 'The browser -> frontend relationship is in the map');
      assert.deepEqual(browserHop.viaNodeIds, ['lb'], 'The load balancer stays inventory evidence on the relationship');
      assert.ok(browserHop.factors.some(f => f.factor === 'unobserved_intermediate_hops'));
      const apiHop = find('api', 'service');
      assert.equal(apiHop?.state, 'observed');
      assert.ok(apiHop.observations >= 1 && apiHop.samples.some(sample => sample.traceId === ok.traceId));
      assert.ok(Date.parse(apiHop.firstSeen) <= Date.parse(apiHop.lastSeen));
      if (dbSpan) assert.equal(find('service', 'db')?.evidence, 'client_span', 'The database relationship is client-side evidence only');
      if (mysqlSpan) assert.equal(find('service', 'mydb')?.relationType, 'queries');
      if (consumer) assert.equal(find('service', 'worker')?.relationType, 'sends_async');
      assert.ok(map.filter(r => !r.observed).every(r => ['declared', 'inferred'].includes(r.state)), 'Inventory is never shown as observed');
      const again = dependencies.view(apmDatabase.getApplication(application.id)).relationships.find(r => r.key === apiHop.key);
      assert.equal(again.observations, apiHop.observations, 'Refreshing again must not count traces twice');
    } finally {
      apmDatabase.close();
    }

    // Sampling: an API sampled at 0 keeps its whole subtree out of KUA.
    await stop(running[1]);
    const sampled = { ...(await envFor('shop-api')), ...envLines((await execute(binary, ['instrument', 'node', '-service', 'shop-api', '-port', String(relayPort), '-sample', '0', '-env'])).stdout) };
    running[1] = start(process.execPath, ['api.js'], sampled, 'shop-api-sampled', dir);
    await until(() => portOpen(ports.api), 'The sampled API did not start');
    const beforeSampling = spans().filter(s => s.service === 'shop-api').length;
    for (let i = 0; i < 3; i += 1) assert.equal(await get(`http://127.0.0.1:${ports.api}/api/order`), 200);
    await delay(2500);
    assert.equal(spans().filter(s => s.service === 'shop-api').length, beforeSampling, 'Sampling at 0 still recorded API spans');

    // Removal: the same services without the instrumentation send nothing.
    for (const child of running) await stop(child);
    await delay(1000);
    const before = spans().length;
    const plainEnv = { PORTS: JSON.stringify(ports), RELAY_PORT: String(relayPort), APP_DIR: dir, PG_URL: pgUrl, AMQP_URL: amqpUrl, MYSQL_URL: mysqlUrl };
    const plain = services.map(([file, name]) => start(process.execPath, [file], plainEnv, `${name}-plain`, dir));
    for (const port of Object.values(ports)) await until(() => portOpen(port), 'A plain service did not start');
    for (let i = 0; i < 3; i += 1) await get(`http://127.0.0.1:${ports.frontend}/api/order`);
    await delay(2500);
    assert.equal(spans().length, before, 'Spans still arrive after removing the instrumentation');
    for (const child of plain) await stop(child);

    console.log(`PASS: browser -> frontend -> API -> service${pgUrl ? ' -> PostgreSQL' : ''}${mysqlUrl ? ' + MySQL' : ''}${amqpUrl ? ' -> RabbitMQ -> worker' : ''} in one trace; load balancer${amqpUrl ? ' and queue' : ''} as inventory evidence; partial coverage for unobserved hops; errors, redaction, browser isolation, stored dependency map, sampling and removal verified.`);
  } finally {
    for (const child of children.reverse()) await stop(child);
    await new Promise(resolve => gateway.close(resolve));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  for (const child of children) if (child.logs) console.error(`--- ${child.label}:\n${child.logs()}`);
  process.exitCode = 1;
});
