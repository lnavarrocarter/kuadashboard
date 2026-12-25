'use strict';
// MongoDB changes at level 3 (#548), against real servers, through the shared change service:
// proposed with the write user's fingerprint, approved by hash, aborted when the document changes,
// and undone. Skipped unless KUA_MONGO_IT names the servers (see reads.integration.test.js).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { MongoClient, ObjectId } = require('mongodb');
const { createMongoClient } = require('./client');
const { createMysqlChanges, memoryStore, sha256 } = require('../mysql/changes');
const { memoryUndoStore } = require('../mysql/undoStore');

const SERVERS = String(process.env.KUA_MONGO_IT || '').split(',').filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_USER = process.env.KUA_MONGO_IT_USER || 'root';
const ROOT_PASSWORD = process.env.KUA_MONGO_IT_PASSWORD || '';

for (const server of SERVERS) {
  test(`MongoDB level 3 on ${server.name}: insertOne, updateOne and deleteOne approved by hash, aborted when the document changes, and undone`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const dbName = `kua_it_w_${suffix}`;
    const writer = `kua_rw_${suffix}`;
    const writerPassword = crypto.randomBytes(12).toString('hex');
    const root = new MongoClient(`mongodb://${server.host}:${server.port}/`, { auth: { username: ROOT_USER, password: ROOT_PASSWORD }, directConnection: true });
    await root.connect();
    const db = root.db(dbName);
    try {
      // The write user: readWrite on this database only, as the dialog asks.
      await root.db('admin').command({ createUser: writer, pwd: writerPassword, roles: [{ role: 'readWrite', db: dbName }] });
      const ana = new ObjectId();
      await db.collection('customers').insertOne({ _id: ana, name: 'Ana', email: 'ana@example.com', visits: 3, profile: { plan: 'free' } });

      const profile = { engine: 'mongo', host: server.host, port: server.port, user: ROOT_USER, password: ROOT_PASSWORD, tls: 'off', mongo: { authSource: 'admin' }, policy: { level: 3, id: 'request-writes', production: false }, writer: { user: writer, password: writerPassword }, agentSchemas: [dbName], maskColumns: [] };
      const undo = memoryUndoStore();
      const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient: createMongoClient, store: memoryStore(), undo });
      const approve = async plan => changes.apply(plan.id, { sqlHash: sha256(changes.reveal(changes.get(plan.id)).sql) });
      const id = JSON.stringify({ _id: { $oid: ana.toHexString() } });

      // updateOne: before and after, masked; approved only by the hash of the text shown.
      const update = await changes.preview({ profileId: 'm', sql: `updateOne("${dbName}", "customers", ${id}, {"$set": {"profile.plan": "pro", "email": "ana@new.example"}, "$inc": {"visits": 1}})`, actor: 'mcp' });
      assert.deepEqual([update.engine, update.kind, update.table], ['mongo', 'update', { schema: dbName, name: 'customers' }]);
      const field = (side, name) => update.dryRun[side].rows.find(row => row[0] === name)?.[1];
      assert.deepEqual([field('before', 'visits'), field('after', 'visits'), field('after', 'profile'), field('after', 'email')], ['3', '4', '{"plan":"pro"}', '[masked]']);
      assert.ok(!JSON.stringify(update.dryRun).includes('ana@'));
      await assert.rejects(changes.apply(update.id, { sqlHash: 'x' }), { kind: 'invalid_query' });
      const updated = await approve(update);
      assert.equal(updated.status, 'applied', updated.error);
      assert.deepEqual(await db.collection('customers').findOne({ _id: ana }, { projection: { _id: 0 } }), { name: 'Ana', email: 'ana@new.example', visits: 4, profile: { plan: 'pro' } });
      assert.equal(updated.undo.available, true);

      // Its undo puts back the whole document.
      const undone = await approve(await changes.revert(update.id));
      assert.equal(undone.status, 'applied', undone.error);
      assert.deepEqual(await db.collection('customers').findOne({ _id: ana }, { projection: { _id: 0 } }), { name: 'Ana', email: 'ana@example.com', visits: 3, profile: { plan: 'free' } });

      // A document written after the request: the change aborts and nothing is written.
      const stale = await changes.preview({ profileId: 'm', sql: `deleteOne("${dbName}", "customers", ${id})`, actor: 'mcp' });
      await db.collection('customers').updateOne({ _id: ana }, { $inc: { visits: 10 } });
      const aborted = await approve(stale);
      assert.equal(aborted.status, 'aborted');
      assert.equal((await db.collection('customers').findOne({ _id: ana })).visits, 13);

      // deleteOne, then its undo inserts the document again, as it was.
      const deleted = await approve(await changes.preview({ profileId: 'm', sql: `deleteOne("${dbName}", "customers", ${id})`, actor: 'mcp' }));
      assert.equal(deleted.status, 'applied', deleted.error);
      assert.equal(await db.collection('customers').countDocuments(), 0);
      assert.equal((await approve(await changes.revert(deleted.id))).status, 'applied');
      assert.equal((await db.collection('customers').findOne({ _id: ana })).visits, 13);

      // insertOne without _id: KUA adds one to the text approved; its undo deletes that document only.
      const insert = await changes.preview({ profileId: 'm', sql: `insertOne("${dbName}", "customers", {"name": "Bea", "since": {"$date": "2026-01-02T00:00:00Z"}})`, actor: 'mcp' });
      assert.match(changes.reveal(insert).sql, /"_id":\{"\$oid":"[0-9a-f]{24}"\}/);
      const inserted = await approve(insert);
      assert.equal(inserted.status, 'applied', inserted.error);
      const bea = await db.collection('customers').findOne({ name: 'Bea' });
      assert.ok(bea.since instanceof Date);
      assert.equal((await approve(await changes.revert(inserted.id))).status, 'applied');
      assert.equal(await db.collection('customers').countDocuments({ name: 'Bea' }), 0);

      // An undo after the document was written again aborts, and keeps those later writes.
      const again = await approve(await changes.preview({ profileId: 'm', sql: `updateOne("${dbName}", "customers", ${id}, {"$unset": {"profile": ""}})`, actor: 'mcp' }));
      assert.equal(again.status, 'applied', again.error);
      await db.collection('customers').updateOne({ _id: ana }, { $set: { name: 'Ana María' } });
      const late = await approve(await changes.revert(again.id));
      assert.equal(late.status, 'aborted');
      assert.equal((await db.collection('customers').findOne({ _id: ana })).name, 'Ana María');

      // Refused before anything runs: other operators, other databases, an upsert-like filter.
      for (const sql of [
        `updateOne("${dbName}", "customers", ${id}, {"$rename": {"name": "n"}})`,
        `updateOne("${dbName}", "customers", {"name": "Ana"}, {"$set": {"x": 1}})`,
        `deleteOne("admin", "system.users", {"_id": "x"})`,
        `deleteOne("other", "customers", ${id})`,
        `insertOne("${dbName}", "customers", {"$where": "1"})`,
        `db.customers.drop()`,
      ]) await assert.rejects(changes.preview({ profileId: 'm', sql, actor: 'mcp' }), error => ['invalid_query', 'policy', 'schema_not_allowed', 'invalid_schema'].includes(error.kind), sql);
      // The write user cannot read or write outside its database.
      await assert.rejects(createMongoClient({ ...profile }).writeSession(write => write.findOne('admin', 'system.users', {})), { kind: 'forbidden' });
    } finally {
      await db.dropDatabase().catch(() => {});
      await root.db('admin').command({ dropUser: writer }).catch(() => {});
      await root.close();
    }
  });
}
