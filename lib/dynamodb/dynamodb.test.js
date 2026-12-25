'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkEndpoint, checkRegion, createDynamoClient, dynamoError } = require('./client');
const { readOverview, mapLimited } = require('./reads');
const { evaluateDynamoAdvisor } = require('./advisor');

test('endpoints: DynamoDB Local on this computer or amazonaws.com, nothing that could collect the credentials', () => {
  assert.deepEqual(checkEndpoint('http://127.0.0.1:8000'), { url: 'http://127.0.0.1:8000', local: true });
  assert.deepEqual(checkEndpoint('https://vpce-1a2b.dynamodb.eu-west-1.vpce.amazonaws.com'), { url: 'https://vpce-1a2b.dynamodb.eu-west-1.vpce.amazonaws.com', local: false });
  assert.equal(checkEndpoint(''), null);
  for (const bad of ['http://dynamodb.us-east-1.amazonaws.com', 'https://evil.example.com', 'https://amazonaws.com.evil.io', 'http://10.0.0.5:8000', 'https://user:pw@dynamodb.us-east-1.amazonaws.com', 'http://localhost:8000/x?y=1', 'not a url']) {
    assert.throws(() => checkEndpoint(bad), { kind: 'invalid_profile' }, bad);
  }
  assert.equal(checkRegion('eu-west-1'), 'eu-west-1');
  assert.equal(checkRegion('us-gov-west-1'), 'us-gov-west-1');
  assert.throws(() => checkRegion('mars-1'), { kind: 'invalid_profile' });
});

test('AWS errors become KUA kinds', () => {
  assert.equal(dynamoError({ name: 'UnrecognizedClientException', message: 'bad token' }).kind, 'invalid_credentials');
  assert.equal(dynamoError({ name: 'AccessDeniedException', message: 'no' }).kind, 'forbidden');
  assert.equal(dynamoError({ name: 'ResourceNotFoundException', message: 'gone' }).kind, 'not_found');
  assert.equal(dynamoError({ name: 'ThrottlingException', message: 'slow down' }).kind, 'busy');
  assert.equal(dynamoError({ name: 'Error', code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }).kind, 'unreachable');
});

test('the client sends only the free calls of level 1, in the profile\'s region, and closes the SDK client', async () => {
  const sent = [];
  let destroyed = 0;
  class DynamoDBClient {
    constructor(config) { this.config = { region: async () => config.region }; this.options = config; sent.push({ config }); }
    async send(command) { sent.push(command.name); if (command.name === 'ListTables') return { TableNames: ['a'] }; if (command.name === 'DescribeTable') return { Table: { TableName: 'a', TableStatus: 'ACTIVE', KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }], AttributeDefinitions: [{ AttributeName: 'id', AttributeType: 'S' }], BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' } } }; if (command.name === 'DescribeContinuousBackups') throw Object.assign(new Error('denied'), { name: 'AccessDeniedException' }); return {}; }
    destroy() { destroyed++; }
  }
  const command = name => class { constructor(input) { this.name = name; this.input = input; } };
  const sdk = () => ({ DynamoDBClient, ListTablesCommand: command('ListTables'), DescribeTableCommand: command('DescribeTable'), DescribeContinuousBackupsCommand: command('DescribeContinuousBackups'), DescribeTimeToLiveCommand: command('DescribeTimeToLive'), ScanCommand: command('Scan') });
  const client = createDynamoClient({ aws: { profile: 'p1', region: 'eu-west-1' } }, { sdk, resolveAwsConfig: async id => { assert.equal(id, 'p1'); return { region: 'us-east-1', credentials: { accessKeyId: 'a', secretAccessKey: 'b' } }; } });
  const overview = await readOverview(client.session);
  assert.equal(sent[0].config.region, 'eu-west-1');
  assert.deepEqual(overview.tables.items[0].partition, { name: 'id', type: 'S' });
  assert.equal(overview.tables.items[0].capacity.mode, 'on-demand');
  // A call the profile may not make hides that part only.
  assert.deepEqual(overview.tables.items[0].pitr, { available: false, reason: 'forbidden' });
  await assert.rejects(client.session(call => call('Scan', { TableName: 'a' })), { kind: 'policy' });
  assert.ok(!sent.includes('Scan'));
  assert.equal(destroyed, 2);
  await assert.rejects(createDynamoClient({ aws: {} }).session(async () => {}), { kind: 'invalid_profile' });
  assert.deepEqual(await mapLimited([1, 2, 3, 4, 5], 2, async value => value * 2), [2, 4, 6, 8, 10]);
});

test('advisor: point-in-time recovery off, deletion protection in production, tables not active, capacity near the account limit, GSIs that copy everything', () => {
  const table = (name, extra = {}) => ({ name, status: 'ACTIVE', items: 10, sizeBytes: 2 * 1024 ** 3, capacity: { mode: 'provisioned', read: 30000, write: 100 }, deletionProtection: false, globalIndexes: [], pitr: { available: true, enabled: false }, ...extra });
  const facts = {
    overview: { server: { region: 'eu-west-1' }, tables: { items: [
      table('orders', { globalIndexes: [{ name: 'by_status', projection: 'ALL', status: 'ACTIVE', sizeBytes: 1024, capacity: { read: 40000, write: 10 } }] }),
      table('users', { status: 'UPDATING', deletionProtection: true, pitr: { available: true, enabled: true } }),
      { name: 'secret', available: false, reason: 'forbidden' },
    ] } },
    health: { limits: { available: true, accountRead: 80000, accountWrite: 80000 } },
  };
  const report = evaluateDynamoAdvisor({ facts, production: true });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.equal(byId.dynamo_pitr_off.severity, 'high');
  assert.deepEqual(byId.dynamo_pitr_off.items.map(item => item.table), ['orders']);
  assert.match(byId.dynamo_pitr_off.suggestions[0], /update-continuous-backups --region eu-west-1 --table-name 'orders'/);
  assert.deepEqual(byId.dynamo_deletion_protection_off.items, [{ table: 'orders' }]);
  assert.deepEqual(byId.dynamo_not_active.items, [{ table: 'users', index: null, status: 'UPDATING' }]);
  assert.equal(byId.dynamo_capacity_near_limit.params.share, 125);
  assert.deepEqual(byId.dynamo_gsi_projection_all.items.map(item => item.index), ['by_status']);
  assert.deepEqual(report.sources.map(source => source.id), ['metrics', 'tables']);
  // Outside production deletion protection is not checked, and PITR off is medium.
  const development = evaluateDynamoAdvisor({ facts, production: false });
  assert.ok(!development.findings.some(item => item.id === 'dynamo_deletion_protection_off'));
  assert.equal(development.findings.find(item => item.id === 'dynamo_pitr_off').severity, 'medium');
  // Point-in-time recovery DynamoDB did not report is neither a finding nor a pass.
  const unknown = evaluateDynamoAdvisor({ facts: { overview: { server: {}, tables: { items: [table('t', { pitr: { available: false, reason: 'not_supported' } })] } }, health: { limits: { available: false, reason: 'forbidden' } } } });
  assert.ok(!unknown.findings.some(item => item.id === 'dynamo_pitr_off') && !unknown.passed.includes('dynamo_pitr_off'));
});
