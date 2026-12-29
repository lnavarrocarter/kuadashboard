'use strict';
/**
 * The person's PartiQL editor (#625) on DynamoDB Local. Runs when KUA_DYNAMO_IT names the endpoint:
 *   KUA_DYNAMO_IT=http://127.0.0.1:38000 node --test lib/dynamodb/console.integration.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const endpoint = process.env.KUA_DYNAMO_IT;

test('DynamoDB Local: PartiQL SELECT by key runs as a query, a scan waits for confirmation, pages follow NextToken, writes never reach DynamoDB', { skip: !endpoint && 'set KUA_DYNAMO_IT to run' }, async () => {
  const { DynamoDBClient, CreateTableCommand, DeleteTableCommand, PutItemCommand, GetItemCommand } = require('@aws-sdk/client-dynamodb');
  const { createDynamoClient } = require('./client');
  const { runDynamoConsole } = require('./console');
  const credentials = { accessKeyId: 'kuaintegration', secretAccessKey: 'kuaintegration' };
  const admin = new DynamoDBClient({ region: 'us-east-1', credentials, endpoint });
  const name = `kua_pq_${Date.now()}`;
  await admin.send(new CreateTableCommand({
    TableName: name, BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'N' }, { AttributeName: 'status', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    GlobalSecondaryIndexes: [{ IndexName: 'by_status', KeySchema: [{ AttributeName: 'status', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' } }],
  }));
  for (let sk = 1; sk <= 12; sk += 1) {
    await admin.send(new PutItemCommand({ TableName: name, Item: { pk: { S: sk <= 9 ? 'user#1' : 'user#2' }, sk: { N: String(sk) }, status: { S: sk % 3 ? 'open' : 'closed' }, tags: { SS: ['a', 'b'] }, profile: { M: { city: { S: 'Antofagasta' } } } } }));
  }
  try {
    const client = createDynamoClient({ aws: { profile: 'it', endpoint } }, { resolveAwsConfig: async () => ({ region: 'us-east-1', credentials }) });
    const run = body => runDynamoConsole(client.consoleSession, body);

    const byKey = await run({ sql: `SELECT * FROM "${name}" WHERE pk = 'user#1' AND sk >= 3`, limit: 4 });
    assert.deepEqual([byKey.operation, byKey.rowCount, byKey.truncated], ['query', 4, 'rows']);
    assert.deepEqual(byKey.columns.slice(0, 2).map(column => column.name), ['pk', 'sk']);
    assert.deepEqual(byKey.documents[0].profile, { city: 'Antofagasta' });
    assert.equal(byKey.cost.billing, 'local');
    assert.ok(byKey.cursor, 'a cursor for the next page');
    const rest = await run({ sql: `SELECT * FROM "${name}" WHERE pk = 'user#1' AND sk >= 3`, limit: 4, cursor: byKey.cursor });
    const seen = [...byKey.documents, ...rest.documents].map(doc => doc.sk);
    assert.equal(new Set(seen).size, seen.length, 'no item twice across pages');

    assert.equal((await run({ sql: `SELECT sk FROM "${name}"."by_status" WHERE status = 'closed'` })).operation, 'query');
    assert.equal((await run({ sql: `SELECT * FROM "${name}" WHERE pk IN ['user#1', 'user#2']` })).operation, 'query');

    const scan = await run({ sql: `SELECT * FROM "${name}" WHERE status = 'open'` });
    assert.deepEqual([scan.confirm, scan.operation, scan.rowCount], ['scan', 'scan', 0]);
    const confirmed = await run({ sql: `SELECT * FROM "${name}" WHERE status = 'open'`, confirmScan: true, limit: 100 });
    assert.deepEqual([confirmed.operation, confirmed.rowCount], ['scan', 8]);

    await assert.rejects(run({ sql: `DELETE FROM "${name}" WHERE pk = 'user#1' AND sk = 1` }), { kind: 'invalid_query' });
    await assert.rejects(client.consoleSession(call => call('ExecuteStatement', { Statement: `DELETE FROM "${name}" WHERE pk = 'user#1' AND sk = 1` })), { kind: 'invalid_query' });
    assert.ok((await admin.send(new GetItemCommand({ TableName: name, Key: { pk: { S: 'user#1' }, sk: { N: '1' } } }))).Item, 'the item is still there');
    await assert.rejects(run({ sql: `SELECT * FROM "${name}"."nope" WHERE pk = 'a'` }), { kind: 'not_found' });
  } finally {
    await admin.send(new DeleteTableCommand({ TableName: name }));
    admin.destroy();
  }
});
