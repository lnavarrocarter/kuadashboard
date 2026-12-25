'use strict';
// Firestore level 2 (#550) without Google: paths, values both ways, masking, the query KUA builds
// and the reads it bills.

const test = require('node:test');
const assert = require('node:assert/strict');
const { fromValue, pathOf, querySpec, readDocuments, toValue } = require('./documents');

test('paths: documents have an even number of segments, collections an odd one', () => {
  assert.deepEqual(pathOf('users/u1/notes/n1', 'document'), ['users', 'u1', 'notes', 'n1']);
  assert.deepEqual(pathOf('users/u1/notes', 'collection'), ['users', 'u1', 'notes']);
  for (const [bad, kind] of [['users', 'document'], ['users/u1', 'collection'], ['users/../x', 'collection'], ['__x__', 'collection'], ['', 'collection']]) {
    assert.throws(() => pathOf(bad, kind), { kind: 'invalid_schema' }, bad);
  }
});

test('values: plain JSON to Firestore and back, masked by field name at any depth', () => {
  assert.deepEqual(toValue({ n: 3, x: 1.5, s: 'a', b: true, z: null, l: [1], t: { $timestamp: '2026-12-25T00:00:00Z' } }), { mapValue: { fields: {
    n: { integerValue: '3' }, x: { doubleValue: 1.5 }, s: { stringValue: 'a' }, b: { booleanValue: true }, z: { nullValue: null }, l: { arrayValue: { values: [{ integerValue: '1' }] } }, t: { timestampValue: '2026-12-25T00:00:00.000Z' },
  } } });
  assert.throws(() => toValue(Number.NaN), { kind: 'invalid_query' });
  const state = { masked: false, cut: false };
  const shown = fromValue({ mapValue: { fields: {
    profile: { mapValue: { fields: { token: { stringValue: 'abc' }, city: { stringValue: 'Lima' } } } },
    big: { integerValue: '9007199254740993' },
    ref: { referenceValue: 'projects/p/databases/(default)/documents/users/u1' },
    blob: { bytesValue: 'AAAA' },
    nick: { stringValue: 'el profe' },
  } } }, ['nick'], state);
  assert.deepEqual(shown, { profile: { token: '[masked]', city: 'Lima' }, big: '9007199254740993', ref: { $ref: 'users/u1' }, blob: { $bytes: '4 base64 chars' }, nick: '[masked]' });
  assert.equal(state.masked, true);
});

test('the query KUA builds: filters, order (a range field first), select and group', () => {
  const spec = querySpec({ collection: 'users/u1/orders', where: [{ field: 'total', op: '>', value: 5 }, { field: 'status', op: '==', value: null }], orderBy: [{ field: 'created', direction: 'desc' }], select: ['total'] });
  assert.equal(spec.parent, 'users/u1');
  assert.deepEqual(spec.structuredQuery.from, [{ collectionId: 'orders' }]);
  assert.deepEqual(spec.structuredQuery.where.compositeFilter.filters[1], { unaryFilter: { op: 'IS_NULL', field: { fieldPath: 'status' } } });
  assert.deepEqual(spec.structuredQuery.orderBy.map(item => [item.field.fieldPath, item.direction]), [['total', 'ASCENDING'], ['created', 'DESCENDING']]);
  assert.deepEqual(querySpec({ collection: 'lines', group: true }).structuredQuery.from, [{ collectionId: 'lines', allDescendants: true }]);
  for (const bad of [{ collection: 'u', where: { field: 'a', op: 'in', value: 'x' } }, { collection: 'u', where: { field: 'a b', op: '==', value: 1 } }, { collection: 'u', orderBy: [{ field: 'a', direction: 'up' }] }, { collection: 'u', where: new Array(11).fill({ field: 'a', op: '==', value: 1 }) }]) {
    assert.throws(() => querySpec(bad), { kind: 'invalid_query' }, JSON.stringify(bad));
  }
});

test('a query bills one read per document returned and one when none is; count one per 1,000 entries', async () => {
  const fakeSession = answers => async fn => {
    const cost = { reads: 0 };
    const call = async name => answers[name];
    call.bill = reads => { cost.reads += reads; };
    const result = await fn(call);
    return { ...result, cost };
  };
  const doc = n => ({ document: { name: `projects/p/databases/(default)/documents/orders/o${n}`, fields: { n: { integerValue: String(n) } } } });
  assert.equal((await readDocuments(fakeSession({ runQuery: [doc(1), doc(2), doc(3)] }), { collection: 'orders', limit: 3 })).cost.reads, 3);
  const empty = await readDocuments(fakeSession({ runQuery: [{ readTime: 'x' }] }), { collection: 'orders' });
  assert.deepEqual([empty.documents, empty.cost.reads, empty.cursor], [[], 1, null]);
  const counted = await readDocuments(fakeSession({ runAggregationQuery: [{ result: { aggregateFields: { n: { integerValue: '2500' } } } }] }), { operation: 'count', collection: 'orders' });
  assert.deepEqual([counted.count, counted.cost.reads], [2500, 3]);
  await assert.rejects(readDocuments(fakeSession({}), { operation: 'delete', path: 'a/b' }), { kind: 'invalid_query' });
});
