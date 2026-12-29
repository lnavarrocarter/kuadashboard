'use strict';
// The person's MongoDB query editor (#623) against real servers: mongosh statements become reads,
// writes and JavaScript never reach the server, and the person may read across collections.
// Skipped unless KUA_MONGO_IT lists the servers as name=host:port (comma-separated) with a root
// user KUA_MONGO_IT_USER / KUA_MONGO_IT_PASSWORD that seeds the data and creates the read user.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const { resolveMysqlProfile } = require('../../routes/mysql');
const { createMongoClient } = require('./client');
const { runMongoConsole } = require('./console');

const SERVERS = String(process.env.KUA_MONGO_IT || '').split(',').filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port };
});
const ROOT_USER = process.env.KUA_MONGO_IT_USER || 'root';
const ROOT_PASSWORD = process.env.KUA_MONGO_IT_PASSWORD || '';

for (const server of SERVERS) {
  test(`MongoDB query editor on ${server.name}: find, aggregate with $lookup, counts, explain; writes refused`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const dbName = `kua_console_${suffix}`;
    const reader = `kua_console_${suffix}`;
    const readerPassword = crypto.randomBytes(12).toString('hex');
    const root = new MongoClient(`mongodb://${server.host}:${server.port}/`, { auth: { username: ROOT_USER, password: ROOT_PASSWORD }, directConnection: true });
    await root.connect();
    try {
      const db = root.db(dbName);
      const customers = Array.from({ length: 30 }, (_, n) => ({ _id: n, name: `C${n}`, city: n % 3 ? 'Antofagasta' : 'Santiago', tags: n % 2 ? ['a', 'b'] : ['b'] }));
      await db.collection('customers').insertMany(customers);
      await db.collection('orders').insertMany(Array.from({ length: 90 }, (_, n) => ({ customer: n % 30, total: n * 10, at: new Date(Date.UTC(2026, 0, 1 + (n % 28))) })));
      await db.collection('customers').createIndex({ city: 1 });
      await db.command({ createUser: reader, pwd: readerPassword, roles: [{ role: 'read', db: dbName }] });

      const keys = { DB_ENGINE: 'mongo', MYSQL_HOST: server.host, MYSQL_PORT: server.port, MYSQL_USER: reader, MYSQL_PASSWORD: readerPassword, DB_MONGO_AUTH_SOURCE: dbName, MYSQL_TLS: 'off', MYSQL_AI_LEVEL: '1' };
      const client = createMongoClient(await resolveMysqlProfile('m', { getRawKeys: async () => keys }));
      const run = (sql, extra = {}) => runMongoConsole(client.session, { sql, schema: dbName, ...extra });

      const found = await run('db.customers.find({ city: "Santiago" }, { _id: 1, name: 1 }).sort({ _id: -1 }).limit(3)');
      assert.equal(found.statement, 'find');
      assert.deepEqual(found.documents, [{ _id: 27, name: 'C27' }, { _id: 24, name: 'C24' }, { _id: 21, name: 'C21' }]);
      assert.equal(found.truncated, false);

      const capped = await run('db.orders.find({})', { limit: 50 });
      assert.equal(capped.rowCount, 50);
      assert.equal(capped.truncated, 'rows');

      const dated = await run('db.orders.countDocuments({ at: { $gte: ISODate("2026-01-28T00:00:00Z") } })');
      assert.deepEqual(dated.documents, [{ count: 3 }]);

      const joined = await run(`db.customers.aggregate([
        { $match: { _id: { $in: [1, 2] } } },
        { $lookup: { from: 'orders', localField: '_id', foreignField: 'customer', as: 'orders' } },
        { $project: { _id: 1, n: { $size: '$orders' } } },
        { $sort: { _id: 1 } },
      ])`);
      assert.deepEqual(joined.documents, [{ _id: 1, n: 3 }, { _id: 2, n: 3 }]);

      assert.deepEqual((await run('db.customers.distinct("tags")')).documents, [{ value: 'a' }, { value: 'b' }]);
      assert.deepEqual((await run('db.customers.estimatedDocumentCount()')).documents, [{ count: 30 }]);
      assert.deepEqual((await run('show collections')).rows.map(row => row[0]), ['customers', 'orders']);

      const explained = await run('db.customers.find({ city: "Santiago" })', { explain: true });
      assert.equal(explained.statement, 'explain');
      assert.match(JSON.stringify(explained.plan), /IXSCAN/);

      // The server's own words about a query it refused reach the person.
      await assert.rejects(run('db.customers.aggregate([{ $group: { _id: { $nope: 1 } } }])'), error => error.kind === 'failed' && /nope/i.test(error.serverMessage || ''));

      for (const refused of ['db.customers.deleteMany({})', 'db.customers.aggregate([{ $out: "copy" }])', 'db.customers.find({ $where: "true" })', 'db.dropDatabase()']) {
        await assert.rejects(run(refused), { kind: 'invalid_query' }, refused);
      }
      assert.equal(await db.collection('customers').countDocuments(), 30);
      assert.deepEqual((await db.listCollections({ name: 'copy' }).toArray()), []);
    } finally {
      await root.db(dbName).command({ dropUser: reader }).catch(() => {});
      await root.db(dbName).dropDatabase().catch(() => {});
      await root.close();
    }
  });
}
