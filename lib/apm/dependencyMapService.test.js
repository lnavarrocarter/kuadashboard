'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ApmDatabase } = require('./database');
const { OtlpGatewayStore } = require('./otlpGateway');
const { createDependencyMapService } = require('./dependencyMapService');
const { DAY_MS } = require('./dependencyMap');

const T0 = Date.parse('2026-12-02T12:00:00Z');

// api -> service -> db on the application's view; another team's "billing" in the same trace.
const graph = { projectId: 'proj', revision: 1, document: {
  nodes: [{ id: 'api', name: 'shop-api' }, { id: 'service', name: 'shop-service' }, { id: 'db', name: 'orders-db', address: 'db.internal' },
    { id: 'billing', name: 'billing' }, { id: 'vm', name: 'db-vm', resourceType: 'ec2', privateAddress: '10.0.3.14' }],
  edges: [{ id: 'e1', sourceNodeId: 'api', targetNodeId: 'service', status: 'confirmed', relationType: 'calls' },
    { id: 'e2', sourceNodeId: 'service', targetNodeId: 'billing', status: 'suggested', confidence: 0.4, evidence: [{ type: 'shared_name_tokens' }] }],
} };

function setup() {
  let now = T0;
  const clock = () => now;
  const apm = new ApmDatabase({ filePath: ':memory:', now: clock });
  const otlp = new OtlpGatewayStore({ filePath: ':memory:', now: clock });
  const architecture = { getProject: id => (id === 'proj' ? { id, name: 'shop', profileId: 'local' } : null), getGraph: id => (id === 'proj' ? graph : null) };
  const app = apm.createApplication({ profileId: 'local', region: 'us-east-1', name: 'shop', environment: 'dev' });
  apm.updateArchitectureProjectLink(app.id, 'proj');
  const agent = name => {
    const { agentId } = otlp.enroll({ contractVersion: 1, name, agentVersion: '0.1.0', capabilities: ['traces'] }, otlp.issueEnrollmentToken().token);
    return { id: agentId, capabilities: ['traces'] };
  };
  const service = createDependencyMapService({ apmDatabase: apm, architectureDatabase: architecture, otlpStore: otlp, now: clock });
  return { apm, otlp, app: () => apm.getApplication(app.id), agent, service, setNow: value => { now = value; } };
}

const str = (key, stringValue) => ({ key, value: { stringValue } });
function send(otlp, agent, traceId, spans, at) {
  const ns = ms => String(BigInt(ms) * 1_000_000n);
  const byService = new Map();
  for (const s of spans) {
    if (!byService.has(s.service)) byService.set(s.service, []);
    byService.get(s.service).push({ traceId, spanId: s.id, parentSpanId: s.parent || '', name: 'op', kind: s.kind,
      status: s.error ? { code: 2 } : {}, startTimeUnixNano: ns(at - 2000), endTimeUnixNano: ns(at - 1000),
      attributes: s.attributes || [] });
  }
  otlp.ingestTraces(agent, { resourceSpans: [...byService].map(([service, list]) => ({
    resource: { attributes: [str('service.name', service)] }, scopeSpans: [{ spans: list }] })) });
}

const shopSpans = [
  { id: 'a000000000000001', service: 'shop-api', kind: 2 }, { id: 'a000000000000002', parent: 'a000000000000001', service: 'shop-api', kind: 3 },
  { id: 'b000000000000001', parent: 'a000000000000002', service: 'shop-service', kind: 2 },
  { id: 'b000000000000002', parent: 'b000000000000001', service: 'shop-service', kind: 3,
    attributes: [str('db.system.name', 'postgresql'), str('server.address', 'db.internal')] },
  { id: 'b000000000000003', parent: 'b000000000000001', service: 'shop-service', kind: 3 },
];
const billingSpans = [{ id: 'c000000000000001', parent: 'b000000000000003', service: 'billing', kind: 2 }];
const pair = (view, s, t) => view.relationships.find(r => r.observed && r.sourceNodeId === s && r.targetNodeId === t);

test('only traces of the bound agents build the map, and other agents spans are never attributed', () => {
  const f = setup();
  const shop = f.agent('shop-host');
  const billing = f.agent('billing-host');
  send(f.otlp, shop, '1'.repeat(32), shopSpans, T0);
  send(f.otlp, billing, '1'.repeat(32), billingSpans, T0);
  assert.deepEqual(f.service.view(f.app()).relationships.filter(r => r.observed), [], 'an application without agents observes nothing');

  f.service.bindAgents(f.app(), [shop.id]);
  const view = f.service.view(f.app());
  assert.equal(pair(view, 'api', 'service').state, 'observed');
  assert.equal(pair(view, 'api', 'service').sourceName, 'shop-api');
  assert.equal(pair(view, 'service', 'db').relationType, 'queries');
  assert.equal(pair(view, 'service', 'billing'), undefined, 'the billing team\'s span is not part of this map');
  const inferred = view.relationships.find(r => r.sourceNodeId === 'service' && r.targetNodeId === 'billing');
  assert.equal(inferred.state, 'inferred', 'the suggested edge stays an inference, not an observation');
  assert.equal(inferred.observed, false);

  f.service.bindAgents(f.app(), [shop.id, billing.id]);
  assert.equal(pair(f.service.view(f.app()), 'service', 'billing').state, 'observed');
  f.service.bindAgents(f.app(), [shop.id]);
  assert.equal(pair(f.service.view(f.app()), 'service', 'billing'), undefined, 'unbinding an agent forgets what it contributed');
  assert.throws(() => f.service.bindAgents(f.app(), ['nope']), error => error.code === 'AGENT_NOT_FOUND');
});

test('repeated refreshes and late spans do not count a trace twice; first/last observation and expiry', () => {
  const f = setup();
  const shop = f.agent('shop-host');
  f.service.bindAgents(f.app(), [shop.id]);
  send(f.otlp, shop, '2'.repeat(32), shopSpans.slice(0, 3), T0);
  f.service.view(f.app());
  f.setNow(T0 + 1000);
  send(f.otlp, shop, '2'.repeat(32), shopSpans.slice(3), T0 + 1000); // late database span, same trace
  f.service.view(f.app());
  let view = f.service.view(f.app());
  assert.equal(pair(view, 'api', 'service').observations, 1);
  assert.equal(pair(view, 'service', 'db').observations, 1);

  f.setNow(T0 + 3 * DAY_MS);
  send(f.otlp, shop, '3'.repeat(32), shopSpans, T0 + 3 * DAY_MS);
  view = f.service.view(f.app());
  const calls = pair(view, 'api', 'service');
  assert.equal(calls.observations, 2);
  assert.equal(calls.firstSeen, new Date(T0 - 2000).toISOString());
  assert.equal(calls.lastSeen, new Date(T0 + 3 * DAY_MS - 1000).toISOString());
  assert.equal(calls.samples[0].traceId, '3'.repeat(32));

  f.setNow(T0 + 11 * DAY_MS);
  assert.equal(pair(f.service.view(f.app()), 'api', 'service').state, 'stale');
  f.setNow(T0 + 34 * DAY_MS);
  assert.equal(pair(f.service.view(f.app()), 'api', 'service'), undefined, 'relationships expire after 30 days without traces');
});

test('decisions are kept apart from evidence; a dismissed relationship seen again is a conflict', () => {
  const f = setup();
  const shop = f.agent('shop-host');
  f.service.bindAgents(f.app(), [shop.id]);
  send(f.otlp, shop, '4'.repeat(32), shopSpans, T0);
  const key = pair(f.service.view(f.app()), 'service', 'db').key;
  f.service.decide(f.app(), key, { decision: 'corrected', relationType: 'sends_async' });
  let row = pair(f.service.view(f.app()), 'service', 'db');
  assert.equal(row.state, 'confirmed');
  assert.equal(row.relationType, 'sends_async');
  assert.equal(row.observedRelationType, 'queries', 'the observed type is never rewritten');

  f.setNow(T0 + 1000);
  f.service.decide(f.app(), key, { decision: 'dismissed' });
  row = pair(f.service.view(f.app()), 'service', 'db');
  assert.equal(row.state, 'dismissed');
  assert.deepEqual(row.conflicts, []);
  f.setNow(T0 + 60_000);
  send(f.otlp, shop, '5'.repeat(32), shopSpans, T0 + 60_000);
  row = pair(f.service.view(f.app()), 'service', 'db');
  assert.equal(row.state, 'dismissed');
  assert.deepEqual(row.conflicts, ['observed_after_dismissal']);
  assert.equal(row.observations, 2, 'dismissing never stops counting what traces show');

  f.service.decide(f.app(), key, { decision: null });
  assert.equal(pair(f.service.view(f.app()), 'service', 'db').state, 'observed');
  assert.throws(() => f.service.decide(f.app(), key, { decision: 'corrected', relationType: 'owns' }), error => error.code === 'INVALID_RELATION_TYPE');
  assert.throws(() => f.service.decide(f.app(), 'f'.repeat(32), { decision: 'confirmed' }), error => error.code === 'DEPENDENCY_NOT_FOUND');
  const inference = f.service.view(f.app()).relationships.find(r => r.state === 'inferred');
  assert.throws(() => f.service.decide(f.app(), inference.key, { decision: 'corrected', relationType: 'calls' }), error => error.code === 'NOT_OBSERVED');
  f.service.decide(f.app(), inference.key, { decision: 'dismissed' });
  assert.equal(f.service.view(f.app()).relationships.find(r => r.key === inference.key).state, 'dismissed');
  assert.equal(graph.document.edges[1].status, 'suggested', 'the Architecture edge is untouched');
});

test('two applications bound to different agents keep separate maps and decisions', () => {
  const f = setup();
  const shop = f.agent('shop-host');
  const other = f.apm.createApplication({ profileId: 'local', region: 'us-east-1', name: 'other', environment: 'dev' });
  f.apm.updateArchitectureProjectLink(other.id, 'proj');
  f.service.bindAgents(f.app(), [shop.id]);
  send(f.otlp, shop, '6'.repeat(32), shopSpans, T0);
  const key = pair(f.service.view(f.app()), 'api', 'service').key;
  f.service.decide(f.app(), key, { decision: 'dismissed' });
  const otherView = f.service.view(f.apm.getApplication(other.id));
  assert.equal(otherView.relationships.filter(r => r.observed).length, 0);
  assert.ok(otherView.relationships.every(r => r.decision === null));
});

test('two databases its host agent runs on one VM are two relationships, each named (#463)', () => {
  const f = setup();
  const shop = f.agent('shop-host');
  const dbHost = f.agent('db-vm-host');
  f.otlp.heartbeat({ id: dbHost.id, capabilities: ['traces'] }, { contractVersion: 1, agentVersion: '0.1.0', capabilities: [],
    addresses: ['10.0.3.14'], databases: [{ engine: 'postgresql', port: 5432, instance: 'orders' }, { engine: 'mysql', port: 3306, instance: 'shop' }] });
  f.service.bindAgents(f.app(), [shop.id, dbHost.id]);
  send(f.otlp, shop, '8'.repeat(32), [
    { id: 'a000000000000001', service: 'shop-api', kind: 2 },
    { id: 'a000000000000002', parent: 'a000000000000001', service: 'shop-api', kind: 3,
      attributes: [str('db.system.name', 'postgresql'), str('server.address', '10.0.3.14'), { key: 'server.port', value: { intValue: 5432 } }] },
    { id: 'a000000000000003', parent: 'a000000000000001', service: 'shop-api', kind: 3,
      attributes: [str('db.system.name', 'mysql'), str('server.address', '10.0.3.14'), { key: 'server.port', value: { intValue: 3306 } }] },
  ], T0);
  const toVm = f.service.view(f.app()).relationships.filter(r => r.observed && r.targetNodeId === 'vm');
  assert.deepEqual(toVm.map(r => [r.hostedDatabase.engine, r.hostedDatabase.port, r.hostedDatabase.instance]).sort(),
    [['mysql', 3306, 'shop'], ['postgresql', 5432, 'orders']]);
  assert.notEqual(toVm[0].key, toVm[1].key);
});
