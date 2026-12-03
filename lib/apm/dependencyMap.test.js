'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { projectTraceToArchitecture } = require('./traceProjection');
const {
  DAY_MS, assess, dependencyKey, inventoryRelationships, mergeObservation, observationsFromProjection,
} = require('./dependencyMap');

const NOW = Date.parse('2026-12-02T12:00:00Z');
const iso = ms => new Date(ms).toISOString();

// web -> (alb) -> frontend -> api -> service -> db, service -> (queue) -> worker
const nodes = [
  { id: 'web', name: 'shop-web' }, { id: 'lb', name: 'shop-alb' }, { id: 'frontend', name: 'shop-frontend' },
  { id: 'api', name: 'shop-api' }, { id: 'service', name: 'shop-service' }, { id: 'queue', name: 'orders' },
  { id: 'worker', name: 'shop-worker' }, { id: 'db', name: 'orders-db', address: 'db.internal' },
];
const edge = (id, sourceNodeId, targetNodeId, status = 'confirmed') => ({ id, sourceNodeId, targetNodeId, status, relationType: 'routes_to' });
const graph = { document: { nodes, edges: [edge('e1', 'web', 'lb'), edge('e2', 'lb', 'frontend'), edge('e3', 'frontend', 'api'),
  edge('e4', 'api', 'service'), edge('e5', 'service', 'queue'), edge('e6', 'queue', 'worker'), edge('e7', 'service', 'db')] } };

function span(spanId, parentSpanId, serviceName, kind, extra = {}) {
  return { traceId: 't1', spanId, parentSpanId, serviceName, name: 'op', kind, statusCode: 0, resource: {}, attributes: {},
    startTime: iso(NOW - 60_000), endTime: iso(NOW - 59_000), ...extra };
}

function chainTrace(traceId = 't1', { error = false } = {}) {
  const spans = [
    span('b1', '', 'shop-web', 3), span('f1', 'b1', 'shop-frontend', 2), span('f2', 'f1', 'shop-frontend', 3),
    span('a1', 'f2', 'shop-api', 2), span('a2', 'a1', 'shop-api', 3), span('s1', 'a2', 'shop-service', 2, { statusCode: error ? 2 : 0 }),
    span('s2', 's1', 'shop-service', 3, { attributes: { 'db.system.name': 'postgresql', 'server.address': 'db.internal' } }),
    span('s3', 's1', 'shop-service', 3, { attributes: { 'db.system.name': 'postgresql', 'server.address': 'db.internal' } }),
    span('p1', 's1', 'shop-service', 4), span('w1', 'p1', 'shop-worker', 5),
  ].map(s => ({ ...s, traceId }));
  return { traceId, spans, links: [], truncated: false };
}

const project = { id: 'proj', name: 'shop', profileId: 'local' };
const observe = trace => observationsFromProjection(projectTraceToArchitecture(trace, project, graph), 'proj');

test('a browser-to-database trace becomes relationships between Architecture nodes with trace evidence', () => {
  const observations = observe(chainTrace());
  const summary = observations.map(o => `${o.sourceNodeId}>${o.targetNodeId}:${o.relationType}:${o.evidence}:${o.viaNodeIds.join('+')}`).sort();
  assert.deepEqual(summary, [
    'api>service:calls:span_pair:',
    'frontend>api:calls:span_pair:',
    'service>db:queries:client_span:',
    'service>worker:sends_async:span_pair:queue',
    'web>frontend:calls:span_pair:lb',
  ]);
  const db = observations.find(o => o.relationType === 'queries');
  assert.equal(db.sample.traceId, 't1');
  assert.ok(db.sample.sourceSpanId, 'the client span is the evidence of a database relationship');
});

test('two database calls in one trace count as one observation; traces add up across merges', () => {
  const [first] = observe(chainTrace('t1')).filter(o => o.relationType === 'queries');
  const [second] = observe(chainTrace('t2', { error: true })).filter(o => o.relationType === 'queries');
  const row = mergeObservation(mergeObservation(null, first), second);
  assert.equal(row.observations, 2);
  assert.deepEqual(row.samples.map(s => s.traceId), ['t2', 't1']);
  const service = mergeObservation(null, observe(chainTrace('t3', { error: true })).find(o => o.targetNodeId === 'service'));
  assert.equal(service.errors, 1, 'an error span on either end counts as an erroring observation');
});

test('unmapped or ambiguous spans never become relationships', () => {
  const partialGraph = { document: { nodes: nodes.filter(n => n.id !== 'api'), edges: graph.document.edges } };
  const undeclared = observationsFromProjection(projectTraceToArchitecture(chainTrace(), project, { document: { nodes, edges: [] } }), 'proj');
  assert.ok(undeclared.some(o => o.sourceNodeId === 'api' && o.targetNodeId === 'service'), 'a hop Architecture does not declare is still observed');
  assert.equal(assess(mergeObservation(null, undeclared.find(o => o.targetNodeId === 'service')), { graph: { document: { nodes, edges: [] } }, now: NOW })
    .factors.find(f => f.factor === 'not_declared_in_architecture').effect, 0);
  const observations = observationsFromProjection(projectTraceToArchitecture(chainTrace(), project, partialGraph), 'proj');
  assert.ok(!observations.some(o => o.sourceNodeId === 'api' || o.targetNodeId === 'api'));
  assert.ok(!observations.some(o => o.sourceNodeId === 'frontend' && o.targetNodeId === 'service'), 'a missing node must not be skipped over');
  const twins = { document: { nodes: [...nodes, { id: 'api-2', name: 'shop-api' }], edges: graph.document.edges } };
  assert.ok(!observationsFromProjection(projectTraceToArchitecture(chainTrace(), project, twins), 'proj').some(o => o.targetNodeId === 'api' || o.targetNodeId === 'api-2'));
});

test('confidence is explained by its factors and the state follows evidence, freshness and conflicts', () => {
  const pair = mergeObservation(null, observe(chainTrace()).find(o => o.targetNodeId === 'service'));
  const fresh = assess(pair, { graph, now: NOW });
  assert.equal(fresh.state, 'observed');
  assert.deepEqual(fresh.factors.map(f => f.factor), ['evidence_span_pair', 'declared_in_architecture']);
  assert.equal(fresh.confidence, 0.9);

  let repeated = pair;
  for (let i = 0; i < 15; i += 1) repeated = mergeObservation(repeated, { ...observe(chainTrace(`r${i}`)).find(o => o.targetNodeId === 'service') });
  assert.ok(assess(repeated, { graph, now: NOW }).factors.some(f => f.factor === 'repeated_observations'));

  const viaLb = assess(mergeObservation(null, observe(chainTrace()).find(o => o.sourceNodeId === 'web')), { graph, now: NOW });
  assert.ok(viaLb.factors.some(f => f.factor === 'unobserved_intermediate_hops' && f.nodeIds.includes('lb')));

  const stale = assess({ ...pair, lastSeen: NOW - 8 * DAY_MS }, { graph, now: NOW });
  assert.equal(stale.state, 'stale');
  assert.equal(stale.confidence, 0.45);
  assert.equal(assess({ ...pair, lastSeen: NOW - 31 * DAY_MS }, { graph, now: NOW }).state, 'expired');

  const rejectedGraph = { document: { nodes, edges: [edge('x', 'api', 'service', 'rejected')] } };
  const conflict = assess(pair, { graph: rejectedGraph, now: NOW });
  assert.equal(conflict.state, 'candidate');
  assert.deepEqual(conflict.conflicts, ['architecture_edge_rejected']);
});

test('decisions change the presentation, never the evidence', () => {
  const row = mergeObservation(null, observe(chainTrace()).find(o => o.targetNodeId === 'service'));
  const before = JSON.parse(JSON.stringify(row));
  const dismissedEarlier = assess(row, { graph, now: NOW, decision: { decision: 'dismissed', decidedAt: iso(NOW - DAY_MS) } });
  assert.equal(dismissedEarlier.state, 'dismissed');
  assert.deepEqual(dismissedEarlier.conflicts, ['observed_after_dismissal'], 'a dismissed relationship seen again is surfaced, not hidden');
  const dismissedNow = assess(row, { graph, now: NOW, decision: { decision: 'dismissed', decidedAt: iso(NOW) } });
  assert.deepEqual(dismissedNow.conflicts, []);
  const corrected = assess(row, { graph, now: NOW, decision: { decision: 'corrected', relationType: 'sends_async', decidedAt: iso(NOW) } });
  assert.equal(corrected.state, 'confirmed');
  assert.equal(corrected.relationType, 'sends_async');
  assert.deepEqual(row, before);
});

test('Architecture edges without traces are context: declared or inferred, never observed', () => {
  const observedPairs = new Set(['api\u0000service']);
  const withSuggested = { document: { nodes, edges: [...graph.document.edges, { id: 'g', sourceNodeId: 'api', targetNodeId: 'db', status: 'suggested', confidence: 0.4, evidence: [{ type: 'shared_name_tokens' }] }] } };
  const context = inventoryRelationships('proj', withSuggested, observedPairs);
  assert.ok(!context.some(c => c.sourceNodeId === 'api' && c.targetNodeId === 'service'), 'an observed pair is not repeated as inventory');
  assert.ok(context.every(c => c.observed === false));
  const inferred = context.find(c => c.targetNodeId === 'db' && c.sourceNodeId === 'api');
  assert.equal(inferred.state, 'inferred');
  assert.equal(inferred.origin, 'inference');
  assert.equal(context.find(c => c.sourceNodeId === 'lb').state, 'declared');
  assert.notEqual(dependencyKey('proj', 'a', 'b', 'calls'), dependencyKey('proj', 'a', 'b', 'queries'));
});

test('a database call to a VM without a database integration is a relationship to that VM, marked as unidentified (#463)', () => {
  const vmGraph = { document: { nodes: [{ id: 'api', name: 'shop-api' }, { id: 'vm', name: 'db-vm', resourceType: 'ec2', privateAddress: '10.0.3.14' }], edges: [] } };
  const trace = { traceId: 'v', links: [], truncated: false, spans: [
    { traceId: 'v', spanId: 'a', parentSpanId: '', serviceName: 'shop-api', name: 'op', kind: 2, statusCode: 0, resource: {}, attributes: {}, startTime: iso(NOW - 2000), endTime: iso(NOW - 1000) },
    { traceId: 'v', spanId: 'q', parentSpanId: 'a', serviceName: 'shop-api', name: 'query', kind: 3, statusCode: 0, resource: {},
      attributes: { 'db.system.name': 'postgresql', 'server.address': '10.0.3.14' }, startTime: iso(NOW - 2000), endTime: iso(NOW - 1000) },
  ] };
  const [observation] = observationsFromProjection(projectTraceToArchitecture(trace, project, vmGraph), 'proj');
  assert.deepEqual([observation.targetNodeId, observation.relationType, observation.hostedDatabase], ['vm', 'queries', { engine: 'postgresql', unidentified: true }]);
});
