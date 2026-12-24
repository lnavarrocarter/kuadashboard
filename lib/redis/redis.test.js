'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyRedisError, commandName, createRedisClient, serverOf } = require('./client');
const { clientSummary, parseInfo, prefixOf, scanInput, slowEntries } = require('./reads');
const { evaluateRedisAdvisor } = require('./advisor');

test('INFO text parses into sections, with the keyspace as objects', () => {
  const info = parseInfo('# Server\r\nredis_version:7.2.5\r\nredis_mode:standalone\r\n\r\n# Keyspace\r\ndb0:keys=10,expires=2,avg_ttl=500\r\ndb3:keys=1,expires=0,avg_ttl=0\r\n');
  assert.equal(info.server.redis_version, '7.2.5');
  assert.deepEqual(info.keyspace.db0, { keys: '10', expires: '2', avg_ttl: '500' });
  assert.deepEqual(serverOf('# Server\r\nredis_version:7.2.4\r\nserver_name:valkey\r\nvalkey_version:8.0.1\r\n'), { engine: 'valkey', version: '8.0.1', mode: 'standalone' });
  assert.equal(serverOf('redis_version:7.2.5\r\n').engine, 'redis');
});

test('slow log entries and clients leave without arguments or addresses', () => {
  const entries = slowEntries([[7, 1700000000, 250000, ['set', 'user:1', 'secret-value'], '10.0.0.5:5000', 'worker']]);
  assert.deepEqual(entries, [{ id: 7, at: '2023-11-14T22:13:20.000Z', durationUs: 250000, command: 'SET', args: 2, client: 'worker' }]);
  assert.ok(!JSON.stringify(entries).includes('secret') && !JSON.stringify(entries).includes('10.0.0.5'));
  const clients = clientSummary('id=3 addr=10.0.0.5:5000 name=worker age=7200 idle=4000 flags=N db=0 cmd=get\nid=4 addr=10.0.0.6:5001 name= age=10 idle=0 flags=b db=0 cmd=blpop\n');
  assert.equal(clients.total, 2);
  assert.equal(clients.blocked, 1);
  assert.equal(clients.idleOverHour, 1);
  assert.equal(clients.oldestAgeSeconds, 7200);
  assert.ok(!JSON.stringify(clients).includes('10.0.0'));
});

test('SCAN inputs are checked: a database number, a plain glob, a cursor and a bounded count', () => {
  assert.deepEqual(scanInput({}), { db: 0, match: '*', cursor: '0', limit: 100 });
  assert.equal(scanInput({ count: 100000 }).limit, 1000);
  for (const bad of [{ db: -1 }, { db: 'x' }, { match: 'a\r\nFLUSHALL' }, { cursor: '1; DEL' }, { match: 'x'.repeat(300) }]) {
    assert.throws(() => scanInput(bad), { kind: 'invalid_request' }, JSON.stringify(bad));
  }
  assert.equal(prefixOf('user:1'), 'user');
  assert.equal(prefixOf('plain'), null);
});

test('a read runs only read commands: values, KEYS and server changes are refused before they reach Redis', async () => {
  const sent = [];
  class FakeRedis {
    constructor(options) { this.options = options; }
    on() {}
    async connect() {}
    async call(command, ...args) { sent.push([command, ...args].join(' ')); return command === 'INFO' ? 'redis_version:7.2.5\r\n' : 'OK'; }
    disconnect() {}
  }
  const client = createRedisClient({ host: 'cache.example.lan', port: 6380, user: 'kua_ro', password: 'pw', tls: 'verify', db: 2 }, { Redis: FakeRedis });
  for (const [command, ...args] of [['GET', 'k'], ['KEYS', '*'], ['FLUSHALL'], ['FLUSHDB'], ['CONFIG', 'SET', 'maxmemory', '1'], ['DEBUG', 'SLEEP', '1'], ['EVAL', 'return 1', '0'], ['SET', 'k', 'v'], ['DEL', 'k']]) {
    await assert.rejects(client.session(call => call(command, ...args)), { kind: 'invalid_query' }, command);
  }
  assert.deepEqual(sent.filter(line => !line.startsWith('INFO')), [], 'nothing refused was sent');
  assert.equal(await client.session(call => call('CONFIG', 'GET', 'maxmemory')), 'OK');
  assert.equal(commandName('memory', ['usage', 'k']), 'MEMORY USAGE');
  await assert.rejects(client.writeSession(), { kind: 'no_writer' });
});

test('Redis errors are classified without their text', () => {
  assert.equal(classifyRedisError(new Error('WRONGPASS invalid username-password pair')), 'invalid_credentials');
  assert.equal(classifyRedisError(new Error('NOAUTH Authentication required.')), 'invalid_credentials');
  assert.equal(classifyRedisError(new Error("NOPERM User kua_ro has no permissions to run the 'memory|usage' command")), 'forbidden');
  assert.equal(classifyRedisError(new Error('ERR DB index is out of range')), 'invalid_profile');
  assert.equal(classifyRedisError(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' })), 'unreachable');
  assert.equal(classifyRedisError(new Error('Command timed out')), 'timeout');
});

const healthy = () => ({
  overview: {
    server: { engine: 'redis', version: '7.2.5', uptimeSeconds: 86400 },
    memory: { usedBytes: 100 * 1024 * 1024, maxBytes: 1024 * 1024 * 1024, policy: 'allkeys-lru', fragmentation: 1.1, rssBytes: 120 * 1024 * 1024 },
    clients: { connected: 10, max: 10000 },
    stats: { evictedKeys: 0, rejectedConnections: 0, hits: 9000, misses: 1000, hitRate: 0.9 },
    persistence: { rdbLastStatus: 'ok', aofLastStatus: 'ok', aofEnabled: true, save: '3600 1' },
    keyspace: [{ db: 0, keys: 1000, expires: 900 }],
  },
  health: { slowlog: { available: true, items: [] } },
  sample: [{ db: 0, name: 'user:1', type: 'string', ttlMs: 1000, bytes: 100 }],
});

test('a healthy Redis server has no findings', () => {
  const report = evaluateRedisAdvisor({ facts: healthy(), production: true });
  assert.deepEqual(report.findings, []);
  assert.ok(report.passed.includes('redis_memory_near_max'));
});

test('the Redis advisor finds memory, eviction, keys, slow commands, connections and persistence problems', () => {
  const facts = healthy();
  Object.assign(facts.overview.memory, { usedBytes: 990 * 1024 * 1024, policy: 'volatile-lru', fragmentation: 2.1 });
  Object.assign(facts.overview.stats, { evictedKeys: 50, rejectedConnections: 3, hits: 1000, misses: 9000, hitRate: 0.1 });
  facts.overview.clients.connected = 9700;
  facts.overview.keyspace = [{ db: 0, keys: 1000, expires: 100 }];
  facts.overview.persistence = { rdbLastStatus: 'err', aofEnabled: false, save: '' };
  facts.sample = [{ db: 0, name: 'big:list', type: 'list', ttlMs: -1, bytes: 50 * 1024 * 1024 }, { db: 0, name: 'user:2', type: 'hash', ttlMs: -1, bytes: 10 }];
  facts.health.slowlog.items = [{ command: 'KEYS', durationUs: 2000000 }, { command: 'HGETALL', durationUs: 150000 }];
  const ids = evaluateRedisAdvisor({ facts, production: true }).findings.map(item => item.id);
  for (const id of ['redis_memory_near_max', 'redis_evictions', 'redis_fragmentation', 'redis_big_keys', 'redis_keys_without_ttl', 'redis_slow_commands', 'redis_blocking_commands', 'redis_connections_near_max', 'redis_rejected_connections', 'redis_persistence_failed', 'redis_no_persistence', 'redis_low_hit_rate']) {
    assert.ok(ids.includes(id), `${id} in ${ids}`);
  }
  facts.overview.memory.maxBytes = null;
  assert.ok(evaluateRedisAdvisor({ facts, production: false }).findings.some(item => item.id === 'redis_no_maxmemory'));
});

test('level 2 (#547): only the value sessions run value commands, and a viewer reads with the write user', async () => {
  const made = [];
  class FakeRedis {
    constructor(options) { this.options = options; made.push(options); }
    on() {}
    async connect() {}
    async call(command) { return command === 'INFO' ? 'redis_version:7.2.5\r\n' : 'OK'; }
    async callBuffer() { return Buffer.from('v'); }
    disconnect() {}
  }
  const client = createRedisClient({ host: 'h', user: 'kua_ro', password: 'pw', tls: 'off', db: 0, writer: { user: 'kua_rw', password: 'pw2' } }, { Redis: FakeRedis });
  await assert.rejects(client.session(call => call('GETRANGE', 'k', 0, 10)), { kind: 'invalid_query' });
  assert.equal((await client.valueSession((call, server, callBuffer) => callBuffer('GETRANGE', 'k', 0, 10))).toString(), 'v');
  for (const command of ['GET', 'HGETALL', 'SMEMBERS', 'SET', 'DEL', 'FLUSHALL', 'KEYS']) {
    await assert.rejects(client.valueSession((call, server, callBuffer) => callBuffer(command, 'k')), { kind: 'invalid_query' }, command);
  }
  await client.viewerSession(call => call('PING'));
  assert.equal(made.at(-2).username, 'kua_ro');
  assert.equal(made.at(-1).username, 'kua_rw');
  assert.equal(made.at(-1).password, 'pw2');
});

test('values (#547): cut to a size, binary as base64, and masked for agents by key and field name', async () => {
  const { readValue, decode } = require('./values');
  assert.deepEqual(decode(Buffer.from('hola'), 10), { value: 'hola', bytes: 4 });
  assert.equal(decode(Buffer.from([0, 255, 1]), 10).encoding, 'base64');
  // A cut inside a multi-byte character is still text.
  assert.equal(decode(Buffer.from('ñññ'), 3).encoding, undefined);
  const store = {
    'user:1': { type: 'hash', data: ['name', 'Ana', 'email', 'ana@example.com', 'api_token', 't0k'] },
    'auth:token:9': { type: 'string', data: 'secret' },
    'big': { type: 'string', data: 'x'.repeat(10000) },
  };
  const sent = [];
  const session = fn => fn(
    async (command, ...args) => {
      sent.push(command);
      const entry = store[args[0]];
      if (command === 'TYPE') return entry ? entry.type : 'none';
      if (command === 'PTTL') return -1;
      if (command === 'STRLEN') return entry.data.length;
      if (command === 'HLEN') return entry.data.length / 2;
      return 'OK';
    },
    { engine: 'redis' },
    async (command, key, a, b) => {
      sent.push(command);
      if (command === 'GETRANGE') return Buffer.from(store[key].data.slice(Number(a), Number(b) + 1));
      if (command === 'HSCAN') return ['0', store[key].data.map(value => Buffer.from(value))];
      return [];
    },
  );
  const hash = await readValue(session, { key: 'user:1' }, { mode: 'agent' });
  assert.deepEqual(hash.items.map(item => [item.field, item.value]), [['name', 'Ana'], ['email', '[masked]'], ['api_token', '[masked]']]);
  assert.equal(hash.masked, true);
  assert.equal(hash.cursor, undefined);
  const personHash = await readValue(session, { key: 'user:1' }, { mode: 'person' });
  assert.equal(personHash.items[1].value, 'ana@example.com');
  assert.equal(personHash.cursor, '0');
  const token = await readValue(session, { key: 'auth:token:9' }, { mode: 'agent' });
  assert.equal(token.value, '[masked]');
  assert.ok(!sent.includes('GETRANGE'), 'a masked string is never read');
  const big = await readValue(session, { key: 'big' }, { mode: 'agent' });
  assert.equal(big.value.length, 4096);
  assert.equal(big.cut, true);
  assert.equal(big.length, 10000);
  await assert.rejects(readValue(session, { key: 'missing' }), { kind: 'not_found' });
  for (const bad of [{ key: '' }, { key: 'k', cursor: '1;DEL' }, { key: 'k', db: -1 }]) await assert.rejects(readValue(session, bad), { kind: 'invalid_request' });
});

test('level 3 (#547): only SET, DEL and EXPIRE on one key, written one canonical way', () => {
  const { parseRedisCommand, tokenize } = require('./changes');
  assert.deepEqual(tokenize('SET "a b" "x\\"y" EX 5'), ['SET', 'a b', 'x"y', 'EX', '5']);
  assert.deepEqual(parseRedisCommand('set user:1 hola'), { op: 'set', key: 'user:1', value: 'hola', ttlSeconds: null, sql: 'SET "user:1" "hola"' });
  assert.equal(parseRedisCommand('SET "k" "v" ex 60').sql, 'SET "k" "v" EX 60');
  assert.equal(parseRedisCommand('del "k"').sql, 'DEL "k"');
  assert.equal(parseRedisCommand('EXPIRE k 3600').ttlSeconds, 3600);
  for (const bad of ['FLUSHALL', 'GET k', 'DEL a b', 'SET k', 'SET k v PX 10', 'SET k v NX', 'SET k v EX 0', 'EXPIRE k -1', 'EXPIRE k 1.5', 'SET "k v', 'SET a"b c', 'HSET h f v', 'EVAL "return 1" 0', `SET k ${'x'.repeat(600 * 1024)}`]) {
    assert.throws(() => parseRedisCommand(bad), { kind: 'invalid_query' }, bad.slice(0, 40));
  }
});

test('Redis Cluster (#547): the cursor names a master and its own cursor; the fullest master drives the memory checks', () => {
  const { clusterCursor } = require('./cluster');
  assert.deepEqual(clusterCursor('0'), { index: 0, cursor: '0' });
  assert.deepEqual(clusterCursor('2-1536'), { index: 2, cursor: '1536' });
  for (const bad of ['1', '1-', 'a-1', '1-2-3', '9999-1']) assert.throws(() => clusterCursor(bad), { kind: 'invalid_request' }, bad);
  const facts = {
    overview: { server: { engine: 'redis', uptimeSeconds: 10000 }, memory: { usedBytes: 150, maxBytes: 300, policy: 'allkeys-lru' }, clients: {}, stats: {}, persistence: {}, keyspace: [],
      nodes: [{ usedBytes: 50, maxBytes: 100 }, { usedBytes: 98, maxBytes: 100 }, { usedBytes: 2, maxBytes: 100 }] },
    health: { slowlog: { available: true, items: [] } }, sample: [],
  };
  assert.ok(evaluateRedisAdvisor({ facts }).findings.some(item => item.id === 'redis_memory_near_max'), 'one master at 98% while the sum is at 50%');
});
