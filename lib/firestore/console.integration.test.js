'use strict';
// The person's Firestore editor (#626) on the emulator: filters, order, limit, a collection group,
// count(), the next page, and writes that never reach Firestore. Skipped unless KUA_FIRESTORE_IT
// names the emulator as host:port.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createFirestoreClient } = require('./client');
const { runFirestoreConsole } = require('./console');

const EMULATOR = process.env.KUA_FIRESTORE_IT || '';

async function seed(project, path, fields) {
  const response = await fetch(`http://${EMULATOR}/v1/projects/${project}/databases/(default)/documents/${path}`, {
    method: 'PATCH', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, body: JSON.stringify({ fields }),
  });
  assert.equal(response.status, 200, await response.text());
}

test('Firestore editor on the emulator: chained reads, their cost, pages, and no writes', { skip: !EMULATOR }, async () => {
  const project = `kua-it-${crypto.randomBytes(3).toString('hex')}`;
  for (let n = 0; n < 7; n++) {
    await seed(project, `orders/o${n}`, {
      total: { integerValue: String(n * 10) }, status: { stringValue: n % 2 ? 'open' : 'paid' },
      password: { stringValue: 'hunter2' }, tags: { arrayValue: { values: [{ stringValue: n % 3 ? 'a' : 'b' }] } },
    });
  }
  await seed(project, 'orders/o1/lines/l1', { sku: { stringValue: 'X' } });
  await seed(project, 'archive/o1/lines/l2', { sku: { stringValue: 'Y' } });
  const client = createFirestoreClient({ engine: 'firestore', gcp: { emulator: `http://${EMULATOR}`, project, database: '(default)' } });
  const run = body => runFirestoreConsole(client.documentSession, body);

  const open = await run({ sql: 'collection("orders").where("status", "==", "open").orderBy("total", "desc")', limit: 2 });
  assert.deepEqual(open.rows.map(row => row[0]), ['o5', 'o3']);
  assert.equal(open.documents[0].password, 'hunter2', 'the person sees values as they are');
  assert.deepEqual([open.cost.reads, open.cost.usd, open.cost.billing, open.truncated], [2, 0, 'emulator', 'rows']);
  const next = await run({ sql: 'collection("orders").where("status", "==", "open").orderBy("total", "desc")', limit: 2, cursor: open.cursor });
  assert.deepEqual([next.rows.map(row => row[0]), next.cursor], [['o1'], null]);

  const tagged = await run({ sql: 'collection("orders").where("tags", "array-contains", "b").where("total", ">=", 10).select("total")' });
  assert.deepEqual(tagged.documents.map(doc => doc.total), [30, 60]);
  assert.deepEqual((await run({ sql: 'collection("orders").where("status", "in", ["open"]).limit(1)' })).rowCount, 1);
  assert.deepEqual((await run({ sql: 'collectionGroup("lines")' })).documents.map(doc => doc.__path__).sort(), ['archive/o1/lines/l2', 'orders/o1/lines/l1']);
  assert.deepEqual((await run({ sql: 'collection("orders").doc("o1").collection("lines")' })).rows, [['l1', 'X']]);
  assert.deepEqual((await run({ sql: 'doc("orders/o3")' })).rows[0].slice(0, 2), ['o3', 30]);
  const counted = await run({ sql: 'collection("orders").where("status", "not-in", ["paid"]).count()' });
  assert.deepEqual([counted.rows, counted.cost.reads], [[[3]], 1]);
  assert.deepEqual((await run({ sql: 'collection("orders").limit(2).count()' })).rows, [[2]]);
  assert.equal((await run({ sql: 'collection("orders").where("total", ">", 1000)' })).cost.reads, 1, 'nothing returned still costs one read');

  await assert.rejects(run({ sql: 'doc("orders/o1").delete()' }), { kind: 'invalid_query' });
  await assert.rejects(run({ sql: 'collection("orders").add({total: 1})' }), { kind: 'invalid_query' });
  assert.equal((await run({ sql: 'collection("orders").count()' })).rows[0][0], 7, 'nothing was written');
});
