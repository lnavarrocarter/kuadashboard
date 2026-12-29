'use strict';
// The person's Redis and Valkey command editor (#624), against real servers, as a read-only ACL
// user: bounded reads, SELECT, SCAN, the server's own refusal (NOPERM) shown, and writes refused
// before they are sent. Skipped unless KUA_REDIS_IT names the servers (see reads.integration.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Redis = require('ioredis');
const { createRedisClient } = require('./client');
const { runRedisConsole } = require('./console');

const SERVERS = String(process.env.KUA_REDIS_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_PASSWORD = process.env.KUA_REDIS_IT_PASSWORD || '';
// What the editor's read user needs, as the docs list it.
const CONSOLE_ACL = ['+info', '+ping', '+select', '+dbsize', '+scan', '+type', '+ttl', '+pttl', '+exists', '+strlen', '+getrange', '+hlen', '+hstrlen',
  '+hget', '+hmget', '+hexists', '+hscan', '+scard', '+sismember', '+sscan', '+zcard', '+zrange', '+zscore', '+zrank', '+zscan', '+llen', '+lrange',
  '+xlen', '+xrange', '+xrevrange', '+memory|usage', '+slowlog|get', '+config|get', '+client|list'];

for (const server of SERVERS) {
  test(`the command editor reads ${server.name} within its limits and refuses writes`, async () => {
    const prefix = `kua_it_${crypto.randomBytes(3).toString('hex')}`;
    const db = 6;
    const admin = new Redis({ host: server.host, port: server.port, ...(ROOT_PASSWORD ? { password: ROOT_PASSWORD } : {}), db, lazyConnect: true, maxRetriesPerRequest: 0 });
    await admin.connect();
    const reader = `kua_cli_${crypto.randomBytes(3).toString('hex')}`;
    const password = crypto.randomBytes(12).toString('hex');
    try {
      await admin.set(`${prefix}:greeting`, 'hola');
      await admin.set(`${prefix}:big`, 'x'.repeat(600 * 1024));
      await admin.set(`${prefix}:bin`, Buffer.from([0x00, 0x41, 0xff]));
      await admin.hset(`${prefix}:profile`, Object.fromEntries(Array.from({ length: 300 }, (_, n) => [`f${n}`, `v${n}`])));
      await admin.rpush(`${prefix}:queue`, ...Array.from({ length: 1000 }, (_, n) => `job-${n}`));
      await admin.zadd(`${prefix}:board`, 3, 'ana', 2, 'bob');
      await admin.sadd(`${prefix}:tags`, 'a', 'b');
      await admin.xadd(`${prefix}:events`, '*', 'kind', 'login');
      await admin.call('ACL', 'SETUSER', reader, 'on', `>${password}`, '~*', 'resetchannels', '-@all', ...CONSOLE_ACL);

      const client = createRedisClient({ host: server.host, port: server.port, user: reader, password, tls: 'off', db: 0 });
      const run = (sql, extra = {}) => runRedisConsole(client.consoleSession, { sql, schema: `db${db}`, ...extra });

      assert.deepEqual((await run(`GET ${prefix}:greeting`)).rows, [['hola']]);
      const big = await run(`GET ${prefix}:big`);
      assert.deepEqual([big.truncated, big.bytes], ['bytes', 600 * 1024]);
      assert.equal((await run(`GET ${prefix}:bin`)).rows[0][0], '"\\x00A\\xff"');
      assert.equal((await run(`GET "${prefix}:nope"`)).reply, 'nil');

      const hash = await run(`HGETALL ${prefix}:profile`, { limit: 100 });
      assert.deepEqual([hash.rows.length, hash.truncated, hash.length], [100, 'rows', 300]);
      assert.deepEqual((await run(`HMGET ${prefix}:profile f1 nope`)).rows, [['f1', 'v1'], ['nope', null]]);
      const list = await run(`LRANGE ${prefix}:queue 0 -1`, { limit: 50 });
      assert.deepEqual([list.rows.length, list.rows[49], list.truncated], [50, [49, 'job-49'], 'rows']);
      assert.deepEqual((await run(`ZRANGE ${prefix}:board 0 -1 WITHSCORES`)).rows, [['bob', '2'], ['ana', '3']]);
      assert.deepEqual((await run(`SMEMBERS ${prefix}:tags`)).rows.map(row => row[0]).sort(), ['a', 'b']);
      assert.equal(JSON.parse((await run(`XRANGE ${prefix}:events - +`)).rows[0][1]).kind, 'login');
      assert.deepEqual((await run(`EXISTS ${prefix}:greeting ${prefix}:tags ${prefix}:nope`)).rows, [[2]]);
      assert.deepEqual((await run(`TYPE ${prefix}:queue`)).rows, [['list']]);

      // SCAN follows its cursor to the end.
      const seen = new Set();
      let cursor = '0';
      let pages = 0;
      do {
        const page = await run(`SCAN ${cursor} MATCH ${prefix}:* COUNT 3`);
        page.rows.forEach(([key]) => seen.add(key));
        cursor = page.cursor;
        pages += 1;
      } while (cursor !== '0' && pages < 100);
      assert.equal(seen.size, 8);

      const info = await run('INFO server');
      assert.ok(info.rows.every(row => row[0] === 'Server') && info.rows.some(row => /^(redis|valkey)_version$/.test(row[1])));
      assert.deepEqual((await runRedisConsole(client.consoleSession, { sql: `SELECT ${db}` })).database, `db${db}`);
      await assert.rejects(runRedisConsole(client.consoleSession, { sql: 'SELECT 99999' }), error => error.kind === 'invalid_profile');

      // The server's own refusal reaches the person; KUA's refusals never reach the server.
      await assert.rejects(run(`OBJECT ENCODING ${prefix}:greeting`), error => error.kind === 'forbidden' && /NOPERM/.test(error.serverMessage));
      await assert.rejects(run(`HGET ${prefix}:queue x`), error => /WRONGTYPE/.test(error.serverMessage));
      for (const sql of [`SET ${prefix}:greeting x`, 'FLUSHALL', 'KEYS *', 'EVAL "return 1" 0', 'CONFIG SET maxmemory 1']) {
        await assert.rejects(run(sql), { kind: 'invalid_query' }, sql);
      }
      await assert.rejects(client.consoleSession(call => call('SET', `${prefix}:greeting`, 'x')), { kind: 'invalid_query' });
      assert.equal(await admin.get(`${prefix}:greeting`), 'hola');
    } finally {
      const keys = await admin.keys(`${prefix}:*`);
      if (keys.length) await admin.del(...keys);
      await admin.call('ACL', 'DELUSER', reader).catch(() => {});
      admin.disconnect();
    }
  });
}
