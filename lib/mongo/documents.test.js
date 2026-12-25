'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { readDocuments, readPipeline } = require('./documents');

const fakeSession = docs => {
  const calls = [];
  return { calls, session: async fn => fn({ readDocuments: async (db, collection, pipeline, options) => { calls.push({ db, collection, pipeline, options }); return docs; } }) };
};

test('a find becomes a pipeline with KUA\'s limit, takes Extended JSON, and answers masked relaxed JSON', async () => {
  const id = new ObjectId();
  const { calls, session } = fakeSession([{ _id: id, email: 'a@x.io', password: 'hunter2', profile: { apiToken: 't', plan: 'pro' }, note: 'x'.repeat(3000) }, { _id: new ObjectId() }]);
  const answer = await readDocuments(session, { database: 'shop', collection: 'customers', filter: { _id: { $oid: id.toHexString() } }, projection: { password: 0 }, sort: { age: -1 }, limit: 1 });
  assert.equal(calls[0].pipeline[0].$match._id.toHexString(), id.toHexString());
  assert.deepEqual(calls[0].pipeline.slice(1), [{ $sort: { age: -1 } }, { $limit: 2 }, { $project: { password: 0 } }]);
  assert.equal(answer.count, 1);
  assert.equal(answer.more, true);
  assert.equal(answer.masked, true);
  assert.deepEqual(answer.documents[0]._id, { $oid: id.toHexString() });
  assert.equal(answer.documents[0].password, '[masked]');
  assert.equal(answer.documents[0].profile.apiToken, '[masked]');
  assert.equal(answer.documents[0].profile.plan, 'pro');
  assert.match(answer.documents[0].note, /… \[3000 characters\]$/);
});

test('refused: system databases and collections, databases outside the list, writes, JavaScript and sensitive fields', async () => {
  const { session } = fakeSession([]);
  const refused = async (input, kind, options) => assert.rejects(readDocuments(session, input, options), error => error.kind === kind);
  await refused({ database: 'admin', collection: 'users' }, 'policy');
  await refused({ database: 'shop', collection: 'system.profile' }, 'policy');
  await refused({ database: 'crm', collection: 'leads' }, 'schema_not_allowed', { allowedDatabases: ['shop'] });
  await refused({ database: 'shop', collection: 'c', pipeline: [{ $match: {} }, { $out: 'copy' }] }, 'invalid_query');
  await refused({ database: 'shop', collection: 'c', pipeline: [{ $lookup: { from: 'users', as: 'u' } }] }, 'invalid_query');
  await refused({ database: 'shop', collection: 'c', filter: { $where: 'sleep(1000)' } }, 'invalid_query');
  await refused({ database: 'shop', collection: 'c', pipeline: [{ $facet: { a: [{ $merge: 'x' }] } }] }, 'invalid_query');
  // A copy under another name would come out in the clear: the answer masks by name.
  await refused({ database: 'shop', collection: 'c', pipeline: [{ $project: { x: '$password' } }] }, 'policy');
  await refused({ database: 'shop', collection: 'c', pipeline: [{ $project: { x: '$$ROOT.apiToken' } }] }, 'policy');
  await refused({ database: 'shop', collection: 'c', pipeline: [{ $group: { _id: '$email' } }] }, 'policy');
  await refused({ database: 'shop', collection: 'c', projection: { contact: '$iban' } }, 'policy', { mask: ['iban'] });
  await refused({ database: 'shop', collection: 'c', filter: '{not json' }, 'invalid_query');
  await refused({ database: 'shop', collection: 'c', filter: {}, pipeline: [{ $match: {} }] }, 'invalid_query');
});

test('a read-only pipeline keeps its stages and ends with KUA\'s limit', () => {
  assert.deepEqual(readPipeline([{ $match: { city: 'C1' } }, { $group: { _id: '$city', n: { $sum: 1 } } }], 20, []), [{ $match: { city: 'C1' } }, { $group: { _id: '$city', n: { $sum: 1 } } }, { $limit: 21 }]);
});

test('as in MySQL, a filter and a sort may use a sensitive field, and its value stays masked', async () => {
  const { calls, session } = fakeSession([{ email: 'ana@x.io', city: 'Lima' }]);
  const answer = await readDocuments(session, { database: 'shop', collection: 'customers', filter: { email: 'ana@x.io' }, sort: { email: 1 } });
  assert.deepEqual(calls[0].pipeline.slice(0, 2), [{ $match: { email: 'ana@x.io' } }, { $sort: { email: 1 } }]);
  assert.deepEqual(answer.documents, [{ email: '[masked]', city: 'Lima' }]);
  const piped = await readDocuments(session, { database: 'shop', collection: 'customers', pipeline: [{ $match: { password: { $exists: true } } }, { $sort: { email: -1 } }, { $project: { email: 1, city: 1 } }] });
  assert.equal(piped.documents[0].email, '[masked]');
});
