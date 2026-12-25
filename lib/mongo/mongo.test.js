'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkCommand, checkPipeline, classifyMongoError, clientOptions, connectionOf, createMongoClient, mongoError, serverOf } = require('./client');
const { STRUCTURE_PIPELINE, databaseName, indexOf, structureOf } = require('./reads');
const { evaluateMongoAdvisor } = require('./advisor');

test('MongoDB reads (#548): only read commands and metadata pipelines, never $out, $merge or JavaScript', () => {
  for (const doc of [{ serverStatus: 1 }, { listCollections: 1, nameOnly: false }, { profile: -1 }, { connectionStatus: 1 }]) assert.doesNotThrow(() => checkCommand(doc), JSON.stringify(doc));
  for (const doc of [{ dropDatabase: 1 }, { insert: 'c', documents: [] }, { update: 'c' }, { profile: 0 }, { profile: 2 }, { eval: '1' }, { shutdown: 1 }, { createUser: 'x' }, { mapReduce: 'c' }, {}]) {
    assert.throws(() => checkCommand(doc), { kind: 'invalid_query' }, JSON.stringify(doc));
  }
  assert.doesNotThrow(() => checkPipeline([{ $collStats: { storageStats: {} } }]));
  assert.doesNotThrow(() => checkPipeline(STRUCTURE_PIPELINE(20)));
  for (const pipeline of [
    [], [{ $match: {} }], [{ $sample: { size: 1 } }, { $out: 'x' }], [{ $sample: { size: 1 } }, { $merge: { into: 'x' } }],
    [{ $sample: { size: 1 } }, { $project: { x: { $function: { body: '', args: [], lang: 'js' } } } }],
    [{ $sample: { size: 1 } }, { $group: { _id: 1, x: { $accumulator: {} } } }], [{ $sample: { size: 1 } }, { $lookup: { from: 'other' } }],
    [{ $sample: { size: 1 }, $limit: 1 }], [{ $currentOp: {} }, { $match: { $where: 'true' } }],
  ]) assert.throws(() => checkPipeline(pipeline), { kind: 'invalid_query' }, JSON.stringify(pipeline));
});

test('MongoDB connection strings and options: credentials never in the URL, SRV and replica sets connect directly', () => {
  const profile = { host: 'db.lan', port: 27018, user: 'kua', password: 'p@ss/word', tls: 'verify', mongo: { hosts: [{ host: 'db2.lan', port: 27017 }], replicaSet: 'rs0', authSource: 'app' } };
  assert.equal(connectionOf(profile), 'mongodb://db.lan:27018,db2.lan:27017/');
  assert.equal(connectionOf({ host: 'c0.mongodb.net', tls: 'verify', mongo: { srv: true } }), 'mongodb+srv://c0.mongodb.net/');
  assert.equal(connectionOf(profile, { host: '127.0.0.1', port: 41000 }), 'mongodb://127.0.0.1:41000/');
  const options = clientOptions(profile, { direct: false });
  assert.deepEqual(options.auth, { username: 'kua', password: 'p@ss/word' });
  assert.equal(options.authSource, 'app');
  assert.equal(options.replicaSet, 'rs0');
  assert.equal(options.tls, true);
  assert.equal(options.retryWrites, false);
  assert.equal(clientOptions({ ...profile, tls: 'verify-ca' }, { direct: true }).tlsAllowInvalidHostnames, true);
  // Through a tunnel: one host, directly, and TLS still checks the server's name.
  const tunneled = clientOptions({ ...profile, transport: { kind: 'ssh' } }, { direct: true });
  assert.equal(tunneled.directConnection, true);
  assert.equal(tunneled.replicaSet, undefined);
  assert.equal(tunneled.servername, 'db.lan');
  assert.equal(clientOptions({ host: 'h', tls: 'off', mongo: {} }, { direct: true }).auth, undefined);
});

test('MongoDB errors are classified without their text', () => {
  const cases = [
    [{ name: 'MongoServerError', code: 18, message: 'Authentication failed.' }, 'invalid_credentials'],
    [{ name: 'MongoServerError', code: 13, message: 'not authorized on shop to execute command { find: "secret" }' }, 'forbidden'],
    [{ name: 'MongoServerError', code: 50, message: 'operation exceeded time limit' }, 'timeout'],
    [{ name: 'MongoServerSelectionError', message: 'connect ECONNREFUSED 127.0.0.1:1' }, 'unreachable'],
    [{ name: 'MongoServerSelectionError', message: 'self-signed certificate in certificate chain' }, 'tls'],
    [{ name: 'MongoParseError', message: 'Invalid scheme' }, 'invalid_profile'],
    [{ name: 'MongoServerError', code: 59, message: 'no such command: $collStats' }, 'unsupported'],
  ];
  for (const [error, kind] of cases) assert.equal(classifyMongoError(error), kind, error.message);
  const safe = mongoError(cases[1][0]);
  assert.equal(safe.kind, 'forbidden');
  assert.ok(!safe.message.includes('secret'));
  assert.equal(serverOf({ version: '8.0.4' }, { setName: 'rs0', isWritablePrimary: true }, 'c0.abc.mongodb.net').flavor, 'atlas');
  assert.equal(serverOf({ version: '5.0.0' }, { ismaster: true }, 'docs.cluster-x.docdb.amazonaws.com').flavor, 'documentdb');
  assert.equal(serverOf({}, { msg: 'isdbgrid' }, 'h').topology, 'sharded');
});

test('a refused command is never sent, and the session closes its client', async () => {
  const sent = [];
  let closed = 0;
  class FakeClient {
    async connect() {}
    db(name) { return { command: async doc => { sent.push([name, Object.keys(doc)[0]]); return Object.keys(doc)[0] === 'buildInfo' ? { version: '7.0.1' } : { isWritablePrimary: true }; } }; }
    async close() { closed += 1; }
  }
  const client = createMongoClient({ host: 'h', tls: 'off', mongo: {} }, { MongoClient: FakeClient });
  await assert.rejects(client.session(mongo => mongo.command('shop', { drop: 'customers' })), { kind: 'invalid_query' });
  assert.deepEqual(sent.map(item => item[1]).sort(), ['buildInfo', 'hello']);
  assert.equal(closed, 1);
  assert.throws(() => databaseName('a.b'), { kind: 'invalid_schema' });
  assert.throws(() => databaseName(''), { kind: 'invalid_schema' });
});

test('structure: field paths, types and shares from the server projection, never values', () => {
  const samples = [
    { f: [{ k: '_id', t: 'objectId' }, { k: 'email', t: 'string' }, { k: 'address', t: 'object', o: [{ k: 'city', t: 'string' }] }, { k: 'tags', t: 'array', a: ['string', 'int'] }] },
    { f: [{ k: '_id', t: 'objectId' }, { k: 'email', t: 'null' }] },
  ];
  const structure = structureOf(samples);
  const byPath = Object.fromEntries(structure.fields.map(field => [field.path, field]));
  assert.equal(structure.sampled, 2);
  assert.deepEqual(byPath.email.types, { string: 1, null: 1 });
  assert.equal(byPath['address.city'].share, 0.5);
  assert.deepEqual(byPath.tags.arrayOf, ['int', 'string']);
  const index = indexOf({ name: 'p', key: { status: 1, at: -1 }, partialFilterExpression: { status: { $eq: 'secret' } }, expireAfterSeconds: 60 }, { accesses: { ops: 4, since: new Date('2026-12-01') } });
  assert.deepEqual(index.keys, [{ field: 'status', kind: 1 }, { field: 'at', kind: -1 }]);
  assert.deepEqual(index.partialFields, ['status']);
  assert.ok(!JSON.stringify(index).includes('secret'));
});

test('MongoDB advisor: unused and redundant indexes, COLLSCAN and filters without an index, server and replica set', () => {
  const now = Date.parse('2026-12-25T00:00:00Z');
  const old = '2026-12-01T00:00:00Z';
  const collections = [{
    name: 'customers', type: 'collection', count: 50000, indexUsage: 'available',
    indexes: [
      { name: '_id_', keys: [{ field: '_id', kind: 1 }], ops: 9, since: old },
      { name: 'age_1', keys: [{ field: 'age', kind: 1 }], ops: 0, since: old },
      { name: 'age_1_email_1', keys: [{ field: 'age', kind: 1 }, { field: 'email', kind: 1 }], ops: 3, since: old },
    ],
  }, { name: 'logs', type: 'collection', count: 20000, indexUsage: 'available', indexes: [{ name: '_id_', keys: [{ field: '_id', kind: 1 }], ops: 0, since: old }] }];
  const entries = Array.from({ length: 6 }, () => ({ ns: 'shop.customers', op: 'query', millis: 1500, planSummary: 'COLLSCAN', docsExamined: 50000, returned: 1, filterFields: ['city'], sortFields: [] }));
  const facts = {
    overview: {
      server: { engine: 'mongo', topology: 'replicaset', uptimeSeconds: 100 }, connections: { current: 900, available: 100 }, cache: { maxBytes: 100, dirtyBytes: 30 }, queue: { readers: 8, writers: 4 },
      replication: { available: true, members: [{ name: 'a', state: 'PRIMARY', health: 1 }, { name: 'b', state: 'SECONDARY', health: 1, lagSeconds: 700 }, { name: 'c', state: '(not reachable/healthy)', health: 0 }] },
    },
    health: { operations: { available: true, longest: [{ op: 'query', ns: 'shop.customers', seconds: 900 }] }, profiler: { available: true, databases: [{ name: 'shop', level: 1 }], entries } },
    databases: [{ database: 'shop', collections }],
  };
  const report = evaluateMongoAdvisor({ facts, now });
  const ids = report.findings.map(item => item.id);
  for (const id of ['mongo_unused_index', 'mongo_redundant_index', 'mongo_big_collection_no_index', 'mongo_collscan', 'mongo_filter_without_index', 'mongo_connections_near_limit', 'mongo_cache_dirty', 'mongo_queued_operations', 'mongo_long_operations', 'mongo_member_unhealthy', 'mongo_replication_lag']) assert.ok(ids.includes(id), id);
  assert.equal(report.findings.find(item => item.id === 'mongo_collscan').severity, 'high');
  assert.match(report.findings.find(item => item.id === 'mongo_filter_without_index').suggestions[0], /createIndex\(\{ "city": 1 \}\)/);
  assert.deepEqual(report.findings.find(item => item.id === 'mongo_unused_index').items.map(item => item.index), ['age_1']);
  // With the profiler off the query checks are skipped and say so.
  const quiet = evaluateMongoAdvisor({ facts: { ...facts, health: { operations: {}, profiler: { available: true, databases: [{ name: 'shop', level: 0 }], entries: [] } } }, now });
  assert.ok(!quiet.findings.some(item => item.id === 'mongo_collscan'));
  assert.ok(quiet.sources.some(source => source.id === 'profiler' && source.reason === 'profiler_off'));
  assert.ok(evaluateMongoAdvisor({ facts: { ...facts, overview: { ...facts.overview, server: { topology: 'standalone' }, replication: null } }, production: true, now }).findings.some(item => item.id === 'mongo_standalone_production'));
});
