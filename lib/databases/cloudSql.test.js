'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { cloudSqlToken, engineOfVersion, listGcpDatabases } = require('./cloudSql');
const { iamCredentialsError, iamToken } = require('./iamToken');
const { createPostgresClient } = require('../postgres/client');

const INSTANCES = {
  items: [
    { name: 'shop', databaseVersion: 'POSTGRES_16', state: 'RUNNABLE', region: 'europe-west1', connectionName: 'acme:europe-west1:shop', ipAddresses: [{ type: 'PRIMARY', ipAddress: '34.1.2.3' }, { type: 'PRIVATE', ipAddress: '10.0.0.5' }], serverCaCert: { cert: '-----BEGIN CERTIFICATE-----\nSHOP\n-----END CERTIFICATE-----' }, settings: { databaseFlags: [{ name: 'cloudsql.iam_authentication', value: 'on' }] } },
    { name: 'legacy', databaseVersion: 'MYSQL_8_0', state: 'RUNNABLE', region: 'us-central1', ipAddresses: [{ type: 'PRIVATE', ipAddress: '10.0.0.9' }], instanceType: 'READ_REPLICA_INSTANCE', settings: {} },
  ],
  nextPageToken: 'p2',
}

test('import lists Cloud SQL instances with their address, IAM flag and own CA, page by page', async () => {
  assert.deepEqual(['MYSQL_8_4', 'POSTGRES_17', 'SQLSERVER_2022_STANDARD', 'ORACLE_19'].map(engineOfVersion), ['mysql', 'postgres', 'mssql', null]);
  const urls = [];
  const gcpFetch = async url => { urls.push(url); return url.includes('pageToken') ? { items: [{ name: 'reports', databaseVersion: 'SQLSERVER_2022_STANDARD', ipAddresses: [] }] } : INSTANCES; };
  const result = await listGcpDatabases({ profile: 'gcp-1' }, { resolveGcpAuth: async () => ({ projectId: 'acme' }), gcpFetch });
  assert.equal(result.project, 'acme');
  assert.deepEqual(urls, ['https://sqladmin.googleapis.com/v1/projects/acme/instances', 'https://sqladmin.googleapis.com/v1/projects/acme/instances?pageToken=p2']);
  assert.equal(result.items[0].resourceKey, 'projects/acme/instances/shop');
  assert.deepEqual(result.items.map(item => [item.kind, item.id, item.engine, item.host, item.port, item.public, item.iamAuth]), [
    ['instance', 'shop', 'postgres', '34.1.2.3', 5432, true, true],
    ['replica', 'legacy', 'mysql', '10.0.0.9', 3306, false, false],
    ['instance', 'reports', 'mssql', null, 1433, false, false],
  ]);
  assert.match(result.items[0].ca, /SHOP/);
  await assert.rejects(listGcpDatabases({ profile: 'gcp-1' }, { resolveGcpAuth: async () => ({ projectId: null }), gcpFetch }), { kind: 'invalid_profile' });
  await assert.rejects(listGcpDatabases({ profile: 'gcp-1' }, { resolveGcpAuth: async () => ({ projectId: 'acme' }), gcpFetch: async () => { throw Object.assign(new Error('{"error":{"message":"denied"}}'), { statusCode: 403 }); } }), error => error.kind === 'forbidden' && /cloudsql\.instances\.list\): denied/.test(error.message));
});

test('the Cloud SQL password is the GCP profile\'s access token, from gcloud or from a service account', async () => {
  assert.equal(await cloudSqlToken({ iam: { profile: 'local:dev' } }, { resolveGcpAuth: async () => ({ accessToken: 'ya29.gcloud' }) }), 'ya29.gcloud');
  assert.equal(await cloudSqlToken({ iam: { profile: 'sa' } }, { resolveGcpAuth: async () => ({ auth: { getClient: async () => ({ getAccessToken: async () => ({ token: 'ya29.sa' }) }) } }) }), 'ya29.sa');
  await assert.rejects(cloudSqlToken({ iam: { profile: 'sa' } }, { resolveGcpAuth: async () => { throw new Error('gone'); } }), { kind: 'invalid_profile' });
  // The dispatcher sends GCP to Cloud SQL and the rest to RDS.
  assert.equal(await iamToken({ iam: { provider: 'gcp', profile: 'x' } }, { resolveGcpAuth: async () => ({ accessToken: 'ya29.x' }) }), 'ya29.x');
  assert.match(iamCredentialsError({ kind: 'invalid_credentials' }, { user: 'kua@acme.iam', engine: 'postgres', provider: 'gcp' }).message, /roles\/cloudsql.instanceUser/);
  const seen = [];
  const client = createPostgresClient({ host: '34.1.2.3', user: 'kua@acme.iam', tls: 'verify-ca', ca: 'CA', iam: { provider: 'gcp', profile: 'sa' } }, {
    connect: async options => { seen.push(options); return { query: async ({ text }) => ({ rows: /server_version/.test(text) ? [{ version: '16.4' }] : [], fields: [] }), end: async () => {} }; },
    iamToken: async ({ iam }) => (iam.provider === 'gcp' ? 'ya29.token' : 'wrong'),
  });
  await client.testConnection();
  assert.equal(seen[0].password, 'ya29.token');
});
