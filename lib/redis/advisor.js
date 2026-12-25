'use strict';
/**
 * lib/redis/advisor.js
 * Deterministic findings for a Redis or Valkey connection (#547), with the same shape as the MySQL
 * and PostgreSQL advisors ({ findings, passed, sources }). Level 1: metrics and key names only.
 *
 *   readRedisAdvisorFacts(session)   INFO, the slow log (names and durations) and a sample of keys
 *   evaluateRedisAdvisor({ facts, production, workload })
 *
 * workload is the recorded history of the window (lib/redis/workload.js, #603), or null: evictions,
 * hit rate and slow commands in that window, not since the server started.
 *
 * The key sample is one SCAN page per database (at most 200 keys each, 1,000 in all): big keys and
 * keys without TTL are what that sample shows, said as such. Suggestions are for the person to
 * review; KUA does not run them.
 */

const { readHealth, readOverview, scanKeys } = require('./reads');

const MAX_ITEMS = 20;
const SAMPLE_PER_DB = 200;
const SAMPLE_TOTAL = 1000;
const BIG_KEY_BYTES = 10 * 1024 * 1024;
const SLOW_US = 100 * 1000;
// A command slower than this on average, over enough calls, in the window.
const SLOW_AVERAGE_MS = 1;
const MIN_CALLS = 100;
const MIN_LOOKUPS = 1000;

function finding(id, severity, category, { params = {}, items = [], suggestions = [] } = {}) {
  return { id, severity, category, params, count: items.length, items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS, suggestions: suggestions.slice(0, MAX_ITEMS) };
}

async function readRedisAdvisorFacts(session) {
  const overview = await readOverview(session);
  const health = await readHealth(session);
  const sample = [];
  let reason = null;
  for (const db of overview.keyspace) {
    if (sample.length >= SAMPLE_TOTAL) break;
    try {
      const page = await scanKeys(session, { db: db.db, count: Math.min(SAMPLE_PER_DB, SAMPLE_TOTAL - sample.length) });
      sample.push(...page.keys.map(key => ({ ...key, db: db.db })));
    } catch (error) { reason = error.kind === 'forbidden' ? 'forbidden' : 'failed'; }
  }
  return { overview, health, sample, sampleReason: reason };
}

/** A key name as a finding shows it: database, name, type and size. */
const keyItem = key => ({ db: key.db, key: key.name, type: key.type, bytes: key.bytes, ttlMs: key.ttlMs });

function evaluateRedisAdvisor({ facts, production = false, workload = null }) {
  const findings = [];
  const passed = [];
  const sources = [];
  const check = (id, result) => (result ? findings.push(result) : passed.push(id));
  const { overview, health, sample } = facts;
  // Redis Cluster (#547): a master fills up on its own; the memory checks look at the fullest one.
  const fullest = (overview.nodes || []).filter(node => node.maxBytes).sort((a, b) => b.usedBytes / b.maxBytes - a.usedBytes / a.maxBytes)[0];
  const memory = fullest ? { ...overview.memory, usedBytes: fullest.usedBytes, maxBytes: fullest.maxBytes } : (overview.memory || {});
  const stats = overview.stats || {};

  // ── Memory ──────────────────────────────────────────────────────────────────
  if (memory.maxBytes) {
    const share = memory.usedBytes / memory.maxBytes;
    check('redis_memory_near_max', share >= 0.9 ? finding('redis_memory_near_max', share >= 0.97 ? 'high' : 'medium', 'configuration', {
      params: { usedBytes: memory.usedBytes, maxBytes: memory.maxBytes, share: Math.round(share * 1000) / 10, policy: memory.policy },
      suggestions: ['CONFIG SET maxmemory <larger value>  # or remove keys that have no TTL'],
    }) : null);
    // At maxmemory, noeviction refuses every write instead of removing keys.
    check('redis_noeviction', memory.policy === 'noeviction' && share >= 0.75 ? finding('redis_noeviction', 'medium', 'configuration', {
      params: { share: Math.round(share * 1000) / 10 },
      suggestions: ['CONFIG SET maxmemory-policy allkeys-lru  # if every key can be rebuilt; volatile-lru only removes keys with a TTL'],
    }) : null);
  } else {
    // Without maxmemory a cache grows until the machine runs out of memory.
    check('redis_no_maxmemory', finding('redis_no_maxmemory', production ? 'medium' : 'low', 'configuration', {
      params: { usedBytes: memory.usedBytes },
      suggestions: ['CONFIG SET maxmemory <bytes>'],
    }));
  }
  check('redis_evictions', (stats.evictedKeys || 0) > 0 ? finding('redis_evictions', 'medium', 'configuration', {
    params: { evicted: stats.evictedKeys, policy: memory.policy, uptimeSeconds: overview.server.uptimeSeconds },
  }) : null);
  // Fragmentation is only meaningful with enough memory in use.
  check('redis_fragmentation', memory.fragmentation >= 1.5 && memory.usedBytes >= 100 * 1024 * 1024 ? finding('redis_fragmentation', 'low', 'configuration', {
    params: { ratio: memory.fragmentation, rssBytes: memory.rssBytes, usedBytes: memory.usedBytes },
    suggestions: ['CONFIG SET activedefrag yes'],
  }) : null);

  // ── Keys (from the sample) ─────────────────────────────────────────────────────
  if (facts.sampleReason && !sample.length) sources.push({ id: 'keys', reason: facts.sampleReason });
  else {
    const big = sample.filter(key => (key.bytes || 0) >= BIG_KEY_BYTES).sort((a, b) => b.bytes - a.bytes);
    check('redis_big_keys', big.length ? finding('redis_big_keys', 'medium', 'keys', {
      params: { thresholdBytes: BIG_KEY_BYTES, sampled: sample.length },
      items: big.map(keyItem),
    }) : null);
    // Keys without a TTL, when the eviction policy only removes keys with one.
    const keys = overview.keyspace.reduce((sum, db) => sum + db.keys, 0);
    const expires = overview.keyspace.reduce((sum, db) => sum + db.expires, 0);
    const volatile = /^volatile-/.test(memory.policy || '');
    check('redis_keys_without_ttl', volatile && keys >= 100 && expires / keys < 0.5 ? finding('redis_keys_without_ttl', 'medium', 'keys', {
      params: { keys, withTtl: expires, policy: memory.policy, share: Math.round((1 - expires / keys) * 1000) / 10 },
      items: sample.filter(key => key.ttlMs === -1).slice(0, MAX_ITEMS).map(keyItem),
      suggestions: ['EXPIRE <key> <seconds>  # for keys that are a cache'],
    }) : null);
  }

  // ── Slow commands and clients ─────────────────────────────────────────────────
  if (health.slowlog?.available) {
    const slow = health.slowlog.items.filter(entry => entry.durationUs >= SLOW_US);
    const byCommand = Object.values(slow.reduce((acc, entry) => {
      acc[entry.command] = acc[entry.command] || { command: entry.command, count: 0, maxUs: 0 };
      acc[entry.command].count += 1;
      acc[entry.command].maxUs = Math.max(acc[entry.command].maxUs, entry.durationUs);
      return acc;
    }, {})).sort((a, b) => b.maxUs - a.maxUs);
    check('redis_slow_commands', byCommand.length ? finding('redis_slow_commands', byCommand.some(item => item.maxUs >= 1000 * 1000) ? 'high' : 'medium', 'queries', {
      params: { thresholdUs: SLOW_US },
      items: byCommand,
    }) : null);
    // Commands that walk the whole keyspace block the server while they run.
    const blocking = health.slowlog.items.filter(entry => ['KEYS', 'FLUSHALL', 'FLUSHDB', 'SMEMBERS', 'HGETALL', 'LRANGE', 'SORT'].includes(entry.command));
    check('redis_blocking_commands', blocking.some(entry => entry.command === 'KEYS') ? finding('redis_blocking_commands', 'medium', 'queries', {
      items: [...new Set(blocking.map(entry => entry.command))].map(command => ({ command, count: blocking.filter(entry => entry.command === command).length })),
      suggestions: ['Use SCAN with a COUNT instead of KEYS'],
    }) : null);
  } else sources.push({ id: 'slowlog', reason: health.slowlog?.reason || 'failed' });
  if (overview.clients.max) {
    const share = overview.clients.connected / overview.clients.max;
    check('redis_connections_near_max', share >= 0.8 ? finding('redis_connections_near_max', share >= 0.95 ? 'high' : 'medium', 'configuration', {
      params: { connected: overview.clients.connected, max: overview.clients.max, share: Math.round(share * 1000) / 10 },
    }) : null);
  }
  check('redis_rejected_connections', (stats.rejectedConnections || 0) > 0 ? finding('redis_rejected_connections', 'medium', 'configuration', {
    params: { rejected: stats.rejectedConnections },
  }) : null);

  // ── Persistence ──────────────────────────────────────────────────────────────
  const persistence = overview.persistence || {};
  check('redis_persistence_failed', persistence.rdbLastStatus === 'err' || persistence.aofLastStatus === 'err' ? finding('redis_persistence_failed', 'high', 'availability', {
    params: { rdb: persistence.rdbLastStatus, aof: persistence.aofLastStatus },
  }) : null);
  // A production server that keeps nothing on disk loses every key when it restarts.
  if (production) {
    check('redis_no_persistence', !persistence.aofEnabled && persistence.save === '' ? finding('redis_no_persistence', 'medium', 'availability', {
      suggestions: ['CONFIG SET appendonly yes'],
    }) : null);
  }
  const hitRate = stats.hitRate;
  check('redis_low_hit_rate', hitRate !== null && hitRate !== undefined && stats.hits + stats.misses >= 10000 && hitRate < 0.8 ? finding('redis_low_hit_rate', 'low', 'configuration', {
    params: { hitRate: Math.round(hitRate * 1000) / 10, hits: stats.hits, misses: stats.misses },
  }) : null);

  // ── The recorded workload of the window (#603) ─────────────────────────────────
  if (!workload?.enough) sources.push({ id: 'workload', reason: workload ? 'not_enough_samples' : 'not_recorded' });
  else {
    const counters = workload.counters || {};
    const hours = Math.round((workload.seconds / 3600) * 10) / 10;
    check('redis_load_evictions', (counters.evicted_keys || 0) > 0 ? finding('redis_load_evictions', 'medium', 'configuration', {
      params: { evicted: counters.evicted_keys, hours, policy: memory.policy },
      suggestions: ['CONFIG SET maxmemory <larger value>  # or give the keys that are a cache a TTL'],
    }) : null);
    const lookups = (counters.keyspace_hits || 0) + (counters.keyspace_misses || 0);
    const windowRate = lookups ? counters.keyspace_hits / lookups : null;
    check('redis_load_hit_rate', lookups >= MIN_LOOKUPS && windowRate < 0.8 ? finding('redis_load_hit_rate', 'low', 'configuration', {
      params: { hitRate: Math.round(windowRate * 1000) / 10, hits: counters.keyspace_hits, misses: counters.keyspace_misses, hours },
    }) : null);
    const slow = (workload.digests || []).filter(item => item.calls >= MIN_CALLS && item.avgMs >= SLOW_AVERAGE_MS)
      .map(item => ({ command: item.text, calls: item.calls, avgMs: item.avgMs, share: item.share }));
    check('redis_load_slow_commands', slow.length ? finding('redis_load_slow_commands', slow.some(item => item.share >= 0.5) ? 'medium' : 'low', 'queries', {
      params: { thresholdMs: SLOW_AVERAGE_MS, hours },
      items: slow,
    }) : null);
    check('redis_restarted', workload.restarts ? finding('redis_restarted', 'low', 'availability', { params: { restarts: workload.restarts, hours } }) : null);
  }

  const rank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
  return { findings, passed, sources: [...sources, { id: 'keys_sample', reason: 'sample', sampled: sample.length }], server: overview.server, uptimeSeconds: overview.server.uptimeSeconds || 0 };
}

module.exports = { BIG_KEY_BYTES, evaluateRedisAdvisor, readRedisAdvisorFacts };
