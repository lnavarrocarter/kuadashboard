'use strict';
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { forgetRdsTokens, iamCredentialsError, rdsAuthToken, regionOfHost } = require('./rdsIam');
const { kuaEngineOf, listAwsDatabases } = require('./cloudImport');
const { createMysqlClient } = require('../mysql/client');
const { createPostgresClient } = require('../postgres/client');

beforeEach(() => forgetRdsTokens());

test('the region comes from the RDS host name, then the connection, then the profile', async () => {
  assert.equal(regionOfHost('shop.cluster-abc123.eu-west-1.rds.amazonaws.com'), 'eu-west-1');
  assert.equal(regionOfHost('db.internal.lan'), null);
  const signed = [];
  const sign = async input => { signed.push(input); return `token-${signed.length}`; };
  const resolveAwsConfig = async () => ({ region: 'us-east-1', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } });
  const at = { now: 0 };
  const options = { sign, resolveAwsConfig, now: () => at.now };
  const host = 'shop.abc.eu-west-1.rds.amazonaws.com';
  assert.equal(await rdsAuthToken({ iam: { profile: 'p' }, host, port: 3306, user: 'kua_ro' }, options), 'token-1');
  assert.deepEqual([signed[0].region, signed[0].hostname, signed[0].port, signed[0].username], ['eu-west-1', host, 3306, 'kua_ro']);
  // Kept for 10 minutes, signed again after.
  at.now = 9 * 60 * 1000;
  assert.equal(await rdsAuthToken({ iam: { profile: 'p' }, host, port: 3306, user: 'kua_ro' }, options), 'token-1');
  at.now = 11 * 60 * 1000;
  assert.equal(await rdsAuthToken({ iam: { profile: 'p' }, host, port: 3306, user: 'kua_ro' }, options), 'token-2');
  // Another user is another token; a host with no region in its name takes the connection's, then the profile's.
  await rdsAuthToken({ iam: { profile: 'p', region: 'sa-east-1' }, host: 'db.lan', port: 5432, user: 'app' }, options);
  assert.equal(signed.at(-1).region, 'sa-east-1');
  await rdsAuthToken({ iam: { profile: 'p' }, host: 'db2.lan', port: 5432, user: 'app' }, options);
  assert.equal(signed.at(-1).region, 'us-east-1');
  await assert.rejects(rdsAuthToken({ iam: {}, host, port: 1, user: 'x' }, options), { kind: 'invalid_profile' });
  await assert.rejects(rdsAuthToken({ iam: { profile: 'p' }, host, port: 1, user: 'x' }, { ...options, sign: async () => { throw new Error('no credentials'); } }), { kind: 'invalid_credentials' });
});

test('the real signer builds a presigned token locally, without a network call', async () => {
  const token = await rdsAuthToken({ iam: { profile: 'p' }, host: 'shop.abc.eu-west-1.rds.amazonaws.com', port: 3306, user: 'kua_ro' }, { resolveAwsConfig: async () => ({ credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' } }) });
  assert.match(token, /^shop\.abc\.eu-west-1\.rds\.amazonaws\.com:3306\/\?Action=connect&DBUser=kua_ro&X-Amz-Algorithm=AWS4-HMAC-SHA256/);
  assert.match(token, /X-Amz-Expires=900/);
});

test('a refused token says what to check, for each engine', () => {
  assert.match(iamCredentialsError({ kind: 'invalid_credentials' }, { user: 'kua_ro', engine: 'mysql' }).message, /rds-db:connect.*AWSAuthenticationPlugin/);
  assert.match(iamCredentialsError({ kind: 'invalid_credentials' }, { user: 'kua_ro', engine: 'postgres' }).message, /GRANT rds_iam TO kua_ro/);
  const other = { kind: 'timeout' };
  assert.equal(iamCredentialsError(other, { user: 'x', engine: 'mysql' }), other);
});

test('MySQL and PostgreSQL clients sign in with a token per user; MySQL allows clear-text only for it', async () => {
  const seen = [];
  const iamToken = async ({ user, host, port }) => `tok:${user}@${host}:${port}`;
  const fakeMysql = async options => {
    seen.push(options);
    return { query: async ({ sql }) => [[/VERSION/.test(sql) ? { version: '8.0.40' } : /sql_mode/.test(sql) ? { mode: '' } : {}], []], end: async () => {} };
  };
  const profile = { host: 'shop.abc.eu-west-1.rds.amazonaws.com', user: 'kua_ro', password: 'stored', tls: 'verify', iam: { profile: 'p' }, writer: { user: 'kua_rw', password: '' } };
  const mysql = createMysqlClient(profile, { connect: fakeMysql, iamToken });
  await mysql.testConnection();
  await mysql.writeSession(async () => {});
  assert.deepEqual(seen.map(options => [options.user, options.password, options.enableCleartextPlugin, Boolean(options.ssl)]), [
    ['kua_ro', 'tok:kua_ro@shop.abc.eu-west-1.rds.amazonaws.com:3306', true, true],
    ['kua_rw', 'tok:kua_rw@shop.abc.eu-west-1.rds.amazonaws.com:3306', true, true],
  ]);
  // Without IAM nothing changes: the stored password, no clear-text plugin.
  seen.length = 0;
  await createMysqlClient({ ...profile, iam: undefined }, { connect: fakeMysql, iamToken }).testConnection();
  assert.deepEqual([seen[0].password, seen[0].enableCleartextPlugin], ['stored', undefined]);
  // A refused token says to check rds-db:connect.
  const refused = createMysqlClient(profile, { connect: async () => { throw Object.assign(new Error('Access denied'), { code: 'ER_ACCESS_DENIED_ERROR' }); }, iamToken });
  await assert.rejects(refused.testConnection(), error => error.iam === true && /rds-db:connect/.test(error.message));

  const pgSeen = [];
  const fakePg = async options => { pgSeen.push(options); return { query: async ({ text }) => ({ rows: /server_version/.test(text) ? [{ version: '16.4' }] : [], fields: [] }), end: async () => {} }; };
  await createPostgresClient({ ...profile, port: 5432 }, { connect: fakePg, iamToken }).testConnection();
  assert.equal(pgSeen[0].password, 'tok:kua_ro@shop.abc.eu-west-1.rds.amazonaws.com:5432');
  const pgRefused = createPostgresClient(profile, { connect: async () => { throw Object.assign(new Error('PAM authentication failed'), { code: '28000' }); }, iamToken });
  await assert.rejects(pgRefused.testConnection(), error => error.iam === true && /rds_iam/.test(error.message));
});

test('import lists Aurora clusters and standalone instances with what a connection needs', async () => {
  assert.deepEqual(['aurora-mysql', 'mariadb', 'aurora-postgresql', 'docdb', 'sqlserver-ex', 'sqlserver-se', 'oracle-ee'].map(kuaEngineOf), ['mysql', 'mariadb', 'postgres', 'mongo', 'mssql', 'mssql', null]);
  const sent = [];
  let destroyed = false;
  class RDSClient {
    constructor(config) { this.config = { region: async () => config.region }; sent.push(config.region); }
    async send(command) {
      if (command.kind === 'clusters') return { DBClusters: [{ DBClusterIdentifier: 'shop', DBClusterArn: 'arn:aws:rds:eu-west-1:123456789012:cluster:shop', Engine: 'aurora-postgresql', EngineVersion: '16.4', Status: 'available', Endpoint: 'shop.cluster-x.eu-west-1.rds.amazonaws.com', ReaderEndpoint: 'shop.cluster-ro-x.eu-west-1.rds.amazonaws.com', Port: 5432, DatabaseName: 'shop', MasterUsername: 'admin', IAMDatabaseAuthenticationEnabled: true, DBClusterMembers: [{}, {}] }] };
      if (!command.input.Marker) return { DBInstances: [{ DBInstanceIdentifier: 'shop-1', DBInstanceArn: 'arn:aws:rds:eu-west-1:123456789012:db:shop-1', DBClusterIdentifier: 'shop', Engine: 'aurora-postgresql', PubliclyAccessible: false }], Marker: 'm2' };
      return { DBInstances: [{ DBInstanceIdentifier: 'legacy', Engine: 'mysql', EngineVersion: '8.0.39', DBInstanceStatus: 'available', Endpoint: { Address: 'legacy.x.eu-west-1.rds.amazonaws.com', Port: 3306 }, MasterUsername: 'root', PubliclyAccessible: true, DBInstanceClass: 'db.t4g.micro' }, { DBInstanceIdentifier: 'reports', Engine: 'oracle-ee', Endpoint: { Address: 'r', Port: 1521 } }] };
    }
    destroy() { destroyed = true; }
  }
  const sdk = () => ({ RDSClient, DescribeDBClustersCommand: class { constructor(input) { this.kind = 'clusters'; this.input = input; } }, DescribeDBInstancesCommand: class { constructor(input) { this.kind = 'instances'; this.input = input; } } });
  const result = await listAwsDatabases({ profile: 'p', region: 'eu-west-1' }, { sdk, resolveAwsConfig: async () => ({ region: 'us-east-1', credentials: {} }) });
  assert.equal(result.region, 'eu-west-1');
  // The cluster's ARN is what links the connection to its KUApps resource.
  assert.equal(result.items[0].arn, 'arn:aws:rds:eu-west-1:123456789012:cluster:shop');
  assert.deepEqual(result.items[0].memberArns, ['arn:aws:rds:eu-west-1:123456789012:db:shop-1']);
  assert.deepEqual(result.items.map(item => [item.kind, item.id, item.engine, item.port, item.iamAuth, item.public]), [
    ['cluster', 'shop', 'postgres', 5432, true, false],
    ['instance', 'legacy', 'mysql', 3306, false, true],
    ['instance', 'reports', null, 1521, false, false],
  ]);
  assert.equal(result.items[0].readerHost, 'shop.cluster-ro-x.eu-west-1.rds.amazonaws.com');
  assert.ok(destroyed);
  await assert.rejects(listAwsDatabases({ profile: 'p', region: 'nowhere' }, { sdk }), { kind: 'invalid_profile' });
  const denied = () => ({ ...sdk(), RDSClient: class extends RDSClient { async send() { throw Object.assign(new Error('not authorized'), { name: 'AccessDenied' }); } } });
  await assert.rejects(listAwsDatabases({ profile: 'p' }, { sdk: denied, resolveAwsConfig: async () => ({ region: 'us-east-1' }) }), { kind: 'forbidden' });
});
