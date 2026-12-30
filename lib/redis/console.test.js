'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cutRange, parseRedisCommand, runRedisConsole, tokenize } = require('./console');

const text = tokens => tokens.map(token => token.toString('utf8'));

test('tokenize reads quotes and escapes as redis-cli does', () => {
  assert.deepEqual(text(tokenize('GET  user:1 ')), ['GET', 'user:1']);
  assert.deepEqual(text(tokenize('HGET "my key" \'it\\\'s\'')), ['HGET', 'my key', "it's"]);
  assert.deepEqual(text(tokenize('GET "a\\tb\\n\\"c\\""')), ['GET', 'a\tb\n"c"']);
  assert.deepEqual(tokenize('GET "\\x00\\xff"')[1], Buffer.from([0x00, 0xff]));
  assert.deepEqual(text(tokenize('GET ""')), ['GET', '']);
  assert.deepEqual(text(tokenize('GET clé')), ['GET', 'clé']);
  assert.throws(() => tokenize('GET "open'), /not closed/);
  assert.throws(() => tokenize('GET "a"b'), /followed by a space/);
});

test('writes, blocking commands, NEVER and anything unknown are refused with the reason', () => {
  for (const [line, reason] of [
    ['KEYS *', /never runs KEYS/],
    ['flushall', /never runs FLUSHALL/],
    ['CONFIG SET maxmemory 1', /never runs CONFIG SET/],
    ['EVAL "return 1" 0', /never runs EVAL/],
    ['SET k v', /only reads: SET changes data/],
    ['DEL k', /only reads: DEL/],
    ['HSET h f v', /only reads: HSET/],
    ['BLPOP q 0', /BLPOP waits for data/],
    ['XREAD BLOCK 0 STREAMS s $', /XREAD waits/],
    ['SUBSCRIBE c', /waits/],
    ['OBJECT HELP', /does not run OBJECT HELP/],
    ['CLIENT KILL ID 1', /never runs CLIENT KILL/],
    ['DEBUG SLEEP 1', /never runs DEBUG/],
    ['GET', /Wrong number of arguments for GET/],
    ['GET a b', /Wrong number of arguments/],
    ['GET a\nGET b', /One command per run/],
    ['   ', /Write a command/],
    ['# only a comment', /Write a command/],
  ]) assert.throws(() => parseRedisCommand(line), error => error.kind === 'invalid_query' && reason.test(error.message), line);
  assert.equal(parseRedisCommand('# what\nget k').name, 'GET');
  assert.equal(parseRedisCommand('object encoding k').name, 'OBJECT ENCODING');
  assert.equal(parseRedisCommand('CONFIG GET maxmemory*').args.length, 1);
});

test('cutRange keeps an index range within the row limit', () => {
  assert.deepEqual(cutRange(0, -1, 1000, 100), { from: 0, to: 99, cut: true });
  assert.deepEqual(cutRange(-5, -1, 10, 100), { from: 5, to: 9, cut: false });
  assert.deepEqual(cutRange(20, 30, 10, 100), { from: 20, to: 19, cut: false });
  assert.deepEqual(cutRange(0, 5, 0, 100), { from: 0, to: -1, cut: false });
});

/** A fake consoleSession over a few keys; it records each command and the key it was routed by. */
function fakeSession(data = {}, { cluster = null } = {}) {
  const sent = [];
  const typeOf = key => {
    const value = data[key];
    if (value === undefined) return 'none';
    if (Buffer.isBuffer(value) || typeof value === 'string') return 'string';
    if (value instanceof Map) return 'hash';
    if (value instanceof Set) return 'set';
    if (Array.isArray(value)) return 'list';
    return 'zset';
  };
  const reply = (command, ...args) => {
    const name = String(command).toUpperCase();
    const key = args[0] === undefined ? undefined : args[0].toString();
    const value = data[key];
    switch (name) {
      case 'SELECT': return 'OK';
      case 'TYPE': return typeOf(key);
      case 'STRLEN': return value === undefined ? 0 : Buffer.from(value).length;
      case 'GETRANGE': return Buffer.from(value).subarray(Number(args[1]), Number(args[2]) + 1);
      case 'EXISTS': return args.filter(one => data[one.toString()] !== undefined).length;
      case 'HLEN': return value.size;
      case 'HSTRLEN': return Buffer.from(value.get(args[1].toString()) || '').length;
      case 'HGET': return value.has(args[1].toString()) ? Buffer.from(value.get(args[1].toString())) : null;
      case 'HMGET': return args.slice(1).map(field => (value.has(field.toString()) ? Buffer.from(value.get(field.toString())) : null));
      case 'HSCAN': {
        const entries = [...value.entries()];
        const from = Number(args[1]);
        const count = Number(args[3]);
        const batch = entries.slice(from, from + count).flatMap(([field, item]) => [Buffer.from(field), Buffer.from(item)]);
        return [String(from + count >= entries.length ? 0 : from + count), batch];
      }
      case 'SCARD': return value.size;
      case 'SSCAN': return ['0', [...value].map(member => Buffer.from(member))];
      case 'LLEN': return value.length;
      case 'LRANGE': return value.slice(Number(args[1]), Number(args[2]) + 1).map(item => Buffer.from(item));
      case 'ZCARD': return Object.keys(value).length;
      case 'ZRANGE': return Object.entries(value).slice(Number(args[1]), Number(args[2]) + 1).flatMap(([member, score]) => (args.map(String).includes('WITHSCORES') ? [Buffer.from(member), Buffer.from(String(score))] : [Buffer.from(member)]));
      case 'SCAN': return ['17', Object.keys(data).map(one => Buffer.from(one))];
      case 'CONFIG': return ['maxmemory', '0', 'requirepass', 'hunter2', 'masterauth', ''];
      case 'INFO': return '# Server\r\nredis_version:7.4.0\r\n# Keyspace\r\ndb0:keys=3,expires=0\r\n';
      case 'PING': return 'PONG';
      case 'SLOWLOG': return [[4, 1767000000, 12000, [Buffer.from('GET'), Buffer.from('k')], '127.0.0.1:5000', 'kua']];
      case 'CLIENT': return 'id=1 addr=127.0.0.1:1 name=kua\nid=2 addr=127.0.0.1:2 name=\n';
      default: throw new Error(`unexpected ${name}`);
    }
  };
  const session = async (fn, options = {}) => {
    const call = async (command, ...args) => { sent.push([String(command).toUpperCase(), ...args.map(String)].join(' ')); return reply(command, ...args); };
    if (options.key !== undefined) sent.push(`@${options.key}`);
    return fn(call, { engine: 'redis' }, call);
  };
  if (cluster) session.cluster = cluster;
  return { session, sent };
}

const DATA = {
  greeting: 'hello',
  big: 'x'.repeat(600 * 1024),
  bin: Buffer.from([0x01, 0x41, 0xff]),
  profile: new Map([['email', 'a@b.cl'], ['name', 'Ana']]),
  tags: new Set(['a', 'b']),
  queue: Array.from({ length: 300 }, (_, n) => `job-${n}`),
  board: { ana: 3, bob: 2 },
};

test('GET reads a string with GETRANGE up to its byte limit, never GET', async () => {
  const { session, sent } = fakeSession(DATA);
  const small = await runRedisConsole(session, { sql: 'GET greeting', schema: 'db3' });
  assert.deepEqual([small.statement, small.reply, small.rows, small.truncated, small.database, small.bytes], ['GET', 'string', [['hello']], false, 'db3', 5]);
  assert.deepEqual(sent, ['@greeting', 'SELECT 3', 'TYPE greeting', 'STRLEN greeting', 'GETRANGE greeting 0 524287']);
  const big = await runRedisConsole(session, { sql: 'GET big' });
  assert.equal(big.truncated, 'bytes');
  assert.equal(big.rows[0][0].length, 64 * 1024, 'a cell shows at most 64 KiB');
  assert.equal((await runRedisConsole(session, { sql: 'GET missing' })).reply, 'nil');
  assert.equal((await runRedisConsole(session, { sql: 'GET bin' })).rows[0][0], '"\\x01A\\xff"');
  await assert.rejects(runRedisConsole(session, { sql: 'GET profile' }), /holds a hash/);
});

test('hashes, sets, lists and sorted sets are read within the row limit', async () => {
  const { session, sent } = fakeSession(DATA);
  const all = await runRedisConsole(session, { sql: 'HGETALL profile', limit: 1 });
  assert.deepEqual([all.columns.map(column => column.name), all.rows, all.truncated, all.length], [['field', 'value'], [['email', 'a@b.cl']], 'rows', 2]);
  assert.ok(sent.every(line => !/^HGETALL/.test(line)), 'HGETALL is read with HSCAN');
  assert.deepEqual((await runRedisConsole(session, { sql: 'HMGET profile name nope' })).rows, [['name', 'Ana'], ['nope', null]]);
  assert.deepEqual((await runRedisConsole(session, { sql: 'HGET profile name' })).rows, [['Ana']]);
  assert.deepEqual((await runRedisConsole(session, { sql: 'SMEMBERS tags' })).rows, [['a'], ['b']]);
  const list = await runRedisConsole(session, { sql: 'LRANGE queue 0 -1', limit: 50 });
  assert.deepEqual([list.rows.length, list.rows[49], list.truncated, list.length], [50, [49, 'job-49'], 'rows', 300]);
  assert.ok(sent.includes('LRANGE queue 0 49'), 'the range sent is already cut');
  assert.deepEqual((await runRedisConsole(session, { sql: 'ZRANGE board 0 -1 WITHSCORES' })).rows, [['ana', '3'], ['bob', '2']]);
  await assert.rejects(runRedisConsole(session, { sql: 'ZRANGE board 0 10 BYSCORE' }), /by index/);
  assert.deepEqual((await runRedisConsole(session, { sql: 'EXISTS greeting tags nope' })).rows, [[2]]);
});

test('server commands: INFO as rows, CONFIG GET hides secrets, SCAN keeps its cursor and caps COUNT', async () => {
  const { session, sent } = fakeSession(DATA);
  const info = await runRedisConsole(session, { sql: 'INFO' });
  assert.deepEqual(info.rows, [['Server', 'redis_version', '7.4.0'], ['Keyspace', 'db0', 'keys=3,expires=0']]);
  assert.deepEqual((await runRedisConsole(session, { sql: 'CONFIG GET *' })).rows, [['maxmemory', '0'], ['requirepass', '[hidden]'], ['masterauth', '']]);
  const scan = await runRedisConsole(session, { sql: 'SCAN 0 MATCH user:* COUNT 999999' });
  assert.equal(scan.cursor, '17');
  assert.ok(sent.includes('SCAN 0 MATCH user:* COUNT 1000'));
  await assert.rejects(runRedisConsole(session, { sql: 'SCAN abc' }), /cursor is a number/);
  assert.deepEqual((await runRedisConsole(session, { sql: 'SLOWLOG GET 500' })).rows[0].slice(2, 4), [12000, 'GET k']);
  assert.deepEqual((await runRedisConsole(session, { sql: 'CLIENT LIST' })).rows.length, 2);
  assert.deepEqual((await runRedisConsole(session, { sql: 'PING' })).rows, [['PONG']]);
});

test('SELECT moves the tab to a database; a cluster has database 0 only', async () => {
  const { session, sent } = fakeSession(DATA);
  const moved = await runRedisConsole(session, { sql: 'SELECT 4' });
  assert.deepEqual([moved.statement, moved.database], ['select', 'db4']);
  assert.deepEqual(sent, ['SELECT 4']);
  await assert.rejects(runRedisConsole(session, { sql: 'GET k', schema: 'nope' }), /Choose a database/);

  const masters = [{ host: 'n1', port: 1 }, { host: 'n2', port: 2 }];
  const nodeCalls = [];
  const cluster = {
    topology: async () => masters,
    nodeSession: async (node, fn) => fn(null, null, async (...args) => { nodeCalls.push([node.host, ...args.map(String)].join(' ')); return node.host === 'n1' ? ['0', [Buffer.from('a')]] : ['9', [Buffer.from('b')]]; }),
  };
  const clustered = fakeSession(DATA, { cluster });
  await assert.rejects(runRedisConsole(clustered.session, { sql: 'GET k', schema: 'db2' }), /database 0 only/);
  await assert.rejects(runRedisConsole(clustered.session, { sql: 'SELECT 1' }), /database 0 only/);
  const first = await runRedisConsole(clustered.session, { sql: 'SCAN 0' });
  assert.deepEqual([first.rows, first.cursor, first.node], [[['a']], '1-0', 'n1:1']);
  const second = await runRedisConsole(clustered.session, { sql: `SCAN ${first.cursor}` });
  assert.deepEqual([second.rows, second.cursor], [[['b']], '1-9']);
  // Several keys in a cluster: each one asked on its own master, by its key.
  await runRedisConsole(clustered.session, { sql: 'MGET greeting tags' });
  assert.ok(clustered.sent.includes('@greeting') && clustered.sent.includes('@tags'));
  assert.ok(!clustered.sent.includes('SELECT 0'), 'no SELECT in a cluster');
});

test('a SCAN page is shown whole, whatever the row limit: its cursor is already past those keys', async () => {
  const keys = Array.from({ length: 130 }, (_, index) => Buffer.from(`k${index}`));
  const session = fn => fn(null, {}, async command => ['17', command === 'HSCAN' ? keys.flatMap(key => [key, key]) : keys]);
  for (const sql of ['SCAN 0 COUNT 1000', 'HSCAN h 0', 'SSCAN s 0']) {
    const page = await runRedisConsole(session, { sql, limit: 100 });
    assert.deepEqual([page.rowCount, page.rows.length, page.cursor, page.truncated], [130, 130, '17', false], sql);
  }
});
