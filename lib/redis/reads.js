'use strict';
/**
 * lib/redis/reads.js
 * What KUA reads from Redis and Valkey at level 1 (#547): server metrics and key names, never a
 * value. The shapes follow lib/postgres/structure.js where they can, so the routes and the MCP
 * tools serve every engine:
 *
 *   readOverview(session)            the server, memory, clients, stats, persistence, keyspace
 *   readHealth(session)              slow commands (name and duration only), clients, latency
 *   scanKeys(session, { db, match, cursor, count })   key names with type, TTL and size
 *   readKeyspace(session, 'db3')     a first page of key names of one database, grouped by prefix
 *
 * SCAN stops once it has the asked count, or after MAX_SCAN_CALLS calls, and answers its cursor so
 * the next page continues; KEYS is never used. A SCAN batch cannot be cut without losing the keys
 * after the cut, so a page holds whole batches: up to SCAN_STEP keys more than asked. A SLOWLOG entry holds the command's arguments, which are
 * values: only the command name and the number of arguments leave this module.
 */

const MAX_KEYS = 1000;
const DEFAULT_KEYS = 100;
const MAX_SCAN_CALLS = 50;
const SCAN_STEP = 250;
const SLOWLOG_ENTRIES = 64;
const MAX_PATTERN_CHARS = 256;
const MAX_KEY_CHARS = 1024;

const num = value => (value === undefined || value === null || value === '' ? null : Number(value));

/** INFO text → { section: { field: value } }, with dbN lines of the keyspace as objects. */
function parseInfo(text) {
  const sections = {};
  let current = 'default';
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#')) { current = line.slice(1).trim().toLowerCase(); sections[current] = sections[current] || {}; continue; }
    const at = line.indexOf(':');
    if (at < 0) continue;
    const key = line.slice(0, at);
    const value = line.slice(at + 1);
    sections[current] = sections[current] || {};
    sections[current][key] = /^[a-z_]+=/.test(value) && value.includes(',')
      ? Object.fromEntries(value.split(',').map(pair => pair.split('=')))
      : value;
  }
  return sections;
}

/** CONFIG GET name → its value, or null where the server refuses it (managed services rename it). */
async function configGet(call, name) {
  try {
    const reply = await call('CONFIG', 'GET', name);
    return Array.isArray(reply) && reply.length >= 2 ? String(reply[1]) : null;
  } catch { return null; }
}

async function readOverview(session) {
  // Redis Cluster (#547): every master, put together (lib/redis/cluster.js).
  if (session.cluster) return require('./cluster').overview(session.cluster);
  return session(async (call, server) => {
    const info = parseInfo(await call('INFO', 'everything').catch(() => call('INFO')));
    const s = info.server || {};
    const m = info.memory || {};
    const c = info.clients || {};
    const st = info.stats || {};
    const p = info.persistence || {};
    const r = info.replication || {};
    const maxmemory = num(m.maxmemory) ?? num(await configGet(call, 'maxmemory'));
    const policy = m.maxmemory_policy || await configGet(call, 'maxmemory-policy');
    const hits = num(st.keyspace_hits) || 0;
    const misses = num(st.keyspace_misses) || 0;
    const keyspace = Object.entries(info.keyspace || {}).filter(([name]) => /^db\d+$/.test(name)).map(([name, value]) => ({
      db: Number(name.slice(2)), name, keys: num(value.keys) || 0, expires: num(value.expires) || 0, avgTtlMs: num(value.avg_ttl),
    })).sort((a, b) => a.db - b.db);
    return {
      server: {
        engine: server.engine, version: server.version, mode: s.redis_mode || server.mode, role: r.role || null, sentinel: server.sentinel || null,
        uptimeSeconds: num(s.uptime_in_seconds), os: s.os || null, processId: null,
        databases: num(await configGet(call, 'databases')),
      },
      memory: {
        usedBytes: num(m.used_memory), peakBytes: num(m.used_memory_peak), rssBytes: num(m.used_memory_rss), maxBytes: maxmemory || null,
        policy: policy || null, fragmentation: num(m.mem_fragmentation_ratio), datasetBytes: num(m.used_memory_dataset),
      },
      clients: { connected: num(c.connected_clients), blocked: num(c.blocked_clients), max: num(await configGet(call, 'maxclients')) },
      stats: {
        opsPerSecond: num(st.instantaneous_ops_per_sec), commands: num(st.total_commands_processed), connectionsReceived: num(st.total_connections_received),
        rejectedConnections: num(st.rejected_connections), hits, misses, hitRate: hits + misses ? hits / (hits + misses) : null,
        evictedKeys: num(st.evicted_keys), expiredKeys: num(st.expired_keys),
      },
      persistence: {
        loading: s.loading === '1' || p.loading === '1',
        rdbLastSaveAt: num(p.rdb_last_save_time) ? new Date(num(p.rdb_last_save_time) * 1000).toISOString() : null,
        rdbLastStatus: p.rdb_last_bgsave_status || null, rdbChangesSinceSave: num(p.rdb_changes_since_last_save),
        aofEnabled: p.aof_enabled === '1', aofLastStatus: p.aof_last_write_status || null,
        save: await configGet(call, 'save'),
      },
      replication: { role: r.role || null, connectedReplicas: num(r.connected_slaves), linkStatus: r.master_link_status || null },
      keyspace,
      readAt: new Date().toISOString(),
    };
  });
}

/** SLOWLOG entries without their arguments: id, when, how long, the command and how many args. */
function slowEntries(reply) {
  return (Array.isArray(reply) ? reply : []).map(entry => {
    const args = Array.isArray(entry[3]) ? entry[3] : [];
    return {
      id: Number(entry[0]), at: new Date(Number(entry[1]) * 1000).toISOString(), durationUs: Number(entry[2]),
      command: String(args[0] || '').toUpperCase().slice(0, 64), args: Math.max(0, args.length - 1),
      ...(entry[5] ? { client: String(entry[5]).slice(0, 64) } : {}),
    };
  });
}

/** CLIENT LIST summarized: how many, by command and by name, the oldest and the idle ones. Never addresses. */
function clientSummary(text) {
  const clients = String(text || '').split(/\r?\n/).filter(Boolean).map(line => Object.fromEntries(line.split(' ').map(pair => {
    const at = pair.indexOf('=');
    return [pair.slice(0, at), pair.slice(at + 1)];
  })));
  const count = (pick) => Object.entries(clients.reduce((acc, item) => { const key = pick(item) || '—'; acc[key] = (acc[key] || 0) + 1; return acc; }, {}))
    .map(([name, n]) => ({ name: name.slice(0, 64), count: n })).sort((a, b) => b.count - a.count).slice(0, 20);
  return {
    total: clients.length,
    byCommand: count(item => item.cmd),
    byName: count(item => item.name),
    blocked: clients.filter(item => /b/.test(item.flags || '')).length,
    idleOverHour: clients.filter(item => Number(item.idle) >= 3600).length,
    oldestAgeSeconds: clients.reduce((max, item) => Math.max(max, Number(item.age) || 0), 0),
  };
}

async function readHealth(session) {
  if (session.cluster) return require('./cluster').health(session.cluster);
  return session(async call => {
    const section = async read => {
      try { return { available: true, ...(await read()) }; } catch (error) {
        return { available: false, reason: error.kind === 'forbidden' || /NOPERM|unknown command/i.test(String(error.message)) ? 'forbidden' : 'failed' };
      }
    };
    const info = parseInfo(await call('INFO', 'everything').catch(() => call('INFO')));
    const slowlog = await section(async () => ({ items: slowEntries(await call('SLOWLOG', 'GET', SLOWLOG_ENTRIES)), total: Number(await call('SLOWLOG', 'LEN')), thresholdUs: num(await configGet(call, 'slowlog-log-slower-than')) }));
    const clients = await section(async () => clientSummary(await call('CLIENT', 'LIST')));
    const latency = await section(async () => ({ items: (await call('LATENCY', 'LATEST')).map(([event, at, latest, max]) => ({ event: String(event), at: new Date(Number(at) * 1000).toISOString(), latestMs: Number(latest), maxMs: Number(max) })) }));
    const memory = await section(async () => {
      const reply = await call('MEMORY', 'STATS');
      const fields = {};
      for (let i = 0; i + 1 < reply.length; i += 2) fields[String(reply[i])] = reply[i + 1];
      return { overheadBytes: num(fields['overhead.total']), datasetBytes: num(fields['dataset.bytes']), keys: num(fields['keys.count']), peakShare: num(fields['peak.percentage']) };
    });
    const m = info.memory || {};
    const st = info.stats || {};
    return {
      status: {
        usedMemoryBytes: num(m.used_memory), maxMemoryBytes: num(m.maxmemory), fragmentation: num(m.mem_fragmentation_ratio),
        connectedClients: num(info.clients?.connected_clients), blockedClients: num(info.clients?.blocked_clients),
        opsPerSecond: num(st.instantaneous_ops_per_sec), evictedKeys: num(st.evicted_keys), rejectedConnections: num(st.rejected_connections),
        uptimeSeconds: num(info.server?.uptime_in_seconds),
      },
      slowlog, clients, latency, memory,
      readAt: new Date().toISOString(),
    };
  });
}

/** Checks the inputs of a SCAN: a database number, a glob of plain characters, a cursor and a count. */
function scanInput({ db = 0, match = '*', cursor = '0', count = DEFAULT_KEYS } = {}) {
  const database = Number(db);
  if (!Number.isInteger(database) || database < 0 || database > 1000) throw Object.assign(new Error('"db" is a database number'), { kind: 'invalid_request' });
  const pattern = String(match || '*');
  if (pattern.length > MAX_PATTERN_CHARS || /[\r\n\0]/.test(pattern)) throw Object.assign(new Error(`"match" is a glob of at most ${MAX_PATTERN_CHARS} characters`), { kind: 'invalid_request' });
  if (!/^\d{1,20}$/.test(String(cursor))) throw Object.assign(new Error('"cursor" is the cursor a previous page answered'), { kind: 'invalid_request' });
  const limit = Math.min(MAX_KEYS, Math.max(1, Number.parseInt(count, 10) || DEFAULT_KEYS));
  return { db: database, match: pattern, cursor: String(cursor), limit };
}

/**
 * Key names of one database with their type, TTL (ms, -1 without one) and size in bytes, never their
 * values. Stops at limit keys or MAX_SCAN_CALLS calls: cursor '0' means the scan is complete.
 */
async function scanKeys(session, input = {}) {
  if (session.cluster) return require('./cluster').scan(session.cluster, input);
  const { db, match, cursor: start, limit } = scanInput(input);
  return session(async call => {
    await call('SELECT', db);
    const names = [];
    let cursor = start;
    let calls = 0;
    do {
      const [next, batch] = await call('SCAN', cursor, 'MATCH', match, 'COUNT', SCAN_STEP);
      cursor = String(next);
      calls += 1;
      // The whole batch: the cursor already points after it.
      for (const name of batch) names.push(String(name));
    } while (cursor !== '0' && names.length < limit && calls < MAX_SCAN_CALLS);
    const keys = [];
    // Sent together (the client pipelines them), 100 keys at a time.
    for (let start = 0; start < names.length; start += 100) {
      const chunk = names.slice(start, start + 100);
      const facts = await Promise.all(chunk.map(name => Promise.all([
        call('TYPE', name).catch(() => null),
        call('PTTL', name).catch(() => null),
        call('MEMORY', 'USAGE', name).catch(() => null),
      ])));
      chunk.forEach((name, index) => {
        const [type, ttlMs, bytes] = facts[index];
        keys.push({ name: name.length > MAX_KEY_CHARS ? `${name.slice(0, MAX_KEY_CHARS)}…` : name, type: type === 'none' ? null : type, ttlMs: ttlMs === null ? null : Number(ttlMs), bytes: bytes === null ? null : Number(bytes) });
      });
    }
    return { db, match, keys: keys.filter(key => key.type), cursor, done: cursor === '0', scanCalls: calls, readAt: new Date().toISOString() };
  });
}

/** The prefix of a key name up to its first separator (":" "." "/" "|"), to group keys. */
function prefixOf(name) {
  const at = String(name).search(/[:./|]/);
  return at > 0 ? String(name).slice(0, at) : null;
}

/** describe_database for Redis: one page of key names of a database and their prefixes. */
async function readKeyspace(session, name) {
  const match = /^db(\d{1,4})$/.exec(String(name || ''));
  if (!match) throw Object.assign(new Error('A Redis database is named db0, db1…'), { kind: 'invalid_schema' });
  const page = await scanKeys(session, { db: Number(match[1]), count: 200 });
  const groups = {};
  for (const key of page.keys) {
    const prefix = prefixOf(key.name) || '(no prefix)';
    groups[prefix] = groups[prefix] || { prefix, keys: 0, bytes: 0, withoutTtl: 0, types: {} };
    const group = groups[prefix];
    group.keys += 1;
    group.bytes += key.bytes || 0;
    if (key.ttlMs === -1) group.withoutTtl += 1;
    group.types[key.type] = (group.types[key.type] || 0) + 1;
  }
  return { schema: name, db: page.db, keys: page.keys, prefixes: Object.values(groups).sort((a, b) => b.keys - a.keys), cursor: page.cursor, complete: page.done, readAt: page.readAt };
}

module.exports = { DEFAULT_KEYS, MAX_KEYS, MAX_SCAN_CALLS, SCAN_STEP, clientSummary, parseInfo, prefixOf, readHealth, readKeyspace, readOverview, scanInput, scanKeys, slowEntries };
