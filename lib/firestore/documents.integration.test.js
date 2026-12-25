'use strict';
// Firestore level 2 (#550) against the emulator: documents by path and by query, a sealed cursor,
// counts, subcollections, masked sensitive fields and the billed reads of each answer. Skipped
// unless KUA_FIRESTORE_IT names the emulator as host:port.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createFirestoreClient } = require('./client');
const { readDocuments } = require('./documents');

const EMULATOR = process.env.KUA_FIRESTORE_IT || '';

async function seed(project, path, fields) {
  const response = await fetch(`http://${EMULATOR}/v1/projects/${project}/databases/(default)/documents/${path}`, {
    method: 'PATCH', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, body: JSON.stringify({ fields }),
  });
  assert.equal(response.status, 200, await response.text());
}

test('Firestore level 2 on the emulator: documents with their cost, masked, a cursor and counts', { skip: !EMULATOR }, async () => {
  const project = `kua-it-${crypto.randomBytes(3).toString('hex')}`;
  for (let n = 0; n < 7; n++) {
    await seed(project, `orders/o${n}`, {
      total: { integerValue: String(n * 10) }, status: { stringValue: n % 2 ? 'open' : 'paid' },
      email: { stringValue: `user${n}@example.com` }, customer: { mapValue: { fields: { name: { stringValue: `C${n}` }, password: { stringValue: 'hunter2' } } } },
      tags: { arrayValue: { values: [{ stringValue: 'a' }] } }, created: { timestampValue: `2026-12-0${n + 1}T00:00:00Z` },
    });
  }
  await seed(project, 'orders/o1/lines/l1', { sku: { stringValue: 'X' } });
  await seed(project, 'archive/o1/lines/l2', { sku: { stringValue: 'Y' } });
  const client = createFirestoreClient({ engine: 'firestore', gcp: { emulator: `http://${EMULATOR}`, project, database: '(default)' } });
  const read = input => readDocuments(client.documentSession, input, { mask: ['notes'] });

  const one = await read({ path: 'orders/o3' });
  assert.equal(one.operation, 'get');
  assert.deepEqual(one.documents[0].fields.customer, { name: 'C3', password: '[masked]' });
  assert.equal(one.documents[0].fields.email, '[masked]', 'email looks sensitive, as in MySQL');
  assert.deepEqual(one.documents[0].fields.created, { $timestamp: '2026-12-04T00:00:00Z' });
  assert.equal(one.masked, true);
  assert.equal(one.cost.reads, 1);
  assert.equal((await read({ path: 'orders/none' })).documents.length, 0);

  const open = await read({ collection: 'orders', where: [{ field: 'status', op: '==', value: 'open' }], orderBy: [{ field: 'total', direction: 'desc' }], limit: 2 });
  assert.deepEqual(open.documents.map(doc => doc.id), ['o5', 'o3']);
  assert.equal(open.cost.reads, 2, 'one read per document returned');
  assert.ok(open.cursor);
  const next = await read({ collection: 'orders', where: [{ field: 'status', op: '==', value: 'open' }], orderBy: [{ field: 'total', direction: 'desc' }], limit: 2, cursor: open.cursor });
  assert.deepEqual(next.documents.map(doc => doc.id), ['o1']);
  assert.equal(next.cursor, null);
  await assert.rejects(read({ collection: 'orders', limit: 2, cursor: open.cursor }), { kind: 'invalid_query' }, 'a cursor is sealed to its query');

  // A range filter orders by its field first, so its cursor continues from the right value.
  const big = await read({ collection: 'orders', where: { field: 'total', op: '>=', value: 20 }, limit: 3, select: ['total'] });
  assert.deepEqual(big.documents.map(doc => doc.fields), [{ total: 20 }, { total: 30 }, { total: 40 }]);
  assert.deepEqual((await read({ collection: 'orders', where: { field: 'total', op: '>=', value: 20 }, limit: 3, select: ['total'], cursor: big.cursor })).documents.map(doc => doc.fields.total), [50, 60]);
  assert.equal((await read({ collection: 'orders', where: { field: 'total', op: '>', value: 1000 } })).cost.reads, 1, 'a query that returns nothing costs one read');

  const counted = await read({ operation: 'count', collection: 'orders', where: { field: 'status', op: 'in', value: ['open', 'paid'] } });
  assert.deepEqual([counted.count, counted.cost.reads], [7, 1]);
  assert.deepEqual((await read({ operation: 'collections', path: 'orders/o1' })).collections, ['lines']);
  const lines = await read({ collection: 'lines', group: true });
  assert.deepEqual(lines.documents.map(doc => doc.path).sort(), ['archive/o1/lines/l2', 'orders/o1/lines/l1']);
  assert.deepEqual((await read({ collection: 'orders/o1/lines' })).documents.map(doc => doc.id), ['l1']);

  for (const bad of [{ path: 'orders' }, { collection: 'orders/o1' }, { collection: 'orders', where: { field: 'a', op: 'like', value: 1 } }, { collection: 'a/b/c', group: true }, { collection: 'orders', orderBy: '__name__' }]) {
    await assert.rejects(read(bad), error => ['invalid_query', 'invalid_schema'].includes(error.kind), JSON.stringify(bad));
  }
  // A level-1 session cannot read documents.
  await assert.rejects(readDocuments(client.session, { path: 'orders/o1' }), { kind: 'policy' });
});
