'use strict';
// The person's document viewer against the Firestore emulator (KUA_FIRESTORE_IT, host:port) and
// against one started with --database-mode=datastore-mode (KUA_DATASTORE_IT, host:port).

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createFirestoreClient } = require('./client');
const { readOverview } = require('./reads');
const { viewDocuments } = require('./viewer');

const NATIVE = process.env.KUA_FIRESTORE_IT || '';
const DATASTORE = process.env.KUA_DATASTORE_IT || '';
const project = `kua-it-${crypto.randomBytes(3).toString('hex')}`;
const send = async (url, body) => {
  const response = await fetch(url, { method: 'POST', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  assert.equal(response.status, 200, await response.text());
};
const clientOf = host => createFirestoreClient({ engine: 'firestore', gcp: { emulator: `http://${host}`, project, database: '(default)' } });
async function all(client, body) {
  const seen = [];
  let cursor;
  let mode = body.mode;
  do {
    const page = await viewDocuments(client.documentSession, { limit: 4, ...body, mode, cursor });
    seen.push(...page.documents);
    ({ cursor, mode } = page); // the first page says the mode; the next ones send it back
  } while (cursor);
  assert.equal(new Set(seen.map(doc => doc.id)).size, seen.length, 'no document twice');
  return seen;
}
const fields = n => ({ n: { integerValue: String(n) }, 'odd name': { doubleValue: n % 3 }, status: { stringValue: n % 2 ? 'open' : 'paid' } });

test('Firestore emulator: every document once across pages, ordered and filtered, and subcollections', { skip: !NATIVE }, async () => {
  const root = `projects/${project}/databases/(default)/documents`;
  await send(`http://${NATIVE}/v1/${root}:commit`, { writes: [
    ...Array.from({ length: 11 }, (_, n) => ({ update: { name: `${root}/orders/o${n}`, fields: fields(n) } })),
    { update: { name: `${root}/orders/o1/lines/l1`, fields: { sku: { stringValue: 'X' } } } },
  ] });
  const client = clientOf(NATIVE);
  assert.equal((await all(client, { collection: 'orders' })).length, 11);
  assert.deepEqual((await all(client, { collection: 'orders', sort: { field: 'n', dir: 'desc' } })).map(doc => doc.fields.n), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  assert.equal((await all(client, { collection: 'orders', sort: { field: 'odd name', dir: 'asc' } })).length, 11, 'equal values across pages');
  assert.equal((await all(client, { collection: 'orders', filters: [{ field: 'status', op: 'eq', value: 'open' }] })).length, 5);
  assert.deepEqual((await viewDocuments(client.documentSession, { operation: 'collections', path: 'orders/o1' })).collections, ['lines']);
  assert.equal((await all(client, { collection: 'orders/o1/lines' }))[0].fields.sku, 'X');
});

test('Datastore mode emulator: connects, lists kinds and pages through entities', { skip: !DATASTORE }, async () => {
  const upsert = (namespaceId, name, n) => ({ upsert: { key: { partitionId: { projectId: project, namespaceId }, path: [{ kind: 'Order', name }] }, properties: fields(n) } });
  await send(`http://${DATASTORE}/v1/projects/${project}:commit`, { mode: 'NON_TRANSACTIONAL', mutations: [...Array.from({ length: 11 }, (_, n) => upsert('', `o${n}`, n)), upsert('eu', 'e1', 1)] });
  const client = clientOf(DATASTORE);
  assert.equal((await client.testConnection()).version, 'Firestore (Datastore mode)');
  const overview = await readOverview(client.session);
  assert.equal(overview.mode, 'datastore');
  assert.deepEqual(overview.collections.items.map(item => item.name), ['Order', 'Order (eu)']);
  assert.equal((await all(client, { collection: 'Order' })).length, 11, 'the mode is found out');
  const ordered = await all(client, { collection: 'Order', mode: 'datastore', sort: { field: 'n', dir: 'desc' } });
  assert.deepEqual(ordered.map(doc => doc.fields.n), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
  assert.equal((await all(client, { collection: 'Order', mode: 'datastore', filters: [{ field: 'n', op: 'gte', value: '7' }] })).length, 4);
  assert.deepEqual((await all(client, { collection: 'Order', mode: 'datastore', namespace: 'eu' })).map(doc => doc.id), ['Order:e1']);
});
