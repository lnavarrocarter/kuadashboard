'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const test = require('node:test');
const { ArchitectureDatabase } = require('../architecture/database');
const { OtlpGatewayStore, createOtlpGatewayRouter, isRemoteAgentRoute, normalizeResource, safeAttributes } = require('./otlpGateway');

test('GCP runtime identity and RPC system attributes are allowlisted without arbitrary resource names', () => {
  const resource = normalizeResource({ attributes: [
    { key: 'service.name', value: { stringValue: 'checkout' } },
    { key: 'cloud.provider', value: { stringValue: 'gcp' } },
    { key: 'cloud.account.id', value: { stringValue: 'project-a' } },
    { key: 'cloud.region', value: { stringValue: 'us-central1' } },
    { key: 'cloud.platform', value: { stringValue: 'gcp_cloud_run' } },
    { key: 'faas.name', value: { stringValue: 'checkout' } },
    { key: 'faas.version', value: { stringValue: 'checkout-00001' } },
    { key: 'gcp.resource.name', value: { stringValue: 'projects/project-a/secrets/private' } },
  ] });
  assert.equal(resource['cloud.account.id'], 'project-a');
  assert.equal(resource['faas.name'], 'checkout');
  assert.equal(resource['gcp.resource.name'], undefined);
  assert.equal(safeAttributes([{ key: 'rpc.system.name', value: { stringValue: 'grpc' } }])['rpc.system.name'], 'grpc');
});

async function fixture(options = {}) {
  const { architectureDatabase = null, browserEnabled = false, browserSampleRatio = 0.1, browserServiceName, ipLimits, ...storeOptions } = options;
  let now = Date.now();
  const store = new OtlpGatewayStore({ filePath: ':memory:', now: () => now, ...storeOptions });
  const app = express();
  app.use('/api/observability/otlp', createOtlpGatewayRouter({ store, architectureDatabase, browserEnabled, browserSampleRatio, browserServiceName, ipLimits }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/observability/otlp`;
  async function request(path, { method = 'GET', token, enrollmentToken, body, headers: extraHeaders = {} } = {}) {
    const response = await fetch(`${base}${path}`, { method, headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(enrollmentToken ? { 'X-KUA-Enrollment-Token': enrollmentToken } : {}),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      ...extraHeaders,
    }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  return { store, server, request, base, setNow(value) { now = value; } };
}

const enrollment = (name = 'api-host') => ({ contractVersion: 1, name, agentVersion: '0.1.0', capabilities: ['metrics'] });

test('host disk dimensions retain kernel device identities without paths or free-form directions', () => {
  const attr = (key, stringValue) => ({ key, value: { stringValue } });
  assert.deepEqual(safeAttributes([attr('system.device', 'nvme0n1'), attr('disk.io.direction', 'read')]),
    { 'disk.io.direction': 'read', 'system.device': 'nvme0n1' });
  assert.deepEqual(safeAttributes([attr('system.device', '/home/private/device'), attr('disk.io.direction', 'secret-value')]), {});
});

const payload = (timestampMs, value = 42) => ({ resourceMetrics: [{
  resource: { attributes: [
    { key: 'service.name', value: { stringValue: 'checkout' } },
    { key: 'host.id', value: { stringValue: 'host-123' } },
  ] },
  scopeMetrics: [{ metrics: [{ name: 'http.server.request.count', unit: '{request}', sum: { dataPoints: [
    { timeUnixNano: String(BigInt(timestampMs) * 1_000_000n), asInt: String(value), attributes: [
      { key: 'http.route', value: { stringValue: '/checkout/{orderId}' } },
      { key: 'url.path', value: { stringValue: '/checkout?token=private' } },
      { key: 'password', value: { stringValue: 'private' } },
    ] },
  ] } }] }],
}] });

test('browser relay is opt-in, accepts same-origin UI spans without exposing an agent token', async t => {
  const f = await fixture({ browserEnabled: true, browserSampleRatio: 0.25, browserServiceName: 'checkout-ui' });
  t.after(() => { f.server.close(); f.store.close(); });
  const config = await f.request('/browser/config');
  assert.deepEqual(config.body, { enabled: true, sampleRatio: 0.25, serviceName: 'checkout-ui' });
  const nowNano = String(BigInt(Date.now()) * 1_000_000n);
  const trace = { resourceSpans: [{ resource: { attributes: [
    { key: 'service.name', value: { stringValue: 'checkout-ui' } },
  ] }, scopeSpans: [{ spans: [{ traceId: 'a'.repeat(32), spanId: 'b'.repeat(16), name: 'GET', kind: 3,
    startTimeUnixNano: nowNano, endTimeUnixNano: String(BigInt(nowNano) + 1_000_000n), attributes: [
      { key: 'http.request.method', value: { stringValue: 'GET' } },
    ] }] }] }] };
  assert.equal((await f.request('/browser/v1/traces', { method: 'POST', body: trace })).status, 403);
  assert.equal((await f.request('/browser/v1/traces', { method: 'POST', body: trace,
    headers: { Origin: 'http://attacker.127.0.0.1.nip.io', 'Sec-Fetch-Site': 'same-site' } })).status, 403);
  const result = await f.request('/browser/v1/traces', { method: 'POST', body: trace,
    headers: { Origin: new URL(f.base).origin, 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('x-kua-otlp-accepted-spans'), '1');
  assert.equal(f.store.getTrace('a'.repeat(32)).spans[0].serviceName, 'checkout-ui');
  assert.equal(f.store.listAgents().some(agent => agent.id === 'kua-browser-relay'), false);
  assert.throws(() => f.store.rotate('kua-browser-relay'), error => error.code === 'AGENT_NOT_FOUND');
});

test('enrollment tokens are single use; agent token authenticates, rotates and revokes', async t => {
  const f = await fixture();
  t.after(() => { f.server.close(); f.store.close(); });
  const issued = await f.request('/enrollment-token', { method: 'POST' });
  assert.equal(issued.status, 201);
  const enrolled = await f.request('/enroll', { method: 'POST', enrollmentToken: issued.body.token, body: enrollment() });
  assert.equal(enrolled.status, 201);
  assert.equal((await f.request('/enroll', { method: 'POST', enrollmentToken: issued.body.token, body: enrollment() })).status, 401);
  const heartbeat = { contractVersion: 1, agentVersion: '0.1.1', capabilities: ['metrics'] };
  assert.equal((await f.request(`/agents/${enrolled.body.agentId}/heartbeat`, { method: 'POST', token: enrolled.body.token, body: heartbeat })).status, 200);
  const rotated = await f.request(`/agents/${enrolled.body.agentId}/rotate`, { method: 'POST' });
  assert.equal((await f.request('/agents/test/heartbeat', { method: 'POST', token: enrolled.body.token, body: heartbeat })).status, 401);
  assert.equal((await f.request('/agents/anything/heartbeat', { method: 'POST', token: rotated.body.token, body: heartbeat })).status, 404);
  assert.equal((await f.request(`/agents/${enrolled.body.agentId}/heartbeat`, { method: 'POST', token: rotated.body.token,
    body: { ...heartbeat, contractVersion: 2 } })).status, 409);
  assert.equal((await f.request(`/agents/${enrolled.body.agentId}`, { method: 'DELETE' })).body.revoked, true);
  assert.equal((await f.request(`/agents/${enrolled.body.agentId}/heartbeat`, { method: 'POST', token: rotated.body.token, body: heartbeat })).status, 401);
});

test('OTLP metrics are authenticated, deduplicated and retain safe resource identity', async t => {
  const f = await fixture();
  t.after(() => { f.server.close(); f.store.close(); });
  const issued = await f.request('/enrollment-token', { method: 'POST' });
  const agent = await f.request('/enroll', { method: 'POST', enrollmentToken: issued.body.token, body: enrollment() });
  const at = f.store.now();
  const body = payload(at);
  assert.equal((await f.request('/v1/metrics', { method: 'POST', body })).status, 401);
  const first = await f.request('/v1/metrics', { method: 'POST', token: agent.body.token, body });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body, {});
  const duplicate = await f.request('/v1/metrics', { method: 'POST', token: agent.body.token, body });
  assert.match(duplicate.headers.get('content-type'), /application\/json/);
  assert.equal(duplicate.headers.get('x-kua-otlp-duplicates'), '1');
  const oversized = await f.request('/v1/metrics', { method: 'POST', token: agent.body.token,
    body: { resourceMetrics: [], padding: 'x'.repeat(270 * 1024) } });
  assert.equal(oversized.status, 413);
  assert.deepEqual(oversized.body, { error: 'OTLP_BODY_LIMIT' });
  const result = await f.request('/metrics');
  assert.equal(result.body.points.length, 1);
  assert.equal(result.body.points[0].attributes.resource['host.id'], 'host-123');
  assert.equal(result.body.points[0].attributes.point['http.route'], '/checkout/{orderId}');
  assert.deepEqual(Object.keys(result.body.points[0].attributes.point), ['http.route']);
});

test('retention, cardinality caps, contract validation and host deletion are bounded', async t => {
  const f = await fixture({ maxSeries: 1, retentionMs: 60_000 });
  t.after(() => { f.server.close(); f.store.close(); });
  const issue = await f.request('/enrollment-token', { method: 'POST' });
  assert.equal((await f.request('/enroll', { method: 'POST', enrollmentToken: issue.body.token,
    body: { ...enrollment(), contractVersion: 99 } })).status, 400);
  const issue2 = await f.request('/enrollment-token', { method: 'POST' });
  const agent = await f.request('/enroll', { method: 'POST', enrollmentToken: issue2.body.token, body: enrollment() });
  const at = f.store.now();
  assert.equal((await f.request('/v1/metrics', { method: 'POST', token: agent.body.token, body: payload(at) })).status, 200);
  const highCardinality = payload(at + 1);
  highCardinality.resourceMetrics[0].scopeMetrics[0].metrics[0].name = 'different.metric';
  assert.equal((await f.request('/v1/metrics', { method: 'POST', token: agent.body.token, body: highCardinality })).status, 429);
  const oldAt = at - 120_000;
  assert.equal((await f.request('/v1/metrics', { method: 'POST', token: agent.body.token, body: payload(oldAt) })).status, 400);
  assert.equal((await f.request('/metrics?host=' + agent.body.agentId)).body.points.length, 1);
  assert.equal((await f.request(`/agents/${agent.body.agentId}`, { method: 'DELETE' })).body.deletedMetrics, true);
  assert.equal((await f.request('/metrics?host=' + agent.body.agentId)).body.points.length, 0);
});

test('per-agent ingress rate and storage caps apply backpressure without partial writes', async t => {
  const f = await fixture({ requestsPerMinute: 1, maxPoints: 1 });
  t.after(() => { f.server.close(); f.store.close(); });
  const issued = await f.request('/enrollment-token', { method: 'POST' });
  const agent = await f.request('/enroll', { method: 'POST', enrollmentToken: issued.body.token, body: enrollment() });
  const at = f.store.now();
  const send = body => f.request('/v1/metrics', { method: 'POST', token: agent.body.token, body });
  assert.equal((await send(payload(at))).status, 200);
  assert.equal((await send(payload(at + 1))).body.error, 'INGEST_RATE_LIMIT');
  f.store.requestWindows.clear();
  const storageLimited = await send(payload(at + 1));
  assert.equal(storageLimited.body.error, 'STORAGE_LIMIT', JSON.stringify(storageLimited));
  assert.equal((await f.request('/metrics?host=' + agent.body.agentId)).body.points.length, 1);
});

test('source IP rate limit rejects repeated heartbeat requests before authentication', async t => {
  const f = await fixture({ ipLimits: { heartbeat: 1 } });
  t.after(() => { f.server.close(); f.store.close(); });
  const first = await f.request('/agents/unknown/heartbeat', { method: 'POST', body: {} });
  assert.equal(first.status, 401);
  const second = await f.request('/agents/unknown/heartbeat', { method: 'POST', body: {} });
  assert.equal(second.status, 429);
  assert.equal(second.body.error, 'REQUEST_RATE_LIMIT');
});

test('gateway-wide rate limit runs before the transport guard and route handlers', async t => {
  const f = await fixture({ ipLimits: { gateway: 1 } });
  t.after(() => { f.server.close(); f.store.close(); });
  assert.equal((await f.request('/health')).status, 200);
  const limited = await f.request('/agents');
  assert.equal(limited.status, 429);
  assert.equal(limited.body.error, 'REQUEST_RATE_LIMIT');
});

test('OTLP spans are projected onto Architecture while unobserved load balancers stay inventory evidence', async t => {
  const architectureDatabase = new ArchitectureDatabase({ filePath: ':memory:' });
  const project = architectureDatabase.createProject({ profileId: 'local:dev', name: 'shop' });
  architectureDatabase.saveGraph(project.id, {
    projectId: project.id,
    nodes: [
      { id: 'web', name: 'shop-web', provider: 'generic', resourceType: 'frontend' },
      { id: 'alb', name: 'public-alb', provider: 'aws', resourceType: 'elb' },
      { id: 'api', name: 'checkout-api', provider: 'generic', resourceType: 'service' },
      { id: 'db', name: 'orders-db', provider: 'aws', resourceType: 'rds', endpoint: 'orders-db.internal' },
    ],
    edges: [
      { id: 'web-alb', sourceNodeId: 'web', targetNodeId: 'alb', relationType: 'routes_to', status: 'automatic', evidence: [{ type: 'elb_registration', sourceId: 'aws:topology:1', values: ['sensitive-value'] }] },
      { id: 'alb-api', sourceNodeId: 'alb', targetNodeId: 'api', relationType: 'routes_to', status: 'automatic', evidence: [{ type: 'target_registration', sourceId: 'aws:topology:1' }] },
      { id: 'api-db', sourceNodeId: 'api', targetNodeId: 'db', relationType: 'depends_on', status: 'manual' },
    ],
  }, { expectedRevision: 0 });
  const f = await fixture({ architectureDatabase });
  t.after(() => { f.server.close(); f.store.close(); architectureDatabase.close(); });
  const issued = await f.request('/enrollment-token', { method: 'POST' });
  const agent = await f.request('/enroll', { method: 'POST', enrollmentToken: issued.body.token,
    body: { ...enrollment(), capabilities: ['traces'] } });
  const traceId = '1'.repeat(32);
  const timestamp = BigInt(f.store.now()) * 1_000_000n;
  const tracePayload = { resourceSpans: [
    { resource: { attributes: [{ key: 'service.name', value: { stringValue: 'shop-web' } }] }, scopeSpans: [{ scope: { name: 'test-instrumentation', version: '1.0' }, spans: [
      { traceId, spanId: 'a'.repeat(16), name: 'GET /private-user-path', kind: 'SPAN_KIND_SERVER', startTimeUnixNano: String(timestamp), endTimeUnixNano: String(timestamp + 1_000_000n), attributes: [{ key: 'http.request.method', value: { stringValue: 'GET' } }, { key: 'http.route', value: { stringValue: '/checkout/{orderId}' } }, { key: 'url.path', value: { stringValue: '/private-user-path?token=secret' } }] },
    ] }] },
    { resource: { attributes: [{ key: 'service.name', value: { stringValue: 'checkout-api' } }] }, scopeSpans: [{ scope: { name: 'test-instrumentation', version: '1.0' }, spans: [
      { traceId, spanId: 'b'.repeat(16), parentSpanId: 'a'.repeat(16), name: 'SELECT secret FROM users', kind: 'SPAN_KIND_SERVER', startTimeUnixNano: String(timestamp + 1_000_000n), endTimeUnixNano: String(timestamp + 2_000_000n), status: { code: 'STATUS_CODE_OK' }, attributes: [{ key: 'db.statement', value: { stringValue: 'SELECT secret' } }] },
    ] }] },
    { resource: { attributes: [{ key: 'service.name', value: { stringValue: 'checkout-api' } }] }, scopeSpans: [{ scope: { name: 'test-instrumentation', version: '1.0' }, spans: [
      { traceId, spanId: 'c'.repeat(16), parentSpanId: 'b'.repeat(16), name: 'SELECT secret FROM users', kind: 'SPAN_KIND_CLIENT', startTimeUnixNano: String(timestamp + 2_000_000n), endTimeUnixNano: String(timestamp + 3_000_000n), attributes: [{ key: 'db.system.name', value: { stringValue: 'postgresql' } }, { key: 'db.operation.name', value: { stringValue: 'SELECT' } }, { key: 'server.address', value: { stringValue: 'orders-db.internal' } }, { key: 'server.port', value: { intValue: '5432' } }, { key: 'db.statement', value: { stringValue: 'SELECT secret' } }] },
    ] }] },
  ] };
  assert.equal((await f.request('/v1/traces', { method: 'POST', token: agent.body.token, body: tracePayload })).status, 200);
  const projection = await f.request(`/traces/${traceId}/architecture?projectId=${project.id}`, { headers: { 'X-Profile-Id': 'local:dev' } });
  assert.equal(projection.status, 200);
  assert.equal(projection.body.coverage, 'partial');
  assert.equal(projection.body.spans.length, 3);
  assert.equal(projection.body.spans[1].architecture.node.id, 'api');
  assert.equal(projection.body.spans[2].operation, 'Database operation');
  assert.equal(projection.body.spans[2].architecture.node.id, 'api');
  assert.equal(projection.body.spans[2].databaseTarget.node.id, 'db');
  assert.equal(projection.body.spans[2].databaseTarget.databaseServerSpanObserved, false);
  assert.equal(projection.body.gaps.some(gap => gap.reason === 'database_server_span_unobserved'), true);
  assert.deepEqual(projection.body.segments[0].inventoryNodes.map(node => node.id), ['alb']);
  assert.equal(projection.body.segments[0].inventoryEdges.every(edge => edge.observedSpan === false), true);
  assert.equal(projection.body.segments[1].status, 'observed');
  const publicProjection = JSON.stringify(projection.body);
  assert.equal(publicProjection.includes('private-user-path'), false);
  assert.equal(publicProjection.includes('SELECT secret'), false);
  assert.equal(publicProjection.includes('orders-db.internal'), false);
  assert.equal(publicProjection.includes('sensitive-value'), false);
  assert.equal((await f.request(`/traces/${traceId}/architecture?projectId=${project.id}`, { headers: { 'X-Profile-Id': 'other-profile' } })).status, 404);
  assert.equal((await f.request(`/traces?host=${agent.body.agentId}`, { method: 'DELETE' })).body.deletedSpans, 3);
  assert.equal((await f.request(`/traces/${traceId}/architecture?projectId=${project.id}`, { headers: { 'X-Profile-Id': 'local:dev' } })).status, 404);
});

test('the remote TLS listener exposes only agent ingestion and the agent heartbeat', () => {
  const store = new OtlpGatewayStore({ filePath: ':memory:' });
  const { agentId } = store.enroll(enrollment('remote-host'), store.issueEnrollmentToken().token);
  store.close?.();
  for (const path of ['/v1/metrics', '/v1/traces', `/agents/${agentId}/heartbeat`]) {
    assert.equal(isRemoteAgentRoute('POST', path), true, path);
    assert.equal(isRemoteAgentRoute('GET', path), false, `GET ${path}`);
  }
  for (const path of ['/enroll', '/enrollment-token', '/agents', `/agents/${agentId}/rotate`, `/agents/${agentId}`,
    '/browser/v1/traces', '/metrics', '/traces/abc/architecture', '/health',
    '/agents/../enroll/heartbeat', '/agents/a/b/heartbeat', `/agents/${agentId}/heartbeat/extra`]) {
    assert.equal(isRemoteAgentRoute('POST', path), false, path);
  }
});

test('host agent integration attributes keep only valid identities and enumerations', () => {
  const attr = (key, stringValue) => ({ key, value: { stringValue } });
  assert.deepEqual(safeAttributes([
    attr('kua.integration', 'docker'), attr('status', 'forbidden'), attr('container.name', 'web-1'),
    attr('container.id', '0123456789ab'), attr('network.io.direction', 'receive'),
  ]), { 'container.id': '0123456789ab', 'container.name': 'web-1', 'kua.integration': 'docker', 'network.io.direction': 'receive', status: 'forbidden' });
  assert.deepEqual(safeAttributes([attr('state', 'waiting'), attr('iis.site', 'Default Web Site'), attr('iis.app_pool', 'DefaultAppPool')]),
    { 'iis.app_pool': 'DefaultAppPool', 'iis.site': 'Default Web Site', state: 'waiting' });
  assert.deepEqual(safeAttributes([
    attr('kua.integration', 'redis'), attr('state', 'anything'), attr('container.name', '/etc/passwd'),
    attr('container.id', 'ZZZZZZZZZZZZ'), attr('network.io.direction', 'both'), attr('iis.site', '../site'), attr('iis.app_pool', 'x'.repeat(80)),
  ]), {});
});

test('agents overview reports enrolled agents with freshness and integration coverage', async t => {
  const f = await fixture();
  t.after(() => { f.server.close(); f.store.close(); });
  const now = Date.now();
  f.setNow(now);
  const { agentId, token } = f.store.enroll(enrollment('panel-host'), f.store.issueEnrollmentToken().token);
  const nano = String(BigInt(now) * 1_000_000n);
  const sent = await f.request('/v1/metrics', { method: 'POST', token, body: { resourceMetrics: [{ resource: { attributes: [
    { key: 'service.name', value: { stringValue: 'kua-host' } }, { key: 'host.type', value: { stringValue: 'linux' } },
  ] }, scopeMetrics: [{ metrics: [
    { name: 'kua.integration.status', unit: '1', gauge: { dataPoints: [{ timeUnixNano: nano, asDouble: 1, attributes: [
      { key: 'kua.integration', value: { stringValue: 'docker' } }, { key: 'status', value: { stringValue: 'forbidden' } }] }] } },
    { name: 'system.memory.usage', unit: 'By', gauge: { dataPoints: [{ timeUnixNano: nano, asDouble: 10 }] } },
  ] }] }] } });
  assert.equal(sent.status, 200);
  const overview = await f.request('/agents/overview');
  const agent = overview.body.agents.find(a => a.id === agentId);
  assert.equal(agent.name, 'panel-host');
  assert.equal(agent.freshness, 'fresh');
  assert.equal(agent.hostType, 'linux');
  assert.deepEqual(agent.integrations.map(i => [i.name, i.status]), [['docker', 'forbidden']]);
  assert.equal(agent.host.memoryUsage, 10);
});

test('database integration attributes keep only valid instances, requirements and states', () => {
  const attr = (key, stringValue) => ({ key, value: { stringValue } });
  assert.deepEqual(safeAttributes([attr('kua.integration', 'postgresql'), attr('db.instance', 'main-pg'), attr('kua.requirement', 'pg_monitor'), attr('state', 'idle_in_transaction')]),
    { 'db.instance': 'main-pg', 'kua.integration': 'postgresql', 'kua.requirement': 'pg_monitor', state: 'idle_in_transaction' });
  assert.deepEqual(safeAttributes([attr('db.instance', '../etc'), attr('kua.requirement', 'superuser'), attr('kua.integration', 'oracle')]), {});
});

test('relayed application resources keep runtime and process identity, never command lines', () => {
  const kv = (key, value) => ({ key, value: typeof value === 'number' ? { intValue: String(value) } : { stringValue: value } });
  const resource = normalizeResource({ attributes: [
    kv('service.name', 'orders-java'), kv('host.id', 'abc'), kv('process.pid', 4242), kv('process.runtime.name', 'OpenJDK Runtime Environment'),
    kv('process.runtime.version', '21.0.5+11'), kv('telemetry.sdk.language', 'java'), kv('process.command_line', '/usr/bin/java -Dsecret=1 -jar app.jar'),
    kv('process.executable.path', '/opt/app/bin/java'),
  ] });
  assert.equal(resource['process.runtime.name'], 'OpenJDK Runtime Environment');
  assert.equal(resource['telemetry.sdk.language'], 'java');
  assert.equal(resource['host.id'], 'abc');
  assert.ok(!('process.command_line' in resource) && !('process.executable.path' in resource));
  assert.deepEqual(safeAttributes([{ key: 'kua.integration', value: { stringValue: 'otlp_relay' } }, { key: 'process.runtime.name', value: { stringValue: 'java' } }]),
    { 'kua.integration': 'otlp_relay', 'process.runtime.name': 'java' });
});

test('a span with many, long or odd attributes keeps its span and the rest of the batch (#414)', async t => {
  const f = await fixture();
  t.after(() => { f.server.close(); f.store.close(); });
  const { token } = (await f.request('/enroll', { method: 'POST', enrollmentToken: (await f.request('/enrollment-token', { method: 'POST' })).body.token,
    body: { ...enrollment('node-host'), capabilities: ['traces'] } })).body;
  const ns = String(BigInt(Date.now()) * 1_000_000n);
  const str = (key, stringValue) => ({ key, value: { stringValue } });
  const noisy = [str('http.request.method', 'GET'), str('server.address', 'db.internal'), str('db.system.name', 'postgresql'),
    str('db.operation.name', 'x'.repeat(300)), str('Bad Key!', 'v'),
    ...Array.from({ length: 60 }, (_, index) => str(`node.extra.attribute_${index}`, 'value'))];
  const span = (spanId, attributes) => ({ traceId: 'c'.repeat(32), spanId, name: 'op', kind: 3, startTimeUnixNano: ns, endTimeUnixNano: ns, attributes });
  const body = { resourceSpans: [{ resource: { attributes: [str('service.name', 'shop-service'), str('process.command_args', 'a'.repeat(400))] },
    scopeSpans: [{ spans: [span('1'.repeat(16), noisy), span('2'.repeat(16), [str('http.request.method', 'POST')])] }] }] };
  const accepted = await f.request('/v1/traces', { method: 'POST', token, body });
  assert.equal(accepted.status, 200);
  assert.equal(accepted.headers.get('x-kua-otlp-accepted-spans'), '2');
  const stored = f.store.getTrace('c'.repeat(32)).spans.find(item => item.spanId === '1'.repeat(16));
  const { __scope, ...kept } = stored.attributes;
  assert.deepEqual(kept, { 'db.system.name': 'postgresql', 'http.request.method': 'GET', 'server.address': 'db.internal' });
  const tooMany = { resourceSpans: [{ resource: { attributes: [str('service.name', 'x')] }, scopeSpans: [{ spans: [
    span('3'.repeat(16), Array.from({ length: 129 }, (_, index) => str(`a${index}`, 'v')))] }] }] };
  assert.equal((await f.request('/v1/traces', { method: 'POST', token, body: tooMany })).body.error, 'INVALID_ATTRIBUTES', 'a malformed payload is still refused');
});

test('heartbeats keep the host addresses and local databases, and refuse malformed ones (#463)', async t => {
  const f = await fixture();
  t.after(() => { f.server.close(); f.store.close(); });
  const { agentId, token } = (await f.request('/enroll', { method: 'POST', enrollmentToken: (await f.request('/enrollment-token', { method: 'POST' })).body.token, body: enrollment('db-vm') })).body;
  const beat = body => f.request(`/agents/${agentId}/heartbeat`, { method: 'POST', token, body: { contractVersion: 1, agentVersion: '0.1.0', capabilities: ['metrics'], ...body } });
  assert.equal((await beat({})).status, 200, 'older agents send neither');
  assert.equal((await beat({ addresses: ['10.0.3.14', '2001:DB8::14'], databases: [{ engine: 'postgresql', port: 5432, instance: 'orders' }] })).status, 200);
  let agent = f.store.listAgents().find(item => item.id === agentId);
  assert.deepEqual([agent.addresses, agent.databases], [['10.0.3.14', '2001:db8::14'], [{ engine: 'postgresql', port: 5432, instance: 'orders' }]]);
  assert.equal((await beat({})).status, 200);
  agent = f.store.listAgents().find(item => item.id === agentId);
  assert.deepEqual(agent.addresses, ['10.0.3.14', '2001:db8::14'], 'a heartbeat without them keeps the last known');
  for (const bad of [{ addresses: ['not-an-ip'] }, { addresses: Array.from({ length: 17 }, (_, i) => `10.0.0.${i}`) },
    { databases: [{ engine: 'oracle', port: 1521, instance: 'x' }] }, { databases: [{ engine: 'mysql', port: 3306, instance: 'x', password: 'p' }] }]) {
    assert.equal((await beat(bad)).status, 400, JSON.stringify(bad));
  }
});

test('metrics are read by host, service, metric and period; late, out-of-order and repeated points have one meaning (#375)', async t => {
  const f = await fixture({ retentionMs: 60 * 60 * 1000 });
  t.after(() => { f.server.close(); f.store.close(); });
  const { agentId, token } = (await f.request('/enroll', { method: 'POST', enrollmentToken: (await f.request('/enrollment-token', { method: 'POST' })).body.token, body: enrollment() })).body;
  const now = f.store.now();
  const send = body => f.request('/v1/metrics', { method: 'POST', token, body });
  const named = (at, value, name) => { const body = payload(at, value); body.resourceMetrics[0].scopeMetrics[0].metrics[0].name = name; return body; };
  assert.equal((await send(payload(now - 1000, 1))).status, 200);
  // Older than what is stored but inside retention: kept, and read back in time order.
  assert.equal((await send(payload(now - 30 * 60 * 1000, 2))).status, 200);
  // The same point again replaces its value instead of adding a second one.
  const repeated = await send(payload(now - 1000, 5));
  assert.equal(repeated.headers.get('x-kua-otlp-duplicates'), '1');
  // Outside retention, or too far in the future: refused with a code.
  assert.equal((await send(payload(now - 2 * 60 * 60 * 1000, 3))).body.error, 'INVALID_METRIC_POINT');
  assert.equal((await send(payload(now + 10 * 60 * 1000, 3))).status, 400);
  assert.equal((await send(named(now - 500, 9, 'system.cpu.utilization'))).status, 200);

  const read = query => f.request(`/metrics?host=${agentId}&${query}`).then(result => result.body.points.map(point => [point.metricName, point.value]));
  assert.deepEqual(await read('metric=http.server.request.count'), [['http.server.request.count', 5], ['http.server.request.count', 2]]);
  assert.deepEqual(await read('metric=system.cpu.utilization&service=checkout'), [['system.cpu.utilization', 9]]);
  assert.deepEqual(await read(`metric=http.server.request.count&from=${now - 10 * 60 * 1000}&to=${now}`), [['http.server.request.count', 5]]);
  assert.deepEqual(await read('service=other'), []);
  assert.equal((await f.request(`/metrics?from=${now}&to=${now - 1}`)).body.error, 'INVALID_TIME_RANGE');
});

test('signals an agent did not enable are refused, and refusals show up per agent without contents (#374, #375)', async t => {
  const f = await fixture({ maxSeries: 1 });
  t.after(() => { f.server.close(); f.store.close(); });
  const issue = async () => (await f.request('/enrollment-token', { method: 'POST' })).body.token;
  assert.equal((await f.request('/enroll', { method: 'POST', enrollmentToken: await issue(), body: { ...enrollment(), capabilities: ['metrics', 'keylogger'] } })).status, 400);
  const { agentId, token } = (await f.request('/enroll', { method: 'POST', enrollmentToken: await issue(), body: enrollment() })).body;
  const traces = await f.request('/v1/traces', { method: 'POST', token, body: { resourceSpans: [] } });
  assert.deepEqual([traces.status, traces.body], [403, { error: 'SIGNAL_NOT_ENABLED' }]);
  const now = f.store.now();
  assert.equal((await f.request('/v1/metrics', { method: 'POST', token, body: payload(now) })).status, 200);
  const second = payload(now);
  second.resourceMetrics[0].scopeMetrics[0].metrics[0].name = 'another.metric';
  assert.equal((await f.request('/v1/metrics', { method: 'POST', token, body: second })).body.error, 'CARDINALITY_LIMIT');
  assert.equal((await f.request('/v1/metrics', { method: 'POST', token: 'x'.repeat(43), body: second })).status, 401);
  const [agent] = (await f.request('/agents/overview')).body.agents;
  assert.equal(agent.id, agentId);
  assert.deepEqual(agent.refusals.codes, { CARDINALITY_LIMIT: 1, SIGNAL_NOT_ENABLED: 1 });
  assert.equal(agent.refusals.lastCode, 'CARDINALITY_LIMIT');
  assert.equal(JSON.stringify(agent.refusals).includes('another.metric'), false, 'a refusal never carries what was sent');
});
