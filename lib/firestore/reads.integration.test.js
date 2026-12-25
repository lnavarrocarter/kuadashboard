'use strict';
// Firestore level 1 (#550) against the emulator: root collections from listCollectionIds (one billed
// read per page, counted), never a document; the Admin API reads say the emulator does not offer
// them; the advisor says what it could not check. Skipped unless KUA_FIRESTORE_IT names the
// emulator as host:port.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { resolveMysqlProfile } = require('../../routes/mysql');
const { createFirestoreClient } = require('./client');
const { readCollection, readHealth, readOverview } = require('./reads');
const { evaluateFirestoreAdvisor, readFirestoreAdvisorFacts } = require('./advisor');

const EMULATOR = process.env.KUA_FIRESTORE_IT || '';

async function seed(project, path, fields) {
  const response = await fetch(`http://${EMULATOR}/v1/projects/${project}/databases/(default)/documents/${path}`, {
    method: 'PATCH', headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, body: JSON.stringify({ fields }),
  });
  assert.equal(response.status, 200, await response.text());
}

test('Firestore level 1 on the emulator: root collections and their cost, never a document', { skip: !EMULATOR }, async () => {
  const project = `kua-it-${crypto.randomBytes(3).toString('hex')}`;
  const secret = `secret-${crypto.randomBytes(4).toString('hex')}@example.com`;
  await seed(project, 'customers/c1', { email: { stringValue: secret }, plan: { stringValue: 'pro' } });
  await seed(project, 'orders/o1', { total: { integerValue: '12' } });
  await seed(project, 'customers/c1/notes/n1', { text: { stringValue: secret } });

  const keys = { DB_ENGINE: 'firestore', DB_FIRESTORE_EMULATOR: EMULATOR, DB_GCP_PROJECT: project, MYSQL_AI_LEVEL: '3' };
  const profile = await resolveMysqlProfile('f', { getRawKeys: async () => keys });
  assert.equal(profile.engine, 'firestore');
  assert.equal(profile.policy.level, 2, 'Firestore offers levels 1 and 2 for now');
  const client = createFirestoreClient(profile);

  const tested = await client.testConnection();
  assert.equal(tested.engine, 'firestore');
  assert.equal(tested.cost.reads, 1);

  const overview = await readOverview(client.session);
  assert.deepEqual(overview.collections.items.map(item => item.name).sort(), ['customers', 'orders'], 'root collections only');
  assert.equal(overview.server.emulator, true);
  assert.equal(overview.cost.reads, 1, 'one page of collection ids, one billed read');
  assert.ok(overview.cost.usd > 0 && overview.cost.usd < 0.000001);
  assert.deepEqual([overview.database.available, overview.database.reason], [false, 'not_supported'], 'the emulator has no Admin API');
  assert.equal(overview.indexes.reason, 'not_supported');
  assert.ok(!JSON.stringify(overview).includes(secret), 'no document value');

  const collection = await readCollection(client.session, 'customers');
  assert.equal(collection.collection.name, 'customers');
  assert.equal(collection.cost.reads, 0, 'indexes of a collection are free');
  await assert.rejects(readCollection(client.session, 'a/b'), { kind: 'invalid_schema' });
  assert.equal((await readHealth(client.session)).database.reason, 'not_supported');

  const report = evaluateFirestoreAdvisor({ facts: await readFirestoreAdvisorFacts(client.session) });
  assert.deepEqual(report.sources.map(item => item.id).sort(), ['database', 'indexes', 'ttl', 'usage']);
  assert.ok(!JSON.stringify(report).includes(secret));

  // A level-1 session sends only its own calls.
  await assert.rejects(client.session(call => call('runQuery', {})), { kind: 'policy' });
});
