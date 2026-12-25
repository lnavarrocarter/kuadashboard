'use strict';
// MongoDB level 1 (#548) against real servers: KUA reads through a monitoring user, never returns a
// value, and refuses writes and administration. Skipped unless KUA_MONGO_IT lists the servers as
// name=host:port (comma-separated) with a root user KUA_MONGO_IT_USER / KUA_MONGO_IT_PASSWORD that
// seeds the data and creates the read user.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');
const { resolveMysqlProfile } = require('../../routes/mysql');
const { createMongoClient } = require('./client');
const { readDatabase, readHealth, readOverview } = require('./reads');
const { evaluateMongoAdvisor, readMongoAdvisorFacts } = require('./advisor');
const { readDocuments } = require('./documents');

const SERVERS = String(process.env.KUA_MONGO_IT || '').split(',').filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port };
});
const ROOT_USER = process.env.KUA_MONGO_IT_USER || 'root';
const ROOT_PASSWORD = process.env.KUA_MONGO_IT_PASSWORD || '';

for (const server of SERVERS) {
  test(`MongoDB level 1 on ${server.name}: structure and health without values, writes refused`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const dbName = `kua_it_${suffix}`;
    const reader = `kua_ro_${suffix}`;
    const readerPassword = crypto.randomBytes(12).toString('hex');
    const secret = `secret-${suffix}@example.com`;
    const root = new MongoClient(`mongodb://${server.host}:${server.port}/`, { auth: { username: ROOT_USER, password: ROOT_PASSWORD }, directConnection: true });
    await root.connect();
    try {
      const db = root.db(dbName);
      await db.command({ profile: 1, slowms: 0 });
      const docs = Array.from({ length: 3000 }, (_, n) => ({ email: n === 7 ? secret : `user${n}@example.com`, age: n % 90, city: `C${n % 10}`, profile: { plan: n % 2 ? 'pro' : 'free', tags: ['a', 'b'] } }));
      await db.collection('customers').insertMany(docs);
      await db.collection('customers').createIndex({ age: 1 });
      await db.collection('customers').createIndex({ age: 1, email: 1 });
      await db.collection('notes').insertMany([{ text: 'x' }]);
      // An application that filters by city: no index starts with it.
      for (let n = 0; n < 6; n += 1) await db.collection('customers').find({ city: `C${n}` }, { appName: 'shop' }).toArray();
      await db.command({ createUser: reader, pwd: readerPassword, roles: [{ role: 'clusterMonitor', db: 'admin' }, { role: 'readAnyDatabase', db: 'admin' }] });

      const keys = { DB_ENGINE: 'mongo', MYSQL_HOST: server.host, MYSQL_PORT: server.port, MYSQL_USER: reader, MYSQL_PASSWORD: readerPassword, DB_MONGO_AUTH_SOURCE: dbName, MYSQL_TLS: 'off', MYSQL_AI_LEVEL: '3' };
      const profile = await resolveMysqlProfile('m', { getRawKeys: async () => keys });
      assert.equal(profile.policy.level, 3, 'MongoDB connections take every level: documents at 2, approved changes at 3');
      const client = createMongoClient(profile);
      const tested = await client.testConnection();
      assert.match(String(tested.version), /^[78]\./);

      const overview = await readOverview(client.session);
      assert.equal(overview.server.engine, 'mongo');
      assert.ok(overview.databases.some(item => item.name === dbName));
      assert.ok(overview.connections.current >= 1);

      const database = await readDatabase(client.session, dbName);
      const customers = database.collections.find(item => item.name === 'customers');
      assert.equal(customers.count, 3000);
      assert.deepEqual(customers.indexes.map(index => index.name).sort(), ['_id_', 'age_1', 'age_1_email_1']);
      assert.equal(customers.structure.sampled, 20);
      const paths = Object.fromEntries(customers.structure.fields.map(field => [field.path, field]));
      assert.deepEqual(Object.keys(paths.email.types), ['string']);
      assert.ok(paths['profile.plan'], 'nested fields');
      assert.deepEqual(paths['profile.tags'].arrayOf, ['string']);

      const health = await readHealth(client.session);
      assert.equal(health.operations.available, true);
      assert.equal(health.profiler.databases.find(item => item.name === dbName).level, 1);
      const cityScans = health.profiler.entries.filter(entry => entry.ns === `${dbName}.customers` && entry.filterFields.includes('city'));
      assert.ok(cityScans.length >= 6, `${cityScans.length} profiled city filters`);

      const report = evaluateMongoAdvisor({ facts: await readMongoAdvisorFacts(client.session) });
      const ids = report.findings.map(item => item.id);
      assert.ok(ids.includes('mongo_collscan'), ids.join());
      assert.ok(ids.includes('mongo_filter_without_index'), ids.join());
      assert.ok(ids.includes('mongo_redundant_index'), ids.join());
      assert.ok(report.findings.find(item => item.id === 'mongo_filter_without_index').suggestions[0].includes('createIndex({ "city": 1 })'));

      // No value leaves KUA: not the secret, not a city, not a plan.
      const answer = JSON.stringify([overview, database, health, report]);
      for (const value of [secret, '"C3"', '"pro"', readerPassword]) assert.ok(!answer.includes(value), `${value} leaked`);

      // Writes and administration are refused before they are sent, and the role refuses the rest.
      await assert.rejects(client.session(mongo => mongo.aggregate(dbName, 'customers', [{ $sample: { size: 1 } }, { $out: 'copy' }])), { kind: 'invalid_query' });
      await assert.rejects(client.session(mongo => mongo.aggregate(dbName, 'customers', [{ $match: {} }])), { kind: 'invalid_query' });
      await assert.rejects(client.session(mongo => mongo.aggregate(dbName, 'customers', [{ $sample: { size: 1 } }, { $project: { x: { $function: { body: 'return 1', args: [], lang: 'js' } } } }])), { kind: 'invalid_query' });
      for (const command of [{ dropDatabase: 1 }, { insert: 'customers', documents: [{}] }, { shutdown: 1 }, { profile: 0 }, { eval: '1' }]) {
        await assert.rejects(client.session(mongo => mongo.command(dbName, command)), { kind: 'invalid_query' }, JSON.stringify(command));
      }
      assert.equal(await root.db(dbName).collection('copy').countDocuments(), 0);

      // Level 2 (#548): documents through a checked find or pipeline, masked by field name.
      await db.collection('accounts').insertMany([{ owner: 'ana', apiToken: 'tok-1', plan: 'pro' }, { owner: 'bea', apiToken: 'tok-2', plan: 'free' }]);
      const found = await readDocuments(client.session, { database: dbName, collection: 'customers', filter: { age: { $gte: 85 } }, projection: { _id: 0, email: 1, age: 1 }, sort: { age: -1 }, limit: 5 });
      assert.equal(found.count, 5);
      assert.equal(found.more, true);
      assert.ok(found.documents.every(doc => doc.age >= 85 && Object.keys(doc).sort().join() === 'age,email'), JSON.stringify(found.documents[0]));
      const grouped = await readDocuments(client.session, { database: dbName, collection: 'customers', pipeline: [{ $group: { _id: '$profile.plan', n: { $sum: 1 } } }, { $sort: { _id: 1 } }] });
      assert.deepEqual(grouped.documents, [{ _id: 'free', n: 1500 }, { _id: 'pro', n: 1500 }]);
      const accounts = await readDocuments(client.session, { database: dbName, collection: 'accounts', filter: { plan: 'pro' } });
      assert.equal(accounts.documents[0].apiToken, '[masked]');
      assert.equal(accounts.masked, true);
      assert.ok(!JSON.stringify(accounts).includes('tok-1'));
      // As in MySQL, a filter may use it; the value stays masked, and a copy under another name is refused.
      const byToken = await readDocuments(client.session, { database: dbName, collection: 'accounts', filter: { apiToken: 'tok-1' } });
      assert.deepEqual(byToken.documents.map(doc => [doc.owner, doc.apiToken]), [['ana', '[masked]']]);
      await assert.rejects(readDocuments(client.session, { database: dbName, collection: 'accounts', pipeline: [{ $project: { t: '$apiToken' } }] }), { kind: 'policy' });
      await assert.rejects(readDocuments(client.session, { database: dbName, collection: 'customers', pipeline: [{ $match: {} }, { $out: 'stolen' }] }), { kind: 'invalid_query' });
      assert.equal(await root.db(dbName).collection('stolen').countDocuments(), 0);

      const wrong = createMongoClient(await resolveMysqlProfile('m', { getRawKeys: async () => ({ ...keys, MYSQL_PASSWORD: 'wrong' }) }));
      await assert.rejects(wrong.testConnection(), error => { assert.equal(error.kind, 'invalid_credentials'); assert.ok(!error.message.includes('wrong')); return true; });
    } finally {
      await root.db(dbName).command({ dropUser: reader }).catch(() => {});
      await root.db(dbName).command({ profile: 0 }).catch(() => {});
      await root.db(dbName).dropDatabase().catch(() => {});
      await root.close();
    }
  });
}

if (!SERVERS.length) test('MongoDB integration', { skip: 'KUA_MONGO_IT is not set' }, () => {});
