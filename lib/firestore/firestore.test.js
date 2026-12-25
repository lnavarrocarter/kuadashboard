'use strict';
// Firestore level 1 (#550) without Google: the calls KUA sends with the profile's token, what it
// keeps of the Admin API's answers, the emulator check, errors and the advisor's findings.

const test = require('node:test');
const assert = require('node:assert/strict');
const { checkEmulator, createFirestoreClient, firestoreError } = require('./client');
const { readOverview } = require('./reads');
const { evaluateFirestoreAdvisor } = require('./advisor');

const DB = 'https://firestore.googleapis.com/v1/projects/shop-prod/databases/(default)';
const ANSWERS = {
  [`GET ${DB}`]: { name: 'projects/shop-prod/databases/(default)', locationId: 'nam5', type: 'FIRESTORE_NATIVE', pointInTimeRecoveryEnablement: 'POINT_IN_TIME_RECOVERY_DISABLED', deleteProtectionState: 'DELETE_PROTECTION_DISABLED', concurrencyMode: 'PESSIMISTIC' },
  [`POST ${DB}/documents:listCollectionIds`]: { collectionIds: ['orders', 'users'] },
  [`GET ${DB}/collectionGroups/-/indexes?pageSize=300`]: { indexes: [
    { name: `${DB.slice(36)}/collectionGroups/orders/indexes/i1`, queryScope: 'COLLECTION', state: 'READY', fields: [{ fieldPath: 'status', order: 'ASCENDING' }] },
    { name: `${DB.slice(36)}/collectionGroups/orders/indexes/i2`, queryScope: 'COLLECTION', state: 'READY', fields: [{ fieldPath: 'status', order: 'ASCENDING' }, { fieldPath: 'created', order: 'DESCENDING' }] },
    { name: `${DB.slice(36)}/collectionGroups/users/indexes/i3`, queryScope: 'COLLECTION_GROUP', state: 'NEEDS_REPAIR', fields: [{ fieldPath: 'tags', arrayConfig: 'CONTAINS' }] },
  ] },
  [`GET ${DB}/collectionGroups/-/fields?filter=ttlConfig%3A*&pageSize=300`]: { fields: [{ name: `${DB.slice(36)}/collectionGroups/users/fields/expiresAt`, ttlConfig: { state: 'ACTIVE' } }] },
};

function fakeFetch(seen) {
  return async (url, options) => {
    seen.push({ key: `${options.method} ${url}`, authorization: options.headers.authorization, body: options.body });
    const body = ANSWERS[`${options.method} ${url}`];
    return { ok: Boolean(body), status: body ? 200 : 404, text: async () => JSON.stringify(body || { error: { status: 'NOT_FOUND', message: 'not here' } }) };
  };
}
const profile = { engine: 'firestore', gcp: { profile: 'gcp-1', project: null, database: '(default)' } };
const resolveGcpAuth = async id => { assert.equal(id, 'gcp-1'); return { accessToken: 'tok-123', projectId: 'shop-prod' }; };

test('level 1 reads the database, root collections, indexes and TTL with the profile token, and counts the billed read', async () => {
  const seen = [];
  const client = createFirestoreClient(profile, { resolveGcpAuth, fetchImpl: fakeFetch(seen) });
  const overview = await readOverview(client.session);
  assert.ok(seen.every(call => call.authorization === 'Bearer tok-123'));
  assert.deepEqual(overview.database, { available: true, id: '(default)', type: 'native', location: 'nam5', edition: 'standard', concurrency: 'PESSIMISTIC', pitr: false, versionRetention: null, deleteProtection: false, createdAt: null });
  assert.deepEqual(overview.collections.items, [{ name: 'orders', indexes: 2, ttl: [] }, { name: 'users', indexes: 1, ttl: ['expiresAt'] }]);
  assert.deepEqual(overview.indexes.items[2], { id: 'i3', group: 'users', scope: 'collection-group', fields: [{ field: 'tags', kind: 'array-contains' }], state: 'needs_repair', density: null });
  assert.deepEqual(overview.cost, { reads: 1, usd: 3e-7 });
  assert.equal(JSON.parse(seen.find(call => call.key.endsWith(':listCollectionIds')).body).pageSize, 300);
});

test('the advisor flags PITR, delete protection, broken and redundant indexes, with gcloud suggestions', async () => {
  const client = createFirestoreClient(profile, { resolveGcpAuth, fetchImpl: fakeFetch([]) });
  const report = evaluateFirestoreAdvisor({ facts: { overview: await readOverview(client.session) }, production: true });
  assert.deepEqual(report.findings.map(item => item.id), ['firestore_index_needs_repair', 'firestore_no_delete_protection', 'firestore_no_pitr', 'firestore_redundant_index']);
  assert.equal(report.findings.find(item => item.id === 'firestore_no_pitr').suggestions[0], "gcloud firestore databases update --database='(default)' --project='shop-prod' --enable-pitr");
  assert.deepEqual(report.findings.find(item => item.id === 'firestore_redundant_index').items, [{ collection: 'orders', index: 'i1', coveredBy: 'i2' }]);
  assert.ok(report.passed.includes('firestore_ttl_needs_repair'));
  assert.deepEqual(report.sources, [{ id: 'usage', reason: 'not_read_monitoring' }]);
});

test('the emulator is only this computer; errors become KUA kinds; calls outside level 1 are refused', async () => {
  assert.equal(checkEmulator('localhost:8080'), 'http://localhost:8080');
  assert.equal(checkEmulator('http://127.0.0.1:9000'), 'http://127.0.0.1:9000');
  for (const bad of ['firestore.example.com:8080', 'localhost', 'http://localhost:8080/v1', 'http://user:pw@localhost:1']) assert.throws(() => checkEmulator(bad), { kind: 'invalid_profile' }, bad);
  assert.equal(firestoreError({ status: 403, message: 'no' }).kind, 'forbidden');
  assert.equal(firestoreError({ status: 401, message: 'no' }).kind, 'invalid_credentials');
  assert.equal(firestoreError({ googleStatus: 'FAILED_PRECONDITION', message: 'The Cloud Firestore API is not available for Firestore in Datastore Mode database' }).kind, 'unsupported');
  const client = createFirestoreClient(profile, { resolveGcpAuth, fetchImpl: fakeFetch([]) });
  await assert.rejects(client.session(call => call('runQuery')), { kind: 'policy' });
  await assert.rejects(createFirestoreClient({ engine: 'firestore', gcp: {} }).session(() => null), { kind: 'invalid_profile' });
  await assert.rejects(createFirestoreClient({ engine: 'firestore', gcp: { profile: 'gcp-1' } }, { resolveGcpAuth: async () => ({ accessToken: 't', projectId: null }) }).session(() => null), /no project/);
});
