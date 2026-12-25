'use strict';
// The workload history of MongoDB (#603) against real servers: two samples through a monitoring
// user, the operations between them as deltas, the time per collection from top, the window's
// checks, and never a document or a value in what is kept. Skipped unless KUA_MONGO_IT names the
// servers (as reads.integration).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MongoClient } = require('mongodb');
const { resolveMysqlProfile } = require('../../routes/mysql');
const { createMongoClient } = require('./client');
const { MONGO_COUNTERS, readMongoWorkloadSample } = require('./workload');
const { evaluateMongoAdvisor, readMongoAdvisorFacts } = require('./advisor');
const { ApmDatabase } = require('../apm/database');
const { createWorkloadStore, summarizeWorkload } = require('../mysql/workload');

const SERVERS = String(process.env.KUA_MONGO_IT || '').split(',').filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port };
});
const ROOT_USER = process.env.KUA_MONGO_IT_USER || 'root';
const ROOT_PASSWORD = process.env.KUA_MONGO_IT_PASSWORD || '';

for (const server of SERVERS) {
  test(`KUA records the workload of ${server.name}: operations and collections, never documents`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const dbName = `kua_wl_${suffix}`;
    const secret = `secret-${suffix}@example.com`;
    const reader = `kua_wl_${suffix}`;
    const readerPassword = crypto.randomBytes(12).toString('hex');
    const root = new MongoClient(`mongodb://${server.host}:${server.port}/`, { auth: { username: ROOT_USER, password: ROOT_PASSWORD }, directConnection: true });
    await root.connect();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-mongo-wl-it-'));
    const database = new ApmDatabase({ filePath: path.join(dir, 'apm.sqlite3') });
    try {
      const db = root.db(dbName);
      await db.collection('orders').insertMany(Array.from({ length: 2000 }, (_, n) => ({ n, email: n === 7 ? secret : `u${n}@example.com`, status: n % 3 ? 'open' : 'paid' })));
      await db.command({ createUser: reader, pwd: readerPassword, roles: [{ role: 'clusterMonitor', db: 'admin' }] });
      const keys = { DB_ENGINE: 'mongo', MYSQL_HOST: server.host, MYSQL_PORT: server.port, MYSQL_USER: reader, MYSQL_PASSWORD: readerPassword, DB_MONGO_AUTH_SOURCE: dbName, MYSQL_TLS: 'off' };
      const client = createMongoClient(await resolveMysqlProfile('m', { getRawKeys: async () => keys }));
      const store = createWorkloadStore(database.db);
      const t0 = Date.now();
      const first = await readMongoWorkloadSample(client.session);
      assert.equal(first.server.engine, 'mongo');
      assert.equal(first.digestsReason, null, 'clusterMonitor may run top');
      for (const name of ['questions', 'op_query', 'scanned_objects', 'returned_documents']) assert.equal(typeof first.status[name], 'number', `${name} is read from serverStatus`);
      assert.ok(first.status.uptime > 0 && first.status.threads_connected >= 1);
      store.save('it', first, t0);

      // Load: 40 queries without an index, each one reads the whole collection to return one.
      for (let n = 0; n < 40; n++) await db.collection('orders').findOne({ email: `u${n * 10}@example.com` });
      const second = await readMongoWorkloadSample(client.session);
      store.save('it', second, t0 + 5 * 60 * 1000);

      const summary = summarizeWorkload(store.read('it', { from: t0 - 1, to: t0 + 10 * 60 * 1000 }), { counters: MONGO_COUNTERS });
      assert.equal(summary.enough, true);
      assert.ok(summary.counters.op_query >= 40, `${summary.counters.op_query} queries counted`);
      assert.ok(summary.counters.scanned_objects >= 40 * 70, `${summary.counters.scanned_objects} documents examined`);
      const orders = summary.digests.find(item => item.schema === dbName && item.text === 'orders');
      assert.ok(orders && orders.calls >= 40, 'top: operations of the collection between the samples');

      const kept = JSON.stringify(store.read('it', { from: t0 - 1, to: t0 + 10 * 60 * 1000 }));
      assert.ok(!kept.includes(secret) && !kept.includes('example.com'), 'no document or value is kept');

      // The window's check: documents examined per document returned.
      const facts = await readMongoAdvisorFacts(client.session);
      const report = evaluateMongoAdvisor({ facts, workload: { ...summary, counters: { ...summary.counters, returned_documents: 1000, scanned_objects: 200000 } } });
      const scans = report.findings.find(item => item.id === 'mongo_load_scans');
      assert.equal(scans.params.ratio, 200);
      assert.deepEqual(evaluateMongoAdvisor({ facts, workload: null }).sources.find(item => item.id === 'workload'), { id: 'workload', reason: 'not_recorded' });

      // A user without clusterMonitor keeps the counters, and says why the collections are missing.
      await db.command({ updateUser: reader, roles: [{ role: 'read', db: dbName }] });
      const limited = await readMongoWorkloadSample(createMongoClient(await resolveMysqlProfile('m', { getRawKeys: async () => keys })).session).catch(error => ({ error }));
      if (!limited.error) {
        assert.deepEqual(limited.digests, []);
        assert.equal(limited.digestsReason, 'forbidden');
      } else assert.equal(limited.error.kind, 'forbidden', 'serverStatus needs clusterMonitor too');
    } finally {
      database.close();
      fs.rmSync(dir, { recursive: true, force: true });
      await root.db(dbName).dropDatabase().catch(() => {});
      await root.close();
    }
  });
}
