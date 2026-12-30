'use strict';
// The person's viewer of DynamoDB items without AWS: Query or Scan, typed keys, pages and cost.

const test = require('node:test');
const assert = require('node:assert/strict');
const { MAX_CALLS, viewItems } = require('./viewer');

const TABLE = {
  TableName: 'orders', BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
  AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }, { AttributeName: 'at', AttributeType: 'N' }, { AttributeName: 'status', AttributeType: 'S' }],
  KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }, { AttributeName: 'at', KeyType: 'RANGE' }],
  GlobalSecondaryIndexes: [{ IndexName: 'byStatus', KeySchema: [{ AttributeName: 'status', KeyType: 'HASH' }], Projection: { ProjectionType: 'ALL' } }],
};
const item = n => ({ pk: { S: 'c1' }, at: { N: String(n) }, status: { S: 'open' }, password: { S: 'visible' }, big: { N: '12345678901234567890' } });

function fake(answers) {
  const sent = [];
  const session = async (fn, options) => {
    assert.deepEqual(options, { itemReads: true });
    return fn(async (name, input) => {
      if (name === 'DescribeTable') return { Table: TABLE };
      sent.push({ name, ...input });
      return answers[Math.min(sent.length, answers.length) - 1];
    }, { local: false });
  };
  return { session, sent };
}

test('without filters: one bounded Scan, whole values, the keys first, its price and a cursor', async () => {
  const { session, sent } = fake([{ Items: [item(1), item(2)], ScannedCount: 2, LastEvaluatedKey: { pk: { S: 'c1' }, at: { N: '2' } }, ConsumedCapacity: { CapacityUnits: 0.5 } }]);
  const page = await viewItems(session, { collection: 'orders', limit: 2 });
  assert.deepEqual([sent.length, sent[0].name, sent[0].Limit], [1, 'Scan', 2]);
  assert.deepEqual(page.columns.slice(0, 2).map(column => [column.name, column.key]), [['pk', true], ['at', true]]);
  assert.deepEqual([page.documents[0].fields.password, page.documents[0].fields.big, page.documents[0].id], ['visible', '12345678901234567890', 'c1 · 1']);
  assert.deepEqual([page.operation, page.sortable, page.cost.readUnits, page.cost.billing], ['scan', [], 0.5, 'on-demand']);
  await viewItems(session, { collection: 'orders', limit: 2, cursor: page.cursor });
  assert.deepEqual(sent[1].ExclusiveStartKey, { pk: { S: 'c1' }, at: { N: '2' } });
  await assert.rejects(viewItems(session, { collection: 'orders', index: 'byStatus', cursor: page.cursor }), { kind: 'invalid_query' }, 'a cursor belongs to its query');
});

test('the partition key makes a Query: the sort key joins it, typed by the table; the rest filters after', async () => {
  const { session, sent } = fake([{ Items: [item(5)], ScannedCount: 1 }]);
  const page = await viewItems(session, { collection: 'orders', sort: { field: 'at', dir: 'desc' }, filters: [
    { field: 'pk', op: 'eq', value: '123' }, { field: 'at', op: 'gte', value: '3' }, { field: 'at', op: 'lte', value: '9' }, { field: 'total', op: 'gt', value: '7.50' }, { field: 'code', op: 'eq', value: '"7"' }, { field: 'note', op: 'missing' }] });
  assert.equal(sent[0].name, 'Query');
  assert.equal(sent[0].KeyConditionExpression, '#f1 = :v2 AND #f0 BETWEEN :v0 AND :v1');
  assert.deepEqual([sent[0].ExpressionAttributeValues[':v2'], sent[0].ExpressionAttributeValues[':v0'], sent[0].ScanIndexForward], [{ S: '123' }, { N: '3' }, false]);
  assert.equal(sent[0].FilterExpression, '#f2 > :v3 AND #f3 = :v4 AND attribute_not_exists(#f4)');
  assert.deepEqual([sent[0].ExpressionAttributeValues[':v3'], sent[0].ExpressionAttributeValues[':v4']], [{ N: '7.50' }, { S: '7' }]);
  assert.deepEqual([page.operation, page.sortable], ['query', ['at']]);
  await assert.rejects(viewItems(session, { collection: 'orders', filters: [{ field: 'pk', op: 'eq', value: 'a' }, { field: 'at', op: 'ne', value: '1' }] }), { kind: 'invalid_query' });
  await assert.rejects(viewItems(session, { collection: 'orders', filters: [{ field: 'at', op: 'eq', value: 'x' }] }), /is a number/);
  await assert.rejects(viewItems(session, { collection: 'orders', filters: [{ field: 'a', op: 'drop', value: 'x' }] }), { kind: 'invalid_request' });
});

test('a filtered Scan stops after a few calls with a cursor, and a full page goes on after its last item', async () => {
  const none = fake([{ Items: [], ScannedCount: 900, LastEvaluatedKey: { pk: { S: 'z' }, at: { N: '1' } }, ConsumedCapacity: { CapacityUnits: 128 } }]);
  const filters = [{ field: 'total', op: 'eq', value: '1' }];
  const empty = await viewItems(none.session, { collection: 'orders', filters });
  assert.deepEqual([none.sent.length, empty.documents.length, empty.scanned, empty.cost.readUnits, Boolean(empty.cursor)], [MAX_CALLS, 0, 900 * MAX_CALLS, 128 * MAX_CALLS, true]);
  const many = fake([{ Items: [item(1), item(2), item(3)], ScannedCount: 3 }]);
  const page = await viewItems(many.session, { collection: 'orders', filters, limit: 2 });
  assert.equal(page.documents.length, 2);
  await viewItems(many.session, { collection: 'orders', filters, limit: 2, cursor: page.cursor });
  assert.deepEqual(many.sent[1].ExclusiveStartKey, { pk: { S: 'c1' }, at: { N: '2' } });
});
