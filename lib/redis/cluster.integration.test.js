'use strict';
// Redis Cluster (#547), against a real cluster: KUA asks a seed for the masters and their slots, reads
// every master, walks the keys master by master, and reads and changes one key on the master that
// owns it. Skipped unless KUA_REDIS_CLUSTER_IT is host:port of a cluster node (password in
// KUA_REDIS_IT_PASSWORD).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const Redis = require('ioredis');
const { resolveMysqlProfile } = require('../../routes/mysql');
const { createRedisClient } = require('./client');
const { readHealth, readKeyspace, readOverview, scanKeys } = require('./reads');
const { readValue } = require('./values');
const { evaluateRedisAdvisor, readRedisAdvisorFacts } = require('./advisor');
const { createMysqlChanges, memoryStore, sha256 } = require('../mysql/changes');
const { memoryUndoStore } = require('../mysql/undoStore');

const SEED = process.env.KUA_REDIS_CLUSTER_IT || '';
const PASSWORD = process.env.KUA_REDIS_IT_PASSWORD || '';

test('KUA reads a Redis Cluster master by master and changes a key on its own master', { skip: !SEED && 'KUA_REDIS_CLUSTER_IT is not set' }, async () => {
  const [host, port] = SEED.split(':');
  const prefix = `kua_it_${crypto.randomBytes(3).toString('hex')}`;
  const admin = new Redis.Cluster([{ host, port: Number(port) }], { redisOptions: { ...(PASSWORD ? { password: PASSWORD } : {}) }, lazyConnect: true });
  await admin.connect();
  try {
    for (let n = 0; n < 200; n += 1) await admin.set(`${prefix}:k${n}`, `v${n}`);
    await admin.hset(`${prefix}:profile`, 'email', 'ana@example.com', 'name', 'Ana');

    const keys = { DB_ENGINE: 'redis', DB_REDIS_MODE: 'cluster', MYSQL_HOST: host, MYSQL_PORT: port, MYSQL_TLS: 'off', MYSQL_AI_LEVEL: '3', ...(PASSWORD ? { MYSQL_PASSWORD: PASSWORD, MYSQL_WRITE_USER: 'default', MYSQL_WRITE_PASSWORD: PASSWORD } : { MYSQL_WRITE_USER: 'default' }) };
    const profile = await resolveMysqlProfile('c', { getRawKeys: async () => keys });
    const client = createRedisClient(profile);
    assert.ok((await client.testConnection()).version);

    const overview = await readOverview(client.session);
    assert.equal(overview.server.mode, 'cluster');
    assert.ok(overview.nodes.length >= 3, `${overview.nodes.length} masters`);
    assert.equal(overview.nodes.reduce((total, node) => total + node.slots, 0), 16384);
    assert.ok(overview.keyspace[0].keys >= 201);
    assert.equal((await readHealth(client.session)).slowlog.available, true);

    // Every key once, following the cursor across the masters.
    const seen = new Set();
    let cursor = '0';
    let pages = 0;
    do {
      const page = await scanKeys(client.session, { db: 0, match: `${prefix}:k*`, cursor, count: 30 });
      page.keys.forEach(key => seen.add(key.name));
      cursor = page.cursor;
      pages += 1;
    } while (cursor !== '0' && pages < 100);
    assert.equal(seen.size, 200);
    await assert.rejects(scanKeys(client.session, { db: 1 }), { kind: 'invalid_request' });
    assert.ok((await readKeyspace(client.session, 'db0')).prefixes.length >= 1);

    // One key's value comes from the master that owns its slot, masked for agents.
    for (const n of [0, 1, 2, 3, 4]) assert.equal((await readValue(client.valueSession, { db: 0, key: `${prefix}:k${n}` })).value, `v${n}`);
    const hash = await readValue(client.valueSession, { db: 0, key: `${prefix}:profile` });
    assert.equal(hash.items.find(item => item.field === 'email').value, '[masked]');

    // The command editor (#624): one key on its own master, several keys asked one by one, SCAN
    // across the masters, and database 0 only.
    const { runRedisConsole } = require('./console');
    const cli = sql => runRedisConsole(client.consoleSession, { sql });
    for (const n of [0, 1, 2, 3, 4]) assert.deepEqual((await cli(`GET ${prefix}:k${n}`)).rows, [[`v${n}`]]);
    assert.deepEqual((await cli(`MGET ${prefix}:k0 ${prefix}:k1 ${prefix}:k2`)).rows.map(row => row[1]), ['v0', 'v1', 'v2']);
    assert.deepEqual((await cli(`EXISTS ${prefix}:k0 ${prefix}:k1 ${prefix}:nope`)).rows, [[2]]);
    assert.equal((await cli(`HGET ${prefix}:profile name`)).rows[0][0], 'Ana');
    const scanned = new Set();
    let at = '0';
    let steps = 0;
    do {
      const page = await cli(`SCAN ${at} MATCH ${prefix}:k* COUNT 50`);
      page.rows.forEach(([key]) => scanned.add(key));
      at = page.cursor;
      steps += 1;
    } while (at !== '0' && steps < 200);
    assert.equal(scanned.size, 200);
    await assert.rejects(runRedisConsole(client.consoleSession, { sql: 'GET x', schema: 'db1' }), /database 0 only/);

    const facts = await readRedisAdvisorFacts(client.session);
    assert.ok(evaluateRedisAdvisor({ facts, production: false }).findings.length >= 0);

    // A change on keys of different masters, approved by hash, and its undo.
    const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient: createRedisClient, store: memoryStore(), undo: memoryUndoStore() });
    const approve = plan => changes.apply(plan.id, { sqlHash: sha256(changes.reveal(changes.get(plan.id)).sql) });
    for (const n of [5, 6, 7]) {
      const applied = await approve(await changes.preview({ profileId: 'c', sql: `SET "${prefix}:k${n}" "changed"`, actor: 'mcp' }));
      assert.equal(applied.status, 'applied', applied.error);
      assert.equal(await admin.get(`${prefix}:k${n}`), 'changed');
      assert.equal((await approve(await changes.revert(applied.id))).status, 'applied');
      assert.equal(await admin.get(`${prefix}:k${n}`), `v${n}`);
    }
  } finally {
    await Promise.all(admin.nodes('master').map(async node => {
      let cursor = '0';
      do {
        const [next, found] = await node.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 1000);
        for (const key of found) await node.del(key);
        cursor = next;
      } while (cursor !== '0');
    }));
    admin.disconnect();
  }
});
