'use strict';
// The Redis and MongoDB workload samples (#603), without a server: what they keep of INFO, of a
// Redis Cluster and of serverStatus and top, and that summarizeWorkload turns them into deltas.

const test = require('node:test');
const assert = require('node:assert/strict');
const { REDIS_COUNTERS, readRedisWorkloadSample } = require('../redis/workload');
const { MONGO_COUNTERS, readMongoWorkloadSample } = require('../mongo/workload');
const { summarizeWorkload } = require('../mysql/workload');

const info = ({ commands = 100, get = 60, usec = 1200, uptime = 50, hits = 10, misses = 5 } = {}) => [
  '# Server', 'redis_version:7.2.4', `uptime_in_seconds:${uptime}`,
  '# Clients', 'connected_clients:4', 'blocked_clients:1',
  '# Memory', 'used_memory:1048576', 'maxmemory:0',
  '# Stats', `total_commands_processed:${commands}`, `keyspace_hits:${hits}`, `keyspace_misses:${misses}`, 'evicted_keys:0', 'expired_keys:2',
  'total_connections_received:9', 'rejected_connections:0', 'total_net_input_bytes:100', 'total_net_output_bytes:200',
  '# Commandstats', `cmdstat_get:calls=${get},usec=${usec},usec_per_call=20.00,rejected_calls=0,failed_calls=0`, 'cmdstat_client|list:calls=2,usec=40,usec_per_call=20.00',
  '# Keyspace', 'db0:keys=12,expires=1,avg_ttl=0', 'db3:keys=3,expires=0,avg_ttl=0',
].join('\r\n');

const redisSession = text => async fn => fn(async command => { assert.equal(command, 'INFO'); return text; });

test('a Redis sample keeps INFO counters, gauges and commands by name only', async () => {
  const sample = await readRedisWorkloadSample(redisSession(info()));
  assert.deepEqual(sample.server, { engine: 'redis', version: '7.2.4' });
  assert.equal(sample.status.questions, 100);
  assert.equal(sample.status.threads_connected, 4);
  assert.equal(sample.status.threads_running, 1);
  assert.equal(sample.status.keys, 15);
  assert.equal(sample.status.uptime, 50);
  for (const name of REDIS_COUNTERS) assert.equal(typeof sample.status[name], 'number', name);
  assert.deepEqual(sample.digests.map(item => [item.text, item.calls, item.totalPs]), [['GET', 60, 1200e6], ['CLIENT LIST', 2, 40e6]]);
  assert.equal(sample.digestsReason, null);
  assert.deepEqual(sample.tables, []);
});

test('a Redis Cluster sample adds its masters up, with the youngest uptime', async () => {
  const masters = [{ host: 'a', port: 1 }, { host: 'b', port: 2 }];
  const texts = { a: info({ commands: 100, uptime: 500 }), b: info({ commands: 40, get: 10, uptime: 20 }) };
  const session = { cluster: { topology: async () => masters, nodeSession: (node, fn) => fn(async () => texts[node.host]) } };
  const sample = await readRedisWorkloadSample(session);
  assert.equal(sample.status.questions, 140);
  assert.equal(sample.status.uptime, 20);
  assert.equal(sample.server.masters, 2);
  assert.equal(sample.digests.find(item => item.text === 'GET').calls, 70);
});

test('Redis samples summarize into deltas, and CONFIG RESETSTAT does not go negative', async () => {
  const at = n => n * 300000;
  const samples = [];
  const digests = [];
  for (const [n, values] of [[0, { commands: 100, get: 60 }], [1, { commands: 400, get: 260, hits: 210, misses: 105 }], [2, { commands: 30, get: 5, hits: 1, misses: 1 }]]) {
    const sample = await readRedisWorkloadSample(redisSession(info({ ...values, uptime: 50 + n * 300 })));
    samples.push({ takenAt: at(n), uptime: sample.status.uptime, status: sample.status });
    digests.push(...sample.digests.map(item => ({ ...item, takenAt: at(n) })));
  }
  const summary = summarizeWorkload({ samples, digests, tables: [] }, { counters: REDIS_COUNTERS });
  assert.equal(summary.restarts, 0);
  for (const value of Object.values(summary.counters)) assert.ok(value >= 0);
  assert.equal(summary.counters.keyspace_hits, 200 + 1);
  assert.equal(summary.digests.find(item => item.text === 'GET').calls, 200 + 5);
});

test('a MongoDB sample keeps serverStatus numbers and top per user collection, never system ones', async () => {
  const commands = [];
  const mongo = {
    command: async (db, doc) => {
      commands.push([db, Object.keys(doc)[0]]);
      if (doc.serverStatus) {
        return {
          uptime: 900, version: '8.0.4', connections: { current: 7, available: 800 }, globalLock: { activeClients: { total: 2 } },
          opcounters: { insert: 5, query: 20, update: 3, delete: 1, getmore: 0, command: 71 },
          metrics: { queryExecutor: { scanned: 40, scannedObjects: 9000, collectionScans: { total: 12 } }, document: { returned: 30 } },
          opLatencies: { reads: { latency: 5000, ops: 20 }, writes: { latency: 900, ops: 9 } },
        };
      }
      return { totals: { note: 'all times in microseconds', 'shop.orders': { total: { time: 4000, count: 25 } }, 'admin.system.users': { total: { time: 9, count: 1 } }, 'shop.system.profile': { total: { time: 5, count: 1 } }, 'shop.idle': { total: { time: 0, count: 0 } } } };
    },
  };
  const sample = await readMongoWorkloadSample(async fn => fn(mongo, { version: '8.0.4' }));
  assert.deepEqual(commands, [['admin', 'serverStatus'], ['admin', 'top']]);
  assert.equal(sample.status.questions, 100);
  assert.equal(sample.status.scanned_objects, 9000);
  assert.equal(sample.status.threads_connected, 7);
  for (const name of MONGO_COUNTERS) assert.equal(typeof sample.status[name], 'number', name);
  assert.deepEqual(sample.digests.map(item => [item.schema, item.text, item.calls, item.totalPs]), [['shop', 'orders', 25, 4000e6]]);

  const refused = { command: async (_db, doc) => { if (doc.top) throw Object.assign(new Error('not authorized on admin to execute command { top: 1 }'), { kind: 'forbidden' }); return mongo.command('admin', doc); } };
  const limited = await readMongoWorkloadSample(async fn => fn(refused, {}));
  assert.deepEqual([limited.digests, limited.digestsReason], [[], 'forbidden']);
});
