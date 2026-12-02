'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { freshness, summarizeAgents } = require('./agentOverview');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const at = secondsAgo => new Date(NOW - secondsAgo * 1000).toISOString();
const point = (metricName, value, timestamp, attrs = {}) => ({
  metricName, value, timestamp, attributes: { resource: { 'host.type': 'linux' }, point: attrs },
});

test('freshness bands follow the last heartbeat', () => {
  assert.equal(freshness(at(30), NOW), 'fresh');
  assert.equal(freshness(at(300), NOW), 'delayed');
  assert.equal(freshness(at(3600), NOW), 'offline');
  assert.equal(freshness('not a date', NOW), 'unknown');
});

test('summarizes host metrics and the current status of each integration', () => {
  const newest = at(10);
  const older = at(40);
  const points = [
    point('kua.integration.status', 1, newest, { 'kua.integration': 'docker', status: 'ok' }),
    point('kua.integration.status', 1, newest, { 'kua.integration': 'nginx', status: 'unreachable' }),
    point('kua.docker.containers', 2, newest, { status: 'running' }),
    point('kua.docker.containers', 1, newest, { status: 'exited' }),
    point('container.cpu.time', 4, newest, { 'container.id': 'aaaaaaaaaaaa', 'container.name': 'web' }),
    point('container.cpu.time', 9, newest, { 'container.id': 'bbbbbbbbbbbb', 'container.name': 'db' }),
    point('system.memory.usage', 100, newest),
    point('system.memory.limit', 400, newest),
    point('system.cpu.utilization', 0.25, newest),
    point('kua.agent.memory.usage', 12, newest),
    point('kua.agent.collector.errors', 1, newest, { 'error.type': 'disk_unavailable' }),
    // An older status must not win over the newest one.
    point('kua.integration.status', 1, older, { 'kua.integration': 'docker', status: 'forbidden' }),
    point('nginx.requests', 50, older),
  ];
  const [summary] = summarizeAgents([{ id: 'a1', name: 'web-01', version: '0.1.0', status: 'active', lastSeenAt: at(10) }], () => points, NOW);
  assert.equal(summary.freshness, 'fresh');
  assert.equal(summary.hostType, 'linux');
  assert.deepEqual(summary.host, { cpuUtilization: 0.25, memoryUsage: 100, memoryLimit: 400, uptimeSeconds: null,
    agentMemory: 12, bufferedBatches: null, droppedBatches: null, collectorErrors: ['disk_unavailable'], runtimes: {} });
  assert.deepEqual(summary.integrations.map(i => [i.name, i.status]), [['docker', 'ok'], ['nginx', 'unreachable']]);
  assert.deepEqual(summary.integrations[0].summary, { containers: { running: 2, exited: 1 }, monitored: 2 });
  assert.deepEqual(summary.integrations[1].summary, { requests: 50, activeConnections: null });
});

test('IIS summary counts sites and application pools by state', () => {
  const t = at(5);
  const points = [
    point('kua.integration.status', 1, t, { 'kua.integration': 'iis', status: 'ok' }),
    point('iis.connections.current', 3, t, { 'iis.site': 'Default Web Site' }),
    point('iis.connections.current', 0, t, { 'iis.site': 'Intranet' }),
    point('iis.app_pool.state', 1, t, { 'iis.app_pool': 'DefaultAppPool', status: 'running' }),
    point('iis.app_pool.state', 1, t, { 'iis.app_pool': 'Old', status: 'stopped' }),
    point('iis.app_pool.state', 1, t, { 'iis.app_pool': 'Api', status: 'running' }),
  ];
  const [summary] = summarizeAgents([{ id: 'w', name: 'iis-01', status: 'active', lastSeenAt: t }], () => points, NOW);
  assert.deepEqual(summary.integrations[0].summary, { sites: 2, appPools: { running: 2, stopped: 1 } });
});

test('orders agents by freshness and never reads points of revoked agents', () => {
  const read = [];
  const agents = [
    { id: 'old', name: 'b-offline', status: 'active', lastSeenAt: at(7200) },
    { id: 'gone', name: 'a-revoked', status: 'revoked', lastSeenAt: at(10) },
    { id: 'new', name: 'c-fresh', status: 'active', lastSeenAt: at(5) },
  ];
  const result = summarizeAgents(agents, id => { read.push(id); return []; }, NOW);
  assert.deepEqual(result.map(a => [a.name, a.freshness]), [['c-fresh', 'fresh'], ['b-offline', 'offline'], ['a-revoked', 'revoked']]);
  assert.deepEqual(read.sort(), ['new', 'old']);
  assert.equal(result[0].host, null);
  assert.deepEqual(result[0].integrations, []);
});

test('reports each database instance with its newest status, requirements and summary', () => {
  const newest = at(20);
  const older = at(80);
  const db = (name, value, timestamp, attrs = {}) => point(name, value, timestamp, { 'db.instance': 'main-pg', 'db.system.name': 'postgresql', ...attrs });
  const points = [
    db('kua.integration.status', 1, newest, { 'kua.integration': 'postgresql', status: 'partial' }),
    db('kua.integration.requirement', 1, newest, { 'kua.integration': 'postgresql', 'kua.requirement': 'pg_monitor' }),
    db('postgresql.connection.count', 3, newest, { state: 'active' }),
    db('postgresql.connection.count', 5, newest, { state: 'idle' }),
    db('postgresql.connection.max', 100, newest),
    db('postgresql.commits', 9, newest, { 'db.namespace': 'app' }),
    db('postgresql.commits', 1, newest, { 'db.namespace': 'postgres' }),
    point('kua.integration.status', 1, newest, { 'kua.integration': 'mysql', status: 'forbidden', 'db.instance': 'shop', 'db.system.name': 'mysql' }),
    point('kua.integration.requirement', 1, newest, { 'kua.integration': 'mysql', 'kua.requirement': 'authentication', 'db.instance': 'shop', 'db.system.name': 'mysql' }),
    // An older collection of the same instance must not win.
    db('kua.integration.status', 1, older, { 'kua.integration': 'postgresql', status: 'forbidden' }),
  ];
  const [summary] = summarizeAgents([{ id: 'd', name: 'db-01', status: 'active', lastSeenAt: newest }], () => points, NOW);
  assert.deepEqual(summary.integrations.map(i => [i.name, i.instance, i.status, i.requirements]),
    [['postgresql', 'main-pg', 'partial', ['pg_monitor']], ['mysql', 'shop', 'forbidden', ['authentication']]]);
  assert.deepEqual(summary.integrations[0].summary, { connections: 8, maxConnections: 100, databases: 2, uptimeSeconds: null, replicationLagSeconds: null });
});

test('summarizes the OTLP relay and the Java/Python processes found on the host', () => {
  const t = at(5);
  const points = [
    point('kua.integration.status', 1, t, { 'kua.integration': 'otlp_relay', status: 'ok' }),
    point('kua.relay.spans', 120, t, { outcome: 'forwarded' }),
    point('kua.relay.spans', 0, t, { outcome: 'failed' }),
    point('kua.relay.spans', 2, t, { outcome: 'rejected' }),
    point('kua.runtime.processes', 2, t, { 'process.runtime.name': 'java' }),
    point('kua.runtime.processes', 0, t, { 'process.runtime.name': 'python' }),
  ];
  const [summary] = summarizeAgents([{ id: 'r', name: 'app-01', status: 'active', lastSeenAt: t }], () => points, NOW);
  assert.deepEqual(summary.integrations.map(i => [i.name, i.status, i.summary]), [['otlp_relay', 'ok', { forwarded: 120, failed: 0, rejected: 2 }]]);
  assert.deepEqual(summary.host.runtimes, { java: 2, python: 0 });
});
