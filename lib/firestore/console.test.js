'use strict';
// The person's Firestore editor (#626) without Google: the chained reads it parses, the writes it
// refuses before any call, the query it sends, its cost, and the index link Firestore answers.

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseFirestore, runFirestoreConsole } = require('./console');
const { createFirestoreClient } = require('./client');

test('chained reads become readDocuments inputs', () => {
  assert.deepEqual(parseFirestore(`db.collection("orders").where("status", "==", 'open').where('total', '>=', 10.5).orderBy("created", "desc").limit(50).get();`), {
    statement: 'find', collection: 'orders', group: false, limit: 50,
    input: { operation: 'query', collection: 'orders', where: [{ field: 'status', op: '==', value: 'open' }, { field: 'total', op: '>=', value: 10.5 }], orderBy: [{ field: 'created', direction: 'desc' }] },
  });
  assert.deepEqual(parseFirestore('collectionGroup("notes").where("tags", "array-contains-any", ["red", "blue"]).select("title", "tags")').input,
    { operation: 'query', collection: 'notes', group: true, where: [{ field: 'tags', op: 'array-contains-any', value: ['red', 'blue'] }], select: ['title', 'tags'] });
  assert.deepEqual(parseFirestore('collection("users").doc("u1").collection("notes").where("at", "<", {"$timestamp": "2026-12-01T00:00:00Z"})').input.collection, 'users/u1/notes');
  assert.deepEqual(parseFirestore('collection("users").doc("u1")'), { statement: 'get', path: 'users/u1', input: { operation: 'get', path: 'users/u1' } });
  assert.deepEqual(parseFirestore('// open ones\ncollection("orders").where("status", "not-in", ["closed"]).count().get()'), {
    statement: 'count', collection: 'orders', group: false, input: { operation: 'count', collection: 'orders', where: [{ field: 'status', op: 'not-in', value: ['closed'] }] },
  });
  assert.deepEqual(parseFirestore('collection("x").where("a", "==", {b: [1, null, true], "c d": -2})').input.where[0].value, { b: [1, null, true], 'c d': -2 });
});

test('writes and anything unknown are refused with the reason, before Firestore', () => {
  for (const [source, reason] of [
    ['collection("orders").add({a: 1})', /only reads: add\(\)/],
    ['doc("orders/o1").set({a: 1})', /only reads: set\(\)/],
    ['doc("orders/o1").update({a: 1})', /only reads: update\(\)/],
    ['doc("orders/o1").delete()', /only reads: delete\(\)/],
    ['collection("orders").onSnapshot()', /only reads: onSnapshot\(\)/],
    ['collection("orders").startAfter("x")', /not a read the Firestore editor knows/],
    ['collection("orders").where("a", "=", 1)', /not a Firestore operator/],
    ['collection("orders").where("a", "==", open)', /quote text/],
    ['collection("orders").limit(0)', /whole number/],
    ['collection("orders").count().limit(2)', /after count\(\)/],
    ['collection("orders").get().limit(2)', /get\(\) ends the read/],
    ['doc("orders/o1").where("a", "==", 1)', /reads a collection/],
    ['collection("a").where("x", "==", 1).collection("b")', /comes before where/],
    ['collection("a"); doc("a/b").delete()', /One read per run/],
    ['collection("a").where("x", "==", 9007199254740993)', /exact/],
    ['collection("a").where("x", "==", {__proto__: 1})', /not a field name/],
    ['orders.find()', /Start with/],
    ['collection("orders"', /expected/],
    ['   ', /Write a read/],
  ]) assert.throws(() => parseFirestore(source), error => error.kind === 'invalid_query' && reason.test(error.message), source);
});

/** A fake documentSession: answers runQuery with docs, runAggregationQuery with a count. */
function fakeSession({ docs = [], count = 0, emulator = false, error = null } = {}) {
  const sent = [];
  const session = async fn => {
    let reads = 0;
    const call = async (name, input) => {
      sent.push({ name, input });
      if (error) throw error;
      if (name === 'runAggregationQuery') return [{ result: { aggregateFields: { n: { integerValue: String(count) } } } }];
      if (name === 'getDocument') return docs[0];
      return docs.slice(0, input.body.structuredQuery.limit).map(document => ({ document }));
    };
    call.bill = n => { reads += n; };
    const result = await fn(call, { engine: 'firestore', emulator });
    return { ...result, cost: { reads, usd: reads * 0.0000003 } };
  };
  return { session, sent };
}
const doc = (id, fields) => ({ name: `projects/p/databases/(default)/documents/orders/${id}`, updateTime: '2026-12-01T00:00:00Z', fields });

test('a query reads the editor limit, unmasked, with its reads and their price', async () => {
  const docs = [doc('o1', { status: { stringValue: 'open' }, password: { stringValue: 'x' }, items: { arrayValue: { values: [{ integerValue: '2' }] } } }), doc('o2', { status: { stringValue: 'open' }, total: { doubleValue: 3.5 } })];
  const { session, sent } = fakeSession({ docs });
  const answer = await runFirestoreConsole(session, { sql: 'collection("orders").where("status", "==", "open")', limit: 2 });
  assert.equal(sent[0].input.body.structuredQuery.limit, 2);
  assert.deepEqual(answer.columns.map(column => column.name), ['__id__', 'status', 'password', 'items', 'total']);
  assert.deepEqual(answer.rows, [['o1', 'open', 'x', '[2]', null], ['o2', 'open', null, null, 3.5]]);
  assert.deepEqual(answer.documents[0], { __path__: 'orders/o1', status: 'open', password: 'x', items: [2] });
  assert.deepEqual([answer.rowCount, answer.truncated, typeof answer.cursor], [2, 'rows', 'string']);
  assert.deepEqual(answer.cost, { reads: 2, usd: 6e-7, billing: 'on-demand' });
  // A chained limit below the editor's wins; above it, the editor's.
  await runFirestoreConsole(session, { sql: 'collection("orders").limit(1)', limit: 100 });
  assert.equal(sent.at(-1).input.body.structuredQuery.limit, 1);
  await runFirestoreConsole(session, { sql: 'collection("orders").limit(5000)', limit: 100 });
  assert.equal(sent.at(-1).input.body.structuredQuery.limit, 100);
});

test('count bills one read per 1,000 entries; the emulator costs nothing; a cursor only continues a query', async () => {
  const counted = await runFirestoreConsole(fakeSession({ count: 2500 }).session, { sql: 'collection("orders").count()' });
  assert.deepEqual([counted.rows, counted.cost.reads], [[[2500]], 3]);
  const local = await runFirestoreConsole(fakeSession({ docs: [doc('o1', {})], emulator: true }).session, { sql: 'collection("orders")' });
  assert.deepEqual(local.cost, { reads: 1, usd: 0, billing: 'emulator' });
  await assert.rejects(runFirestoreConsole(fakeSession().session, { sql: 'collection("orders").count()', cursor: 'abc' }), { kind: 'invalid_request' });
});

test('a missing composite index answers Firestore\'s link; other refusals show Google\'s reason to the person', async () => {
  const url = 'https://console.firebase.google.com/v1/r/project/p/firestore/indexes?create_composite=ClBwcm9qZWN0cy9wL2RhdGFiYXNlcy8oZGVmYXVsdCkvY29sbGVjdGlvbkdyb3Vwcy9vcmRlcnMvaW5kZXhlcy9fEAEaCgoGc3RhdHVzEAEaCwoHY3JlYXRlZBACGgwKCF9fbmFtZV9fEAI';
  const client = createFirestoreClient({ gcp: { emulator: 'localhost:8080', project: 'demo-kua' } }, {
    fetchImpl: async () => new Response(JSON.stringify({ error: { status: 'FAILED_PRECONDITION', message: `The query requires an index. You can create it here: ${url}` } }), { status: 400 }),
  });
  const answer = await runFirestoreConsole(client.documentSession, { sql: 'collection("orders").where("status", "==", "open").orderBy("created", "desc")' });
  assert.deepEqual([answer.needsIndex, answer.rowCount, answer.cost.reads], [url, 0, 0]);

  const refusing = createFirestoreClient({ gcp: { emulator: 'localhost:8080', project: 'demo-kua' } }, {
    fetchImpl: async () => new Response(JSON.stringify({ error: { status: 'INVALID_ARGUMENT', message: 'Cannot have inequality filters on multiple properties: [a, b]' } }), { status: 400 }),
  });
  await assert.rejects(runFirestoreConsole(refusing.documentSession, { sql: 'collection("o").where("a", ">", 1).where("b", ">", 1)' }), error => error.kind === 'invalid_query' && /multiple properties/.test(error.serverMessage));
});

test('limit(n).count() counts no further than n', async () => {
  const bodies = [];
  const session = fn => { const call = async (name, input) => { bodies.push(input.body); return [{ result: { aggregateFields: { n: { integerValue: '10' } } } }]; }; call.bill = () => {}; return fn(call, {}); };
  await runFirestoreConsole(session, { sql: 'collection("orders").limit(10).count()' }).catch(() => {});
  await runFirestoreConsole(session, { sql: 'collection("orders").count()' }).catch(() => {});
  assert.equal(bodies[0].structuredAggregationQuery.structuredQuery.limit, 10);
  assert.ok(!('limit' in bodies[1].structuredAggregationQuery.structuredQuery));
  assert.throws(() => parseFirestore('collection("orders").limit(3000000000).count()'), /limit\(\) takes/);
});
