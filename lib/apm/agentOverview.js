'use strict';

// Agents panel (#376): one summary per host agent from the gateway's registry and
// the agent's own recent samples. Pure: callers pass the agents, a reader of each
// agent's recent points (newest first, as queryMetrics returns them) and now.

const OVERVIEW_WINDOW_MS = 15 * 60 * 1000;
// Agents send every 10..3600 s (30 s by default); these bands describe what the
// operator sees, the per-integration status says why.
const FRESH_MS = 2 * 60 * 1000;
const DELAYED_MS = 10 * 60 * 1000;

const INTEGRATIONS = ['docker', 'nginx', 'iis'];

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
  const sites = new Set(newestGroup(points, 'iis.connections.current').map(p => pointAttrs(p)['iis.site'])).size;
  const pools = {};
  for (const point of newestGroup(points, 'iis.app_pool.state')) {
    const status = pointAttrs(point).status || 'other';
    pools[status] = (pools[status] || 0) + 1;
  }
  return { sites, appPools: pools };
}

function integrations(points) {
  const result = [];
  for (const name of INTEGRATIONS) {
    // queryMetrics is newest first: the first status point is the current one,
    // even if the status changed within the window.
    const status = points.find(p => p.metricName === 'kua.integration.status' && pointAttrs(p)['kua.integration'] === name);
    if (!status) continue;
    result.push({ name, status: pointAttrs(status).status || 'unknown', observedAt: status.timestamp, summary: integrationSummary(name, points) });
  }
  return result;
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
