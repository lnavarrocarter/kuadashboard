'use strict';

// Agents panel (#376): one summary per host agent from the gateway's registry and
// the agent's own recent samples. Pure: callers pass the agents, a reader of each
// agent's recent points (newest first, as queryMetrics returns them) and now.

const OVERVIEW_WINDOW_MS = 15 * 60 * 1000;
// Agents send every 10..3600 s (30 s by default); these bands describe what the
// operator sees, the per-integration status says why.
const FRESH_MS = 2 * 60 * 1000;
const DELAYED_MS = 10 * 60 * 1000;

const INTEGRATIONS = ['docker', 'nginx', 'iis', 'otlp_relay'];
const DATABASES = ['postgresql', 'mysql'];

function freshness(lastSeenAt, now) {
  const age = now - Date.parse(lastSeenAt);
  if (!Number.isFinite(age)) return 'unknown';
  if (age <= FRESH_MS) return 'fresh';
  if (age <= DELAYED_MS) return 'delayed';
  return 'offline';
}

const pointAttrs = point => point.attributes?.point || {};
const resourceAttrs = point => point.attributes?.resource || {};

// Newest value of a metric without point attributes.
function latest(points, name) {
  const point = points.find(p => p.metricName === name && !Object.keys(pointAttrs(p)).length);
  return point ? point.value : null;
}

// Points of `name` from the newest collection that reported it.
function newestGroup(points, name) {
  const first = points.find(p => p.metricName === name);
  return first ? points.filter(p => p.metricName === name && p.timestamp === first.timestamp) : [];
}

function countBy(points, attribute) {
  return Object.fromEntries(points.map(p => [pointAttrs(p)[attribute] || 'other', p.value]));
}

function integrationSummary(name, points) {
  if (name === 'nginx') {
    const current = countBy(newestGroup(points, 'nginx.connections_current'), 'state');
    return { requests: latest(points, 'nginx.requests'), activeConnections: current.active ?? null };
  }
  if (name === 'docker') {
    const containers = countBy(newestGroup(points, 'kua.docker.containers'), 'status');
    const monitored = new Set(newestGroup(points, 'container.cpu.time').map(p => pointAttrs(p)['container.id'])).size;
    return { containers, monitored };
  }
  if (name === 'otlp_relay') {
    const spans = countBy(newestGroup(points, 'kua.relay.spans'), 'outcome');
    return { forwarded: spans.forwarded ?? 0, failed: spans.failed ?? 0, rejected: spans.rejected ?? 0 };
  }
  const sites = new Set(newestGroup(points, 'iis.connections.current').map(p => pointAttrs(p)['iis.site'])).size;
  const pools = {};
  for (const point of newestGroup(points, 'iis.app_pool.state')) {
    const status = pointAttrs(point).status || 'other';
    pools[status] = (pools[status] || 0) + 1;
  }
  return { sites, appPools: pools };
}

// Database summaries come from the collection that reported the status.
function databaseSummary(engine, points) {
  const value = name => points.find(p => p.metricName === name && !pointAttrs(p)['db.namespace'] && !pointAttrs(p).state)?.value ?? null;
  if (engine === 'postgresql') {
    const connections = points.filter(p => p.metricName === 'postgresql.connection.count').reduce((sum, p) => sum + p.value, 0);
    const databases = new Set(points.filter(p => p.metricName === 'postgresql.commits').map(p => pointAttrs(p)['db.namespace'])).size;
    return { connections, maxConnections: value('postgresql.connection.max'), databases, uptimeSeconds: value('postgresql.uptime'),
      replicationLagSeconds: value('postgresql.replication.lag') };
  }
  return { connections: value('mysql.threads.connected'), maxConnections: value('mysql.connection.max'),
    running: value('mysql.threads.running'), slowQueries: value('mysql.slow_queries'), uptimeSeconds: value('mysql.uptime') };
}

// One entry per database instance: its newest status, the requirements reported
// with it and a summary of that same collection.
function databases(points) {
  const result = [];
  const seen = new Set();
  for (const status of points.filter(p => p.metricName === 'kua.integration.status' && DATABASES.includes(pointAttrs(p)['kua.integration']))) {
    const engine = pointAttrs(status)['kua.integration'];
    const instance = pointAttrs(status)['db.instance'];
    const key = `${engine}/${instance}`;
    if (!instance || seen.has(key)) continue;
    seen.add(key);
    const sameCollection = points.filter(p => p.timestamp === status.timestamp && pointAttrs(p)['db.instance'] === instance);
    const requirements = [...new Set(sameCollection.filter(p => p.metricName === 'kua.integration.requirement')
      .map(p => pointAttrs(p)['kua.requirement']).filter(Boolean))].sort();
    result.push({ name: engine, instance, status: pointAttrs(status).status || 'unknown', observedAt: status.timestamp,
      requirements, summary: databaseSummary(engine, sameCollection) });
  }
  return result.sort((a, b) => a.instance.localeCompare(b.instance));
}

function integrations(points) {
  const result = [];
  for (const name of INTEGRATIONS) {
    // queryMetrics is newest first: the first status point is the current one,
    // even if the status changed within the window.
    const status = points.find(p => p.metricName === 'kua.integration.status' && pointAttrs(p)['kua.integration'] === name);
    if (!status) continue;
    result.push({ name, status: pointAttrs(status).status || 'unknown', observedAt: status.timestamp, requirements: [], summary: integrationSummary(name, points) });
  }
  return [...result, ...databases(points)];
}

function summarizeAgent(agent, points, now) {
  const errors = newestGroup(points, 'kua.agent.collector.errors').map(p => pointAttrs(p)['error.type']).filter(Boolean).sort();
  return {
    id: agent.id,
    name: agent.name,
    version: agent.version,
    status: agent.status,
    lastSeenAt: agent.lastSeenAt,
    freshness: agent.status === 'revoked' ? 'revoked' : freshness(agent.lastSeenAt, now),
    sampledAt: points[0]?.timestamp || null,
    hostType: points.length ? resourceAttrs(points[0])['host.type'] || null : null,
    host: points.length ? {
      cpuUtilization: latest(points, 'system.cpu.utilization'),
      memoryUsage: latest(points, 'system.memory.usage'),
      memoryLimit: latest(points, 'system.memory.limit'),
      uptimeSeconds: latest(points, 'system.uptime'),
      agentMemory: latest(points, 'kua.agent.memory.usage'),
      bufferedBatches: latest(points, 'kua.agent.buffer.batches'),
      droppedBatches: latest(points, 'kua.agent.buffer.dropped'),
      collectorErrors: errors,
      runtimes: countBy(newestGroup(points, 'kua.runtime.processes'), 'process.runtime.name'),
    } : null,
    integrations: integrations(points),
  };
}

/**
 * @param agents     store.listAgents()
 * @param readPoints agentId → recent points of that agent, newest first
 */
function summarizeAgents(agents, readPoints, now = Date.now()) {
  const order = { fresh: 0, delayed: 1, offline: 2, unknown: 3, revoked: 4 };
  return agents
    .map(agent => summarizeAgent(agent, agent.status === 'revoked' ? [] : readPoints(agent.id), now))
    .sort((a, b) => order[a.freshness] - order[b.freshness] || a.name.localeCompare(b.name));
}

module.exports = { DELAYED_MS, FRESH_MS, OVERVIEW_WINDOW_MS, freshness, summarizeAgents };
