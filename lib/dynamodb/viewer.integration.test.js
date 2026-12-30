'use strict';
/**
 * The person's item viewer on DynamoDB Local. Runs when KUA_DYNAMO_IT names the endpoint.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const endpoint = process.env.KUA_DYNAMO_IT;

test('DynamoDB Local: every item once across pages, by Scan, filter, Query, index and order', { skip: !endpoint && 'set KUA_DYNAMO_IT to run' }, async () => {
  const { DynamoDBClient, CreateTableCommand, DeleteTableCommand, PutItemCommand } = require('@aws-sdk/client-dynamodb');
  const { createDynamoClient } = require('./client');
  const { viewItems } = require('./viewer');
  const credentials = { accessKeyId: 'kuaintegration', secretAccessKey: 'kuaintegration' };
  const admin = new DynamoDBClient({ region: 'us-east-1', credentials, endpoint });
  const name = `kua_view_${Date.now()}`;
  await admin.send(new CreateTableCommand({
    TableName: name, BillingMode: 'PAY_PER_REQUEST',
    AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'sk', AttributeType: 'N' }, { AttributeName: 'status', AttributeType: 'S' }],
    KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'sk', KeyType: 'RANGE' }],
    GlobalSecondaryIndexes: [{ IndexName: 'by_status', KeySchema: [{ AttributeName: 'status', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' } }],
  }));
  try {
    for (let sk = 1; sk <= 25; sk += 1) {
      await admin.send(new PutItemCommand({ TableName: name, Item: { pk: { S: `u${sk % 2}` }, sk: { N: String(sk) }, status: { S: sk % 5 ? 'open' : 'closed' }, tags: { SS: ['a', 'b'] }, raw: { B: Buffer.from('hi') }, profile: { M: { city: { S: 'Lima' } } } } }));
    }
    const { session } = createDynamoClient({ aws: { profile: 'it', endpoint } }, { resolveAwsConfig: async () => ({ region: 'us-east-1', credentials }) });
    const all = async body => {
      const seen = [];
      let cursor;
      do {
        const page = await viewItems(session, { collection: name, limit: 4, ...body, cursor });
        assert.ok(page.documents.length <= 4);
        seen.push(...page.documents.map(doc => doc.fields.sk));
        cursor = page.cursor;
      } while (cursor);
      assert.equal(new Set(seen).size, seen.length, 'no item twice');
      return seen;
    };
    assert.equal((await all({})).length, 25);
    assert.equal((await all({ filters: [{ field: 'status', op: 'eq', value: 'open' }] })).length, 20);
    assert.deepEqual(await all({ filters: [{ field: 'pk', op: 'eq', value: 'u1' }, { field: 'sk', op: 'gt', value: '10' }], sort: { field: 'sk', dir: 'desc' } }), [25, 23, 21, 19, 17, 15, 13, 11]);
    assert.deepEqual((await all({ index: 'by_status', filters: [{ field: 'status', op: 'eq', value: 'closed' }] })).sort((a, b) => a - b), [5, 10, 15, 20, 25]);
    assert.equal((await all({ index: 'by_status', filters: [{ field: 'tags', op: 'contains', value: 'a' }] })).length, 25);
    const page = await viewItems(session, { collection: name, limit: 1 });
    assert.deepEqual([page.documents[0].fields.profile, page.documents[0].fields.raw, page.cost.billing], [{ city: 'Lima' }, { $binary: 'aGk=' }, 'local']);
    await assert.rejects(viewItems(session, { collection: 'kua_none_here' }), { kind: 'not_found' });
  } finally {
    await admin.send(new DeleteTableCommand({ TableName: name }));
    admin.destroy();
  }
});
