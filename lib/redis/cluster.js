'use strict';
/**
 * lib/redis/cluster.js
 * Redis Cluster reads (#547): the reads of lib/redis/reads.js on every master, put together.
 * reads.js hands a session over here when the session carries `cluster` (lib/redis/client.js):
 *
 *   overview(cluster)               the sums of every master, with a row per node
 *   health(cluster)                 slow log entries and latency events of every master, with their node
 *   scan(cluster, input)            SCAN master by master; the cursor is "<master index>-<cursor>"
 *
 * Masters are read MAX_PARALLEL at a time. Replicas are not read: they hold the same keys.
 */

const MAX_PARALLEL = 4;
const MAX_MASTERS = 64;
const SLOWLOG_ENTRIES = 64;

async function eachMaster(cluster, read) {
  const masters = (await cluster.topology()).slice(0, MAX_MASTERS);
  const results = new Array(masters.length);
  let next = 0;
  async function worker() {
    while (next < masters.length) {
      const index = next++;
      const node = masters[index];
      const session = fn => cluster.nodeSession(node, fn);
      try { results[index] = { node, value: await read(session, node) }; } catch (error) { results[index] = { node, error }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL, masters.length) }, worker));
  // One master that does not answer fails the read: the sums would be wrong without saying so.
  const failed = results.find(item => item.error);
  if (failed) throw failed.error;
  return results;
}

const address = node => `${node.host}:${node.port}`;
const slotCount = node => node.slots.reduce((sum, [start, end]) => sum + end - start + 1, 0);
const sum = (items, pick) => items.reduce((total, item) => total + (Number(pick(item)) || 0), 0);

async function overview(cluster) {
  const { readOverview } = require('./reads');
  const results = await eachMaster(cluster, session => readOverview(session));
  const parts = results.map(item => item.value);
  const first = parts[0];
  const maxes = parts.map(part => part.memory.maxBytes);
  const hits = sum(parts, part => part.stats.hits);
  const misses = sum(parts, part => part.stats.misses);
  const keys = sum(parts, part => part.keyspace.find(db => db.db === 0)?.keys);
  const expires = sum(parts, part => part.keyspace.find(db => db.db === 0)?.expires);
  return {
    server: { ...first.server, mode: 'cluster', databases: 1, masters: parts.length, uptimeSeconds: Math.min(...parts.map(part => part.server.uptimeSeconds || 0)) },
    memory: {
      usedBytes: sum(parts, part => part.memory.usedBytes), peakBytes: sum(parts, part => part.memory.peakBytes), rssBytes: sum(parts, part => part.memory.rssBytes),
      maxBytes: maxes.every(Boolean) ? sum(parts, part => part.memory.maxBytes) : null,
      policy: first.memory.policy, fragmentation: Math.max(...parts.map(part => part.memory.fragmentation || 0)) || null, datasetBytes: sum(parts, part => part.memory.datasetBytes),
    },
    clients: { connected: sum(parts, part => part.clients.connected), blocked: sum(parts, part => part.clients.blocked), max: Math.min(...parts.map(part => part.clients.max || Infinity)) },
    stats: {
      opsPerSecond: sum(parts, part => part.stats.opsPerSecond), commands: sum(parts, part => part.stats.commands), connectionsReceived: sum(parts, part => part.stats.connectionsReceived),
      rejectedConnections: sum(parts, part => part.stats.rejectedConnections), hits, misses, hitRate: hits + misses ? hits / (hits + misses) : null,
      evictedKeys: sum(parts, part => part.stats.evictedKeys), expiredKeys: sum(parts, part => part.stats.expiredKeys),
    },
    persistence: {
      ...first.persistence,
      // The worst of the masters: one failing save is a failing cluster.
      rdbLastStatus: parts.some(part => part.persistence.rdbLastStatus === 'err') ? 'err' : first.persistence.rdbLastStatus,
      aofLastStatus: parts.some(part => part.persistence.aofLastStatus === 'err') ? 'err' : first.persistence.aofLastStatus,
      loading: parts.some(part => part.persistence.loading),
    },
    replication: { role: 'master', connectedReplicas: sum(parts, part => part.replication.connectedReplicas), linkStatus: null },
    keyspace: keys ? [{ db: 0, name: 'db0', keys, expires, avgTtlMs: null }] : [],
    nodes: results.map(({ node, value }) => ({
      address: address(node), id: node.id, slots: slotCount(node), version: value.server.version,
      usedBytes: value.memory.usedBytes, maxBytes: value.memory.maxBytes, keys: value.keyspace.find(db => db.db === 0)?.keys || 0,
      clients: value.clients.connected, opsPerSecond: value.stats.opsPerSecond, connectedReplicas: value.replication.connectedReplicas,
    })),
    readAt: new Date().toISOString(),
  };
}

async function health(cluster) {
  const { readHealth } = require('./reads');
  const results = await eachMaster(cluster, session => readHealth(session));
  const parts = results.map(item => ({ node: address(item.node), ...item.value }));
  const all = name => parts.every(part => part[name].available);
  const byCommand = {};
  for (const part of parts) for (const item of part.clients.byCommand || []) byCommand[item.name] = (byCommand[item.name] || 0) + item.count;
  return {
    status: {
      usedMemoryBytes: sum(parts, part => part.status.usedMemoryBytes), connectedClients: sum(parts, part => part.status.connectedClients),
      blockedClients: sum(parts, part => part.status.blockedClients), opsPerSecond: sum(parts, part => part.status.opsPerSecond),
      evictedKeys: sum(parts, part => part.status.evictedKeys), rejectedConnections: sum(parts, part => part.status.rejectedConnections),
      fragmentation: Math.max(...parts.map(part => part.status.fragmentation || 0)) || null, uptimeSeconds: Math.min(...parts.map(part => part.status.uptimeSeconds || 0)),
    },
    slowlog: all('slowlog')
      ? {
        available: true,
        items: parts.flatMap(part => part.slowlog.items.map(item => ({ ...item, node: part.node }))).sort((a, b) => b.at.localeCompare(a.at)).slice(0, SLOWLOG_ENTRIES),
        total: sum(parts, part => part.slowlog.total), thresholdUs: parts[0].slowlog.thresholdUs,
      }
      : { available: false, reason: parts.find(part => !part.slowlog.available).slowlog.reason },
    clients: all('clients')
      ? {
        available: true, total: sum(parts, part => part.clients.total), blocked: sum(parts, part => part.clients.blocked), idleOverHour: sum(parts, part => part.clients.idleOverHour),
        byCommand: Object.entries(byCommand).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, 20), byName: [],
        oldestAgeSeconds: Math.max(...parts.map(part => part.clients.oldestAgeSeconds || 0)),
      }
      : { available: false, reason: parts.find(part => !part.clients.available).clients.reason },
    latency: all('latency')
      ? { available: true, items: parts.flatMap(part => part.latency.items.map(item => ({ ...item, node: part.node }))) }
      : { available: false, reason: parts.find(part => !part.latency.available).latency.reason },
    memory: all('memory') ? { available: true, keys: sum(parts, part => part.memory.keys), datasetBytes: sum(parts, part => part.memory.datasetBytes) } : { available: false, reason: 'failed' },
    readAt: new Date().toISOString(),
  };
}

/** "<master index>-<cursor>", or "0" to start. */
function clusterCursor(text) {
  const value = String(text ?? '0');
  if (value === '0') return { index: 0, cursor: '0' };
  const match = /^(\d{1,3})-(\d{1,20})$/.exec(value);
  if (!match) throw Object.assign(new Error('"cursor" is the cursor a previous page answered'), { kind: 'invalid_request' });
  return { index: Number(match[1]), cursor: match[2] };
}

async function scan(cluster, input = {}) {
  const { scanInput, scanKeys } = require('./reads');
  if (Number(input.db ?? 0) !== 0) throw Object.assign(new Error('Redis Cluster has database 0 only'), { kind: 'invalid_request' });
  const position = clusterCursor(input.cursor);
  const { match, limit } = scanInput({ ...input, cursor: '0' });
  const masters = (await cluster.topology()).slice(0, MAX_MASTERS);
  const keys = [];
  let { index, cursor } = position;
  let calls = 0;
  // Like one server, a page stops after MAX_SCAN_CALLS calls even when the pattern matches little.
  const { MAX_SCAN_CALLS } = require('./reads');
  while (index < masters.length && keys.length < limit && calls < MAX_SCAN_CALLS) {
    const node = masters[index];
    const page = await scanKeys(fn => cluster.nodeSession(node, fn), { db: 0, match, cursor, count: limit - keys.length });
    keys.push(...page.keys);
    calls += page.scanCalls;
    if (page.done) { index += 1; cursor = '0'; } else cursor = page.cursor;
  }
  const done = index >= masters.length;
  return { db: 0, match, keys, cursor: done ? '0' : `${index}-${cursor}`, done, scanCalls: calls, readAt: new Date().toISOString() };
}

module.exports = { clusterCursor, health, overview, scan };
