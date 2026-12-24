'use strict';
// Redis and Valkey changes at level 3 (#547), against real servers, through the shared change
// service: proposed with the write user's fingerprint, approved by hash, aborted when the key
// changes, and undone. Skipped unless KUA_REDIS_IT names the servers (see reads.integration.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Redis = require('ioredis');
const { createRedisClient } = require('./client');
const { createMysqlChanges, memoryStore, sha256 } = require('../mysql/changes');
const { memoryUndoStore } = require('../mysql/undoStore');

const SERVERS = String(process.env.KUA_REDIS_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_PASSWORD = process.env.KUA_REDIS_IT_PASSWORD || '';

for (const server of SERVERS) {
  test(`${server.name}: SET, DEL and EXPIRE are proposed, approved by hash, aborted when the key changes, and undone`, async () => {
    const prefix = `kua_it_${crypto.randomBytes(3).toString('hex')}`;
    const db = 9;
    const admin = new Redis({ host: server.host, port: server.port, ...(ROOT_PASSWORD ? { password: ROOT_PASSWORD } : {}), db, lazyConnect: true, maxRetriesPerRequest: 0 });
    await admin.connect();
    const writer = `kua_rw_${crypto.randomBytes(3).toString('hex')}`;
    const writerPassword = crypto.randomBytes(12).toString('hex');
    try {
      await admin.call('ACL', 'SETUSER', writer, 'on', `>${writerPassword}`, `~${prefix}:*`, 'resetchannels', '-@all', '+info', '+ping', '+select', '+type', '+pttl', '+strlen', '+getrange', '+llen', '+hlen', '+scard', '+zcard', '+xlen',
        '+set', '+del', '+expire', '+dump', '+restore', '+watch', '+unwatch', '+multi', '+exec', '+discard');
      await admin.set(`${prefix}:greeting`, 'hola', 'EX', 600);
      await admin.hset(`${prefix}:cart`, 'a', '1', 'b', '2');
      for (let n = 0; n < 20; n += 1) await admin.rpush(`${prefix}:big`, `x${n}`);

      const profile = { engine: 'redis', db, host: server.host, port: server.port, user: null, password: ROOT_PASSWORD, tls: 'off', policy: { level: 3, id: 'request-writes', production: false }, writer: { user: writer, password: writerPassword }, maskColumns: [] };
      const undo = memoryUndoStore();
      const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient: createRedisClient, store: memoryStore(), undo });
      const approve = async plan => changes.apply(plan.id, { sqlHash: sha256(changes.reveal(changes.get(plan.id)).sql) });

      // SET over an existing string: the rehearsal shows before and after, and warns the TTL goes.
      const set = await changes.preview({ profileId: 'r', sql: `SET "${prefix}:greeting" "chao"`, actor: 'mcp' });
      assert.equal(set.engine, 'redis');
      assert.equal(set.kind, 'set');
      assert.deepEqual(set.dryRun.before.rows[0].slice(0, 1), ['string']);
      assert.deepEqual(set.dryRun.after.rows[0], ['string', 'none', 'chao']);
      assert.deepEqual(set.notes, ['redis_set_drops_ttl']);
      await assert.rejects(changes.apply(set.id, { sqlHash: 'x' }), { kind: 'invalid_query' });
      const applied = await approve(set);
      assert.equal(applied.status, 'applied', applied.error);
      assert.equal(await admin.get(`${prefix}:greeting`), 'chao');
      assert.equal(applied.undo.available, true);

      // Its undo puts back the value and the TTL.
      const undone = await approve(await changes.revert(set.id));
      assert.equal(undone.status, 'applied', undone.error);
      assert.equal(await admin.get(`${prefix}:greeting`), 'hola');
      assert.ok(Number(await admin.pttl(`${prefix}:greeting`)) > 0);

      // A key written after the request: the change aborts and nothing is written.
      const del = await changes.preview({ profileId: 'r', sql: `DEL "${prefix}:cart"`, actor: 'mcp' });
      await admin.hset(`${prefix}:cart`, 'c', '3');
      const aborted = await approve(del);
      assert.equal(aborted.status, 'aborted');
      assert.equal(await admin.hlen(`${prefix}:cart`), 3);

      // DEL of a hash, then its undo restores every field.
      const del2 = await approve(await changes.preview({ profileId: 'r', sql: `DEL "${prefix}:cart"`, actor: 'mcp' }));
      assert.equal(del2.status, 'applied', del2.error);
      assert.equal(await admin.exists(`${prefix}:cart`), 0);
      assert.equal((await approve(await changes.revert(del2.id))).status, 'applied');
      assert.deepEqual(await admin.hgetall(`${prefix}:cart`), { a: '1', b: '2', c: '3' });

      // SET of a new key: its undo deletes it. EXPIRE gives a TTL.
      const created = await approve(await changes.preview({ profileId: 'r', sql: `SET "${prefix}:new" "v" EX 120`, actor: 'mcp' }));
      assert.equal(created.status, 'applied', created.error);
      assert.ok(Number(await admin.ttl(`${prefix}:new`)) > 100);
      const expire = await approve(await changes.preview({ profileId: 'r', sql: `EXPIRE "${prefix}:big" 300`, actor: 'mcp' }));
      assert.equal(expire.status, 'applied', expire.error);
      assert.ok(Number(await admin.ttl(`${prefix}:big`)) > 200);
      assert.equal((await approve(await changes.revert(created.id))).status, 'applied');
      assert.equal(await admin.exists(`${prefix}:new`), 0);

      // What is refused before anything is stored.
      await assert.rejects(changes.preview({ profileId: 'r', sql: `SET "${prefix}:cart" "x"` }), { kind: 'invalid_query' });
      await assert.rejects(changes.preview({ profileId: 'r', sql: `DEL "${prefix}:missing"` }), { kind: 'not_found' });
      for (const sql of ['FLUSHALL', `DEL "${prefix}:a" "${prefix}:b"`, `SET "${prefix}:a" "b" PX 10`, `HSET "${prefix}:cart" d 4`, 'CONFIG SET maxmemory 1']) {
        await assert.rejects(changes.preview({ profileId: 'r', sql }), { kind: 'invalid_query' }, sql);
      }
    } finally {
      await admin.call('ACL', 'DELUSER', writer).catch(() => {});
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
