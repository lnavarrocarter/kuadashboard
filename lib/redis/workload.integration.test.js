'use strict';
// The workload history of Redis and Valkey (#603) against real servers: two samples through a user
// that may only run INFO, the commands run between them as deltas, the window's checks, and never a
// key name or a value in what is kept. Skipped unless KUA_REDIS_IT names them (as reads.integration).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Redis = require('ioredis');
const { createRedisClient } = require('./client');
const { REDIS_COUNTERS, readRedisWorkloadSample } = require('./workload');
const { evaluateRedisAdvisor, readRedisAdvisorFacts } = require('./advisor');
const { ApmDatabase } = require('../apm/database');
const { createWorkloadStore, summarizeWorkload } = require('../mysql/workload');

const SERVERS = String(process.env.KUA_REDIS_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_PASSWORD = process.env.KUA_REDIS_IT_PASSWORD || '';

for (const server of SERVERS) {
  test(`KUA records the workload of ${server.name}: commands and counters, never keys or values`, async () => {
    const prefix = `kua_wl_${crypto.randomBytes(3).toString('hex')}`;
    const secret = `secret-${crypto.randomBytes(6).toString('hex')}`;
    const admin = new Redis({ host: server.host, port: server.port, ...(ROOT_PASSWORD ? { password: ROOT_PASSWORD } : {}), db: 6, lazyConnect: true, maxRetriesPerRequest: 0 });
    await admin.connect();
    const reader = `kua_wl_${crypto.randomBytes(3).toString('hex')}`;
    const readerPassword = crypto.randomBytes(12).toString('hex');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-redis-wl-it-'));
    const database = new ApmDatabase({ filePath: path.join(dir, 'apm.sqlite3') });
    try {
      // The read user of a workload sample needs INFO only.
      await admin.call('ACL', 'SETUSER', reader, 'on', `>${readerPassword}`, 'resetkeys', 'resetchannels', '-@all', '+info', '+ping');
      const client = createRedisClient({ host: server.host, port: server.port, user: reader, password: readerPassword, tls: 'off', db: 0 });
      const store = createWorkloadStore(database.db);
      const t0 = Date.now();
      const first = await readRedisWorkloadSample(client.session);
      assert.equal(first.server.engine, server.name.startsWith('valkey') ? 'valkey' : 'redis');
      for (const name of REDIS_COUNTERS) assert.equal(typeof first.status[name], 'number', `${name} is read from INFO`);
      assert.ok(first.status.uptime > 0 && first.status.threads_connected >= 1);
      store.save('it', first, t0);

      // Load: 300 writes and 500 reads, 200 of them of keys that do not exist.
      for (let n = 0; n < 300; n++) await admin.set(`${prefix}:${n}`, `${secret}-${n}`);
      for (let n = 0; n < 500; n++) await admin.get(`${prefix}:${n}`);
      const second = await readRedisWorkloadSample(client.session);
      store.save('it', second, t0 + 5 * 60 * 1000);

      const summary = summarizeWorkload(store.read('it', { from: t0 - 1, to: t0 + 10 * 60 * 1000 }), { counters: REDIS_COUNTERS });
      assert.equal(summary.enough, true);
      assert.ok(summary.counters.questions >= 800, `${summary.counters.questions} commands counted`);
      assert.ok(summary.counters.keyspace_hits >= 300 && summary.counters.keyspace_misses >= 200);
      const set = summary.digests.find(item => item.text === 'SET');
      const get = summary.digests.find(item => item.text === 'GET');
      assert.ok(set.calls >= 300 && get.calls >= 500, 'commandstats as deltas between the samples');
      assert.ok(summary.rates.qps > 0);

      // What is kept: command names and numbers only.
      const kept = JSON.stringify(store.read('it', { from: t0 - 1, to: t0 + 10 * 60 * 1000 }));
      assert.ok(!kept.includes(prefix) && !kept.includes(secret), 'no key name or value is kept');

      // The window's checks: enough lookups, a hit rate under 80 %.
      const facts = await readRedisAdvisorFacts(createRedisClient({ host: server.host, port: server.port, ...(ROOT_PASSWORD ? { password: ROOT_PASSWORD } : {}), tls: 'off', db: 0 }).session);
      const lowRate = evaluateRedisAdvisor({ facts, workload: { ...summary, counters: { ...summary.counters, keyspace_hits: 300, keyspace_misses: 900 } } });
      assert.ok(lowRate.findings.some(item => item.id === 'redis_load_hit_rate'));
      const none = evaluateRedisAdvisor({ facts, workload: null });
      assert.deepEqual(none.sources.find(item => item.id === 'workload'), { id: 'workload', reason: 'not_recorded' });

      // CONFIG RESETSTAT puts the counters back to zero: no negative delta.
      await admin.call('CONFIG', 'RESETSTAT');
      store.save('it', await readRedisWorkloadSample(client.session), t0 + 10 * 60 * 1000);
      const after = summarizeWorkload(store.read('it', { from: t0 - 1, to: t0 + 20 * 60 * 1000 }), { counters: REDIS_COUNTERS });
      for (const [name, value] of Object.entries(after.counters)) assert.ok(value >= 0, `${name} = ${value}`);
      assert.ok(after.digests.every(item => item.calls > 0 && item.totalMs >= 0));
    } finally {
      database.close();
      fs.rmSync(dir, { recursive: true, force: true });
      const keys = await admin.keys(`${prefix}:*`).catch(() => []);
      if (keys.length) await admin.del(...keys).catch(() => {});
      await admin.call('ACL', 'DELUSER', reader).catch(() => {});
      admin.disconnect();
    }
  });
}
