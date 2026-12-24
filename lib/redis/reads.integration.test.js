'use strict';
// What KUA reads from Redis and Valkey at level 1 (#547), against real servers. Skipped unless
// KUA_REDIS_IT names them as name=host:port, with the default user's password in KUA_REDIS_IT_PASSWORD.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Redis = require('ioredis');
const { createRedisClient } = require('./client');
const { readHealth, readKeyspace, readOverview, scanKeys } = require('./reads');
const { evaluateRedisAdvisor, readRedisAdvisorFacts } = require('./advisor');

const SERVERS = String(process.env.KUA_REDIS_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_PASSWORD = process.env.KUA_REDIS_IT_PASSWORD || '';

for (const server of SERVERS) {
  test(`KUA reads ${server.name} at level 1: metrics and key names, never values, and SCAN stops at its limit`, async () => {
    const prefix = `kua_it_${crypto.randomBytes(3).toString('hex')}`;
    const db = 7;
    const secret = `secret-${crypto.randomBytes(6).toString('hex')}`;
    const admin = new Redis({ host: server.host, port: server.port, ...(ROOT_PASSWORD ? { password: ROOT_PASSWORD } : {}), db, lazyConnect: true, maxRetriesPerRequest: 0 });
    await admin.connect();
    const reader = `kua_ro_${crypto.randomBytes(3).toString('hex')}`;
    const readerPassword = crypto.randomBytes(12).toString('hex');
    try {
      const pipeline = admin.pipeline();
      for (let n = 0; n < 1200; n += 1) pipeline.set(`${prefix}:user:${n}`, `${secret}-${n}`);
      pipeline.hset(`${prefix}:profile`, 'email', `${secret}@example.com`);
      pipeline.set(`${prefix}:session`, secret, 'EX', 600);
      await pipeline.exec();
      // A read-only ACL user, as the docs recommend: metrics, SCAN, TYPE, TTL and MEMORY USAGE.
      await admin.call('ACL', 'SETUSER', reader, 'on', `>${readerPassword}`, '~*', 'resetchannels', '-@all', '+info', '+ping', '+select', '+scan', '+type', '+pttl', '+ttl', '+memory|usage', '+memory|stats', '+slowlog|get', '+slowlog|len', '+client|list', '+latency|latest', '+config|get', '+acl|whoami', '+dbsize');

      const client = createRedisClient({ host: server.host, port: server.port, user: reader, password: readerPassword, tls: 'off', db: 0 });
      const overview = await readOverview(client.session);
      assert.equal(overview.server.engine, server.name.startsWith('valkey') ? 'valkey' : 'redis');
      assert.ok(overview.server.version);
      assert.ok(overview.memory.usedBytes > 0);
      const keyspace = overview.keyspace.find(item => item.db === db);
      assert.ok(keyspace.keys >= 1202 && keyspace.expires >= 1);

      // SCAN stops at its limit and answers a cursor to go on.
      const first = await scanKeys(client.session, { db, match: `${prefix}:user:*`, count: 100 });
      assert.ok(first.keys.length >= 100 && first.keys.length < 100 + 250, `${first.keys.length} keys: whole SCAN batches`);
      assert.equal(first.done, false);
      assert.notEqual(first.cursor, '0');
      assert.deepEqual(Object.keys(first.keys[0]).sort(), ['bytes', 'name', 'ttlMs', 'type']);
      assert.equal(first.keys[0].type, 'string');
      assert.equal(first.keys[0].ttlMs, -1);
      const seen = new Set(first.keys.map(key => key.name));
      let cursor = first.cursor;
      let pages = 1;
      while (cursor !== '0' && pages < 50) {
        const page = await scanKeys(client.session, { db, match: `${prefix}:user:*`, cursor, count: 1000 });
        page.keys.forEach(key => seen.add(key.name));
        cursor = page.cursor;
        pages += 1;
      }
      assert.equal(seen.size, 1200, 'every key, once, following the cursor');

      const session = await scanKeys(client.session, { db, match: `${prefix}:session` });
      assert.ok(session.keys[0].ttlMs > 0 && session.keys[0].ttlMs <= 600000);
      const described = await readKeyspace(client.session, `db${db}`);
      assert.ok(described.prefixes.some(group => group.prefix === prefix));

      const health = await readHealth(client.session);
      assert.equal(health.slowlog.available, true);
      assert.equal(health.clients.available, true);
      assert.ok(health.clients.total >= 1);

      const facts = await readRedisAdvisorFacts(client.session);
      const report = evaluateRedisAdvisor({ facts, production: false });
      assert.ok(report.findings.some(item => item.id === 'redis_no_maxmemory'), JSON.stringify(report.findings.map(item => item.id)));

      // No value is read anywhere: the whole answer never holds the secret.
      assert.ok(!JSON.stringify({ overview, first, session, described, health, report }).includes(secret));

      // What a read never runs, whatever the user may do.
      await assert.rejects(client.session(call => call('GET', `${prefix}:session`)), { kind: 'invalid_query' });
      await assert.rejects(client.session(call => call('KEYS', '*')), { kind: 'invalid_query' });
      await assert.rejects(client.session(call => call('FLUSHALL')), { kind: 'invalid_query' });
      await assert.rejects(client.session(call => call('CONFIG', 'SET', 'maxmemory', '1')), { kind: 'invalid_query' });
      await assert.rejects(scanKeys(client.session, { db, match: 'a\r\nFLUSHALL' }), { kind: 'invalid_request' });

      // A wrong password is said as such, without the password.
      const wrong = createRedisClient({ host: server.host, port: server.port, user: reader, password: 'nope', tls: 'off', db: 0 });
      await assert.rejects(wrong.testConnection(), error => { assert.equal(error.kind, 'invalid_credentials', error.message); assert.doesNotMatch(error.message, /nope/); return true; });
    } finally {
      await admin.call('ACL', 'DELUSER', reader).catch(() => {});
      let cursor = '0';
      do {
        const [next, keys] = await admin.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 1000);
        if (keys.length) await admin.del(...keys);
        cursor = next;
      } while (cursor !== '0');
      admin.disconnect();
    }
  });
}
