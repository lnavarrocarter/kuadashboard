'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { BSON } = require('mongodb');
const { parseMongoStatement, pipelineOf, runMongoConsole, shapeConsoleDocuments } = require('./console');
const { assertConsoleSafe, mongoError } = require('./client');

function fake(answers = {}) {
  const log = [];
  const consoleReads = {
    aggregate: async (db, collection, pipeline, options) => { log.push({ op: 'aggregate', db, collection, pipeline, options }); return answers.aggregate ?? []; },
    explain: async (db, collection, pipeline, options) => { log.push({ op: 'explain', db, collection, pipeline, options }); return answers.explain ?? { queryPlanner: { winningPlan: { stage: 'COLLSCAN' } } }; },
    estimatedCount: async (db, collection) => { log.push({ op: 'estimatedCount', db, collection }); return 42; },
    listCollections: async db => { log.push({ op: 'listCollections', db }); return [{ name: 'orders', type: 'collection' }, { name: 'audit', type: 'view' }]; },
    listDatabases: async () => { log.push({ op: 'listDatabases' }); return { databases: [{ name: 'shop', sizeOnDisk: 1024, empty: false }] }; },
    dbStats: async db => { log.push({ op: 'dbStats', db }); return { db, collections: 2 }; },
  };
  return { session: fn => fn({ consoleReads }), log };
}

test('find with mongosh literals becomes a checked pipeline, never evaluated (#623)', () => {
  const statement = parseMongoStatement(`
    // open orders of a customer
    db.orders.find(
      { customer: ObjectId("65a1b2c3d4e5f60718293a4b"), total: { $gte: NumberDecimal("10.50") }, name: /^ac me/i, at: { $lt: ISODate('2026-01-01T00:00:00Z') }, n: -3, },
      { _id: 0, 'items.sku': 1 }
    ).sort({ at: -1 }).skip(5).limit(20);
  `);
  assert.equal(statement.kind, 'find');
  assert.equal(statement.collection, 'orders');
  assert.ok(statement.filter.customer instanceof BSON.ObjectId);
  assert.equal(statement.filter.customer.toHexString(), '65a1b2c3d4e5f60718293a4b');
  assert.equal(statement.filter.total.$gte._bsontype, 'Decimal128');
  assert.equal(statement.filter.name._bsontype, 'BSONRegExp');
  assert.equal(statement.filter.name.options, 'i');
  assert.ok(statement.filter.at.$lt instanceof Date);
  assert.equal(statement.filter.n, -3);
  assert.deepEqual(statement.projection, { _id: 0, 'items.sku': 1 });
  assert.deepEqual(pipelineOf(statement, 100), [
    { $match: statement.filter }, { $sort: { at: -1 } }, { $skip: 5 }, { $limit: 20 }, { $project: { _id: 0, 'items.sku': 1 } },
  ]);
});

test('collection forms: db["x"], db.getCollection("x"), and listings', () => {
  assert.equal(parseMongoStatement('db["my-orders"].find()').collection, 'my-orders');
  assert.equal(parseMongoStatement("db.getCollection('a.b').countDocuments({ x: 1 })").kind, 'count');
  assert.deepEqual(parseMongoStatement('show dbs'), { kind: 'listDatabases' });
  assert.deepEqual(parseMongoStatement('show collections;'), { kind: 'listCollections' });
  assert.deepEqual(parseMongoStatement('db.getCollectionNames()'), { kind: 'listCollections' });
  assert.deepEqual(parseMongoStatement('use shop'), { kind: 'use', database: 'shop' });
  assert.equal(parseMongoStatement('db.orders.find({}).count()').kind, 'count');
  assert.equal(parseMongoStatement('db.orders.distinct("city", { active: true })').field, 'city');
});

test('writes, JavaScript and $out/$merge are refused before anything reaches the server', () => {
  const refused = [
    ['db.orders.deleteMany({})', /only reads/],
    ['db.orders.insertOne({ a: 1 })', /only reads/],
    ['db.orders.updateOne({}, { $set: { a: 1 } })', /only reads/],
    ['db.orders.drop()', /only reads/],
    ['db.dropDatabase()', /only reads/],
    ['db.runCommand({ dropDatabase: 1 })', /only reads/],
    ['db.orders.aggregate([{ $match: {} }, { $out: "copy" }])', /does not run the stage \$out|does not run \$out/],
    ['db.orders.aggregate([{ $merge: { into: "x" } }])', /\$merge/],
    ['db.orders.find({ $where: "this.a > 1" })', /\$where/],
    ['db.orders.aggregate([{ $group: { _id: 1, s: { $accumulator: {} } } }])', /\$accumulator/],
    ['db.orders.find({ a: function () { return 1 } })', /not a value/],
    ['var x = 1', /JavaScript/],
    ['print(1)', /starts with db/],
    ['db.orders.find({ a: `x` })', /Template strings/],
    ['db.orders.find({ a: 1 }); db.orders.drop()', /one statement/],
    ['db.orders.find({ a: 1 > 0 })', /JavaScript/],
    ['db.orders.find({ a: process.env })', /not a value/],
    ['db.orders.find({ __proto__: { polluted: 1 } })', /__proto__/],
    ['db.orders.find({ a: 1, a: 2 })', /twice/],
    ['db.orders.aggregate([{ $match: {} }, { $collStats: {} }])', /first stage/],
    ['db.getSiblingDB("admin").users.find()', /Choose the database/],
  ];
  for (const [text, message] of refused) assert.throws(() => parseMongoStatement(text), { kind: 'invalid_query', message }, text);
});

test('the client refuses $out, $merge and JavaScript again, at any depth', () => {
  assert.throws(() => assertConsoleSafe([{ $facet: { a: [{ $out: 'x' }] } }]), { kind: 'invalid_query' });
  assert.throws(() => assertConsoleSafe([{ $match: { $expr: { $function: {} } } }]), { kind: 'invalid_query' });
  assert.doesNotThrow(() => assertConsoleSafe([{ $lookup: { from: 'b', localField: 'a', foreignField: 'a', as: 'b' } }]));
});

test('run: find in the chosen database, one row more than asked to tell there were more', async () => {
  const { session, log } = fake({ aggregate: [{ _id: 1, a: { b: 2 } }, { _id: 2, c: 'x' }, { _id: 3 }] });
  let clock = 100;
  const answer = await runMongoConsole(session, { sql: 'db.orders.find({ open: true })', schema: 'shop', limit: 2 }, { now: () => (clock += 7) });
  assert.equal(log[0].db, 'shop');
  assert.equal(log[0].collection, 'orders');
  assert.deepEqual(log[0].pipeline, [{ $match: { open: true } }, { $limit: 3 }]);
  assert.equal(answer.statement, 'find');
  assert.equal(answer.rowCount, 2);
  assert.equal(answer.truncated, 'rows');
  assert.equal(answer.elapsedMs, 7);
  assert.deepEqual(answer.columns.map(column => column.name), ['_id', 'a', 'c']);
  assert.deepEqual(answer.rows, [[1, '{"b":2}', null], [2, null, 'x']]);
  assert.deepEqual(answer.documents[0], { _id: 1, a: { b: 2 } });
});

test('run: a limit under the editor\'s is taken as asked; aggregate gets the editor\'s limit last', async () => {
  const { session, log } = fake({ aggregate: [{ _id: 'a', n: 2 }] });
  await runMongoConsole(session, { sql: 'db.orders.find().limit(5)', schema: 'shop', limit: 100 });
  assert.deepEqual(log[0].pipeline.at(-1), { $limit: 5 });
  await runMongoConsole(session, { sql: 'db.orders.aggregate([{ $group: { _id: "$city", n: { $sum: 1 } } }], { hint: { city: 1 } })', schema: 'shop', limit: 50 });
  assert.deepEqual(log[1].pipeline, [{ $group: { _id: '$city', n: { $sum: 1 } } }, { $limit: 51 }]);
  assert.deepEqual(log[1].options.hint, { city: 1 });
});

test('run: counts, distinct, listings, use and explain', async () => {
  const { session, log } = fake({ aggregate: [{ count: 9 }] });
  assert.deepEqual((await runMongoConsole(session, { sql: 'db.orders.countDocuments({ a: 1 })', schema: 'shop' })).documents, [{ count: 9 }]);
  assert.deepEqual((await runMongoConsole(session, { sql: 'db.orders.estimatedDocumentCount()', schema: 'shop' })).rows, [[42]]);
  const listed = await runMongoConsole(session, { sql: 'show collections', schema: 'shop' });
  assert.deepEqual(listed.rows, [['audit', 'view'], ['orders', 'collection']]);
  const dbs = await runMongoConsole(session, { sql: 'show dbs' });
  assert.equal(dbs.database, null);
  assert.deepEqual(dbs.rows[0], ['shop', 1024, false]);
  const used = await runMongoConsole(session, { sql: 'use reports' });
  assert.equal(used.statement, 'use');
  assert.equal(used.database, 'reports');
  const before = log.length;
  const explained = await runMongoConsole(session, { sql: 'db.orders.find({ a: 1 })', schema: 'shop', explain: true });
  assert.equal(log[before].op, 'explain');
  assert.equal(explained.statement, 'explain');
  assert.equal(explained.plan.queryPlanner.winningPlan.stage, 'COLLSCAN');
  await runMongoConsole(session, { sql: 'db.orders.distinct("tags")', schema: 'shop' });
  assert.deepEqual(log.at(-1).pipeline.slice(0, 3), [{ $match: {} }, { $unwind: { path: '$tags' } }, { $group: { _id: '$tags' } }]);
});

test('run: a database is needed, and its name is checked', async () => {
  const { session } = fake();
  await assert.rejects(runMongoConsole(session, { sql: 'db.orders.find()' }), { kind: 'invalid_schema' });
  await assert.rejects(runMongoConsole(session, { sql: 'db.orders.find()', schema: 'a/b' }), { kind: 'invalid_schema' });
});

test('results: BSON values as relaxed Extended JSON, long values cut, bytes capped', () => {
  const id = new BSON.ObjectId('65a1b2c3d4e5f60718293a4b');
  const shaped = shapeConsoleDocuments([{ _id: id, at: new Date('2026-01-02T03:04:05Z'), big: 'x'.repeat(5000) }], { limit: 10 });
  assert.deepEqual(shaped.documents[0]._id, { $oid: '65a1b2c3d4e5f60718293a4b' });
  assert.equal(shaped.rows[0][0], '{"$oid":"65a1b2c3d4e5f60718293a4b"}');
  assert.match(shaped.rows[0][2], /… \[5000 characters\]$/);
  const many = shapeConsoleDocuments(Array.from({ length: 400 }, () => ({ blob: 'y'.repeat(3000) })), { limit: 400 });
  assert.equal(many.truncated, 'bytes');
  assert.ok(many.rowCount < 400);
});

test('the server\'s message about a refused query is kept for the person only', () => {
  const error = mongoError(Object.assign(new Error('Unrecognized pipeline stage name: \'$foo\''), { name: 'MongoServerError', code: 40324 }));
  assert.equal(error.message, 'The MongoDB request failed');
  assert.match(error.serverMessage, /Unrecognized pipeline stage/);
  const auth = mongoError(Object.assign(new Error('Authentication failed.'), { name: 'MongoServerError', code: 18 }));
  assert.equal(auth.serverMessage, undefined);
});

test('limit(0) is no limit, as in mongosh', () => {
  assert.deepEqual(pipelineOf(parseMongoStatement('db.orders.find().limit(0)'), 100).at(-1), { $limit: 101 });
});
