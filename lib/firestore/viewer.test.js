'use strict';
// The person's viewer of Firestore documents and Datastore-mode entities without Google.

const test = require('node:test');
const assert = require('node:assert/strict');
const { createFirestoreClient } = require('./client');
const { readOverview } = require('./reads');
const { viewDocuments } = require('./viewer');

const profile = database => ({ engine: 'firestore', gcp: { profile: 'gcp-1', project: 'shop-prod', database } });
const resolveGcpAuth = async () => ({ accessToken: 'tok', projectId: 'shop-prod' });
const REFUSED = { status: 400, body: { error: { status: 'FAILED_PRECONDITION', message: 'The Cloud Firestore API is not available for Firestore in Datastore Mode database projects/shop-prod/databases/(default).' } } };

function clientOf(answer, database = '(default)') {
  const sent = [];
  const fetchImpl = async (url, options) => {
    const body = options.body ? JSON.parse(options.body) : null;
    sent.push({ url, body, headers: options.headers });
    const { status = 200, body: result } = answer(url, body);
    return { ok: status < 400, status, text: async () => JSON.stringify(result) };
  };
  return { client: createFirestoreClient(profile(database), { resolveGcpAuth, fetchImpl }), sent };
}
const entity = (kind, name, properties = {}) => ({ entity: { key: { path: [{ kind, name }] }, properties }, cursor: `at-${name}` });

test('Firestore: typed filters, order, whole unmasked values, one read per document', async () => {
  const long = 'x'.repeat(5000);
  const { client, sent } = clientOf(() => ({ body: [{ document: { name: 'projects/p/databases/(default)/documents/orders/o1', fields: { password: { stringValue: long }, total: { integerValue: '7' } } } }] }));
  const page = await viewDocuments(client.documentSession, { collection: 'orders', limit: 1, sort: { field: 'first name', dir: 'desc' }, filters: [{ field: 'status', op: 'startsWith', value: 'op' }, { field: 'total', op: 'in', value: '[7, 8]' }] });
  assert.equal(page.documents[0].fields.password, long);
  assert.deepEqual([page.mode, page.cost.reads, page.cost.billing, page.documents[0].path], ['native', 1, 'on-demand', 'orders/o1']);
  const query = sent[0].body.structuredQuery;
  assert.deepEqual(query.orderBy.map(item => [item.field.fieldPath, item.direction]), [['status', 'ASCENDING'], ['`first name`', 'DESCENDING']]);
  assert.deepEqual(query.where.compositeFilter.filters[2].fieldFilter.value.arrayValue.values, [{ integerValue: '7' }, { integerValue: '8' }]);
  // The next page continues from the typed value of a quoted field.
  await viewDocuments(client.documentSession, { collection: 'orders', limit: 1, sort: { field: 'total', dir: 'asc' }, cursor: (await viewDocuments(client.documentSession, { collection: 'orders', limit: 1, sort: { field: 'total', dir: 'asc' } })).cursor });
  assert.deepEqual(sent.at(-1).body.structuredQuery.startAt.values[0], { integerValue: '7' });
});

test('a query without its index answers the link, billed nothing; other refusals say why', async () => {
  const url = 'https://console.firebase.google.com/v1/r/project/shop/firestore/indexes?create_composite=Abc';
  const { client } = clientOf(() => ({ status: 400, body: { error: { status: 'FAILED_PRECONDITION', message: `The query requires an index. You can create it here: ${url}` } } }));
  const page = await viewDocuments(client.documentSession, { collection: 'orders' });
  assert.deepEqual([page.needsIndex, page.cost.reads, page.documents], [url, 0, []]);
  const other = clientOf(() => ({ status: 400, body: { error: { status: 'INVALID_ARGUMENT', message: 'two ranges' } } }));
  await assert.rejects(viewDocuments(other.client.documentSession, { collection: 'orders' }), error => error.kind === 'invalid_query' && /two ranges/.test(error.message));
});

test('Datastore mode: the overview lists kinds by namespace, never an entity, and the test connects', async () => {
  const { client, sent } = clientOf((url, body) => {
    if (url.includes('listCollectionIds')) return REFUSED;
    if (!url.startsWith('https://datastore.googleapis.com/')) return { status: 403, body: { error: { status: 'PERMISSION_DENIED', message: 'no' } } };
    const namespace = body.partitionId.namespaceId;
    const names = body.query.kind[0].name === '__namespace__' ? [undefined, 'eu'] : namespace ? ['Order'] : ['Order', '__Stat_Total__'];
    return { body: { batch: { entityResults: names.map(name => entity('__kind__', name)), moreResults: 'NO_MORE_RESULTS' } } };
  }, 'orders-db');
  const overview = await readOverview(client.session);
  assert.equal(overview.mode, 'datastore');
  assert.deepEqual(overview.collections.items.map(({ name, kind, namespace }) => [name, kind, namespace]), [['Order', 'Order', ''], ['Order (eu)', 'Order', 'eu']]);
  const names = sent.filter(call => call.url.startsWith('https://datastore'));
  assert.ok(names.every(call => call.body.query.projection[0].property.name === '__key__'), 'keys only');
  assert.deepEqual([names[0].body.databaseId, names[0].headers['x-goog-request-params']], ['orders-db', 'project_id=shop-prod&database_id=orders-db']);
  assert.equal((await client.testConnection()).version, 'Firestore (Datastore mode)');
  await assert.rejects(client.session(call => call('queryEntities', {})), { kind: 'policy' }, 'level 1 reads no entity');
  await assert.rejects(client.session(call => call('listDatastoreNames', { of: 'Order' })), { kind: 'policy' });
});

test('Datastore mode: entities of a kind with their types and pages, also when the mode was not known', async () => {
  const { client, sent } = clientOf(url => (url.startsWith('https://firestore') ? REFUSED : { body: { batch: {
    entityResults: [entity('Order', 'o1', { total: { integerValue: '5' }, at: { timestampValue: '2026-12-01T00:00:00Z' }, who: { keyValue: { path: [{ kind: 'Customer', id: '9' }] } }, home: { entityValue: { properties: { city: { stringValue: 'Lima' } } } } })],
    moreResults: 'MORE_RESULTS_AFTER_LIMIT', endCursor: 'end-1',
  } } }));
  const body = { collection: 'Order', namespace: 'eu', limit: 1, filters: [{ field: 'total', op: 'gt', value: '3' }], sort: { field: 'at', dir: 'desc' } };
  const page = await viewDocuments(client.documentSession, body);
  assert.deepEqual(page.documents, [{ id: 'Order:o1', path: null, fields: { total: 5, at: { $timestamp: '2026-12-01T00:00:00Z' }, who: { $key: 'Customer:9' }, home: { city: 'Lima' } } }]);
  assert.deepEqual([page.mode, page.cost.reads], ['datastore', 1]);
  assert.deepEqual([sent[1].body.partitionId.namespaceId, sent[1].body.query.order.map(item => item.property.name)], ['eu', ['total', 'at']]);
  await viewDocuments(client.documentSession, { ...body, mode: 'datastore', cursor: page.cursor });
  assert.equal(sent.at(-1).body.query.startCursor, 'end-1');
  await assert.rejects(viewDocuments(client.documentSession, { ...body, mode: 'datastore', namespace: '', cursor: page.cursor }), { kind: 'invalid_query' });
  await assert.rejects(viewDocuments(client.documentSession, { collection: '__Stat_Total__', mode: 'datastore' }), { kind: 'invalid_schema' });
});
