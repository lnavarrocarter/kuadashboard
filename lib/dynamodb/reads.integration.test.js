'use strict';
/**
 * DynamoDB Local (#550). Runs when KUA_DYNAMO_IT names the endpoint, as CI does:
 *   KUA_DYNAMO_IT=http://127.0.0.1:38000 node --test lib/dynamodb/reads.integration.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const endpoint = process.env.KUA_DYNAMO_IT;

test('DynamoDB Local: tables, keys, indexes, TTL and limits from free calls only; Scan is refused', { skip: !endpoint && 'set KUA_DYNAMO_IT to run' }, async () => {
  const { DynamoDBClient, CreateTableCommand, DeleteTableCommand, PutItemCommand, UpdateTimeToLiveCommand } = require('@aws-sdk/client-dynamodb');
  const { createDynamoClient } = require('./client');
  const { readHealth, readOverview, readTable } = require('./reads');
  const credentials = { accessKeyId: 'kuaintegration', secretAccessKey: 'kuaintegration' };
  const admin = new DynamoDBClient({ region: 'us-east-1', credentials, endpoint });
  const name = `kua_it_${Date.now()}`;
  await admin.send(new CreateTableCommand({
    TableName: name, BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'N' }, { AttributeName: 'status', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    GlobalSecondaryIndexes: [{ IndexName: 'by_status', KeySchema: [{ AttributeName: 'status', KeyType: 'HASH' }], Projection: { ProjectionType: 'KEYS_ONLY' } }],
  }));
  await admin.send(new UpdateTimeToLiveCommand({ TableName: name, TimeToLiveSpecification: { Enabled: true, AttributeName: 'expires' } }));
  await admin.send(new PutItemCommand({ TableName: name, Item: { pk: { S: 'user#1' }, sk: { N: '1' }, status: { S: 'open' }, email: { S: 'ana@example.com' } } }));
  try {
    const client = createDynamoClient({ aws: { profile: 'it', endpoint } }, { resolveAwsConfig: async () => ({ region: 'us-east-1', credentials }) });
    const overview = await readOverview(client.session);
    assert.equal(overview.server.local, true);
    const table = overview.tables.items.find(item => item.name === name);
    assert.deepEqual([table.partition, table.sort], [{ name: 'pk', type: 'S' }, { name: 'sk', type: 'N' }]);
    assert.deepEqual(table.globalIndexes.map(index => `${index.name}:${index.projection}`), ['by_status:KEYS_ONLY']);
    assert.deepEqual(table.ttl, { available: true, enabled: true, attribute: 'expires' });
    // No item value anywhere in what KUA read.
    assert.ok(!JSON.stringify(overview).includes('ana@example.com'));
    assert.equal((await readTable(client.session, name)).table.attributes.length, 3);
    assert.equal((await readHealth(client.session)).limits.available, true);
    await assert.rejects(client.session(call => call('Scan', { TableName: name })), { kind: 'policy' });
  } finally {
    await admin.send(new DeleteTableCommand({ TableName: name }));
    admin.destroy();
  }
});
