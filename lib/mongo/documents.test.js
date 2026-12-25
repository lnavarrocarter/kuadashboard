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
  // A filter or a renamed field would reveal what the mask hides.
  await refused({ database: 'shop', collection: 'c', filter: { password: { $regex: '^a' } } }, 'policy');
  await refused({ database: 'shop', collection: 'c', filter: { 'auth.secretKey': 'x' } }, 'policy');
  await refused({ database: 'shop', collection: 'c', pipeline: [{ $project: { x: '$password' } }] }, 'policy');
  await refused({ database: 'shop', collection: 'c', pipeline: [{ $project: { x: '$$ROOT.apiToken' } }] }, 'policy');
  await refused({ database: 'shop', collection: 'c', filter: { iban: 'x' } }, 'policy', { mask: ['iban'] });
  await refused({ database: 'shop', collection: 'c', filter: '{not json' }, 'invalid_query');
  await refused({ database: 'shop', collection: 'c', filter: {}, pipeline: [{ $match: {} }] }, 'invalid_query');
});

test('a read-only pipeline keeps its stages and ends with KUA\'s limit', () => {
  assert.deepEqual(readPipeline([{ $match: { city: 'C1' } }, { $group: { _id: '$city', n: { $sum: 1 } } }], 20, []), [{ $match: { city: 'C1' } }, { $group: { _id: '$city', n: { $sum: 1 } } }, { $limit: 21 }]);
});
