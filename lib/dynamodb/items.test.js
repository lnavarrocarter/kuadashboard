'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createDynamoClient } = require('./client');
const { costOf, openCursor, readItems, sealCursor } = require('./items');

/** A session like the client's: free calls answer the table, billed ones what the test gives. */
function fakeSession(answer, { billing = 'PAY_PER_REQUEST', local = false, indexes = [] } = {}) {
  const calls = [];
  const session = (fn, options) => fn(async (name, input) => {
    calls.push({ name, input, itemReads: options?.itemReads === true });
    if (name === 'DescribeTable') return { Table: { BillingModeSummary: { BillingMode: billing }, ProvisionedThroughput: { ReadCapacityUnits: billing === 'PROVISIONED' ? 5 : 0 }, GlobalSecondaryIndexes: indexes.map(IndexName => ({ IndexName })) } };
    if (typeof answer === 'function') return answer(name, input);
    return answer;
  }, { local });
  return { calls, session };
}

test('KUA builds the request: limits, eventually consistent reads, the cost reported, only billed reads it allowed', async () => {
  const { calls, session } = fakeSession({ Items: [{ pk: { S: 'a' }, n: { N: '3' } }], Count: 1, ScannedCount: 4, ConsumedCapacity: { CapacityUnits: 2 }, LastEvaluatedKey: { pk: { S: 'a' } } });
  const answer = await readItems(session, { table: 'orders', operation: 'scan', filter: '#n > :n', names: { '#n': 'n' }, values: { ':n': 1 }, limit: 500 });
  const scan = calls.find(call => call.name === 'Scan');
  assert.equal(scan.input.Limit, 100);
  assert.equal(scan.input.ReturnConsumedCapacity, 'TOTAL');
  assert.equal(scan.input.ConsistentRead, undefined);
  assert.deepEqual(scan.input.ExpressionAttributeValues, { ':n': { N: '1' } });
  assert.ok(calls.every(call => call.itemReads));
  assert.deepEqual(answer.items, [{ pk: 'a', n: 3 }]);
  assert.deepEqual([answer.scanned, answer.more, answer.cost.readUnits, answer.cost.billing, answer.cost.usd], [4, true, 2, 'on-demand', 0.00000025]);
  // The cursor is sealed to the table: no key value in it, and no other table accepts it.
  assert.ok(!Buffer.from(answer.cursor, 'base64url').toString('latin1').includes('"S":"a"'));
  assert.deepEqual(openCursor('orders', answer.cursor), { pk: { S: 'a' } });
  assert.throws(() => openCursor('users', answer.cursor), /cursor/);
  await readItems(session, { table: 'orders', operation: 'scan', cursor: answer.cursor });
  assert.deepEqual(calls.at(-1).input.ExclusiveStartKey, { pk: { S: 'a' } });
});

test('get and query: the key and the condition marshalled by KUA, masking by attribute name, nested too', async () => {
  const item = { pk: { S: 'user#1' }, email: { S: 'ana@x.io' }, profile: { M: { apiToken: { S: 't' }, city: { S: 'Lima' } } }, avatar: { B: new Uint8Array(10) }, tags: { SS: ['a', 'b'] }, big: { N: '12345678901234567890' } };
  const { calls, session } = fakeSession((name) => (name === 'GetItem' ? { Item: item, ConsumedCapacity: { CapacityUnits: 0.5 } } : { Items: [item], Count: 1, ScannedCount: 1, ConsumedCapacity: { CapacityUnits: 0.5 } }), { indexes: ['by_city'] });
  const got = await readItems(session, { table: 'users', key: { pk: 'user#1' } }, { mask: ['city'] });
  assert.deepEqual(calls.at(-1).input.Key, { pk: { S: 'user#1' } });
  assert.deepEqual(got.items, [{ pk: 'user#1', email: '[masked]', profile: { apiToken: '[masked]', city: '[masked]' }, avatar: '[binary, 10 bytes]', tags: ['a', 'b'], big: '12345678901234567890' }]);
  assert.deepEqual(got.masked, ['apiToken', 'city', 'email']);
  // As in MySQL, a condition on a sensitive attribute is allowed; its value stays masked.
  const queried = await readItems(session, { table: 'users', index: 'by_city', keyCondition: 'email = :e', values: { ':e': 'ana@x.io' }, descending: true });
  assert.deepEqual([calls.at(-1).name, calls.at(-1).input.IndexName, calls.at(-1).input.ScanIndexForward], ['Query', 'by_city', false]);
  assert.equal(queried.items[0].email, '[masked]');
});

test('what KUA refuses before any billed call', async () => {
  const { calls, session } = fakeSession({ Items: [] }, { indexes: ['by_city'] });
  const refused = async (input, kind = 'invalid_query') => assert.rejects(readItems(session, input), { kind });
  await refused({ table: 'ab' }, 'invalid_schema');
  await refused({ table: 'users', operation: 'put' });
  await refused({ table: 'users', operation: 'query' });
  await refused({ table: 'users', operation: 'get', key: { pk: 'a' }, filter: 'x = :x' });
  await refused({ table: 'users', operation: 'get' });
  await refused({ table: 'users', keyCondition: 'pk = :p', index: 'by_city', consistent: true });
  await refused({ table: 'users', names: { pk: 'pk' } });
  await refused({ table: 'users', values: { p: 1 } });
  await refused({ table: 'users', filter: 'x'.repeat(5000) });
  await refused({ table: 'users', cursor: 'not-a-cursor' });
  assert.equal(calls.length, 0);
  // An index the table does not have: refused after the free DescribeTable, before any read.
  await refused({ table: 'users', keyCondition: 'pk = :p', values: { ':p': 'a' }, index: 'nope' }, 'not_found');
  assert.deepEqual(calls.map(call => call.name), ['DescribeTable']);
});

test('the cost: on demand at the list price, provisioned from capacity, DynamoDB Local free', () => {
  assert.deepEqual([costOf({ CapacityUnits: 128 }, { billing: 'PAY_PER_REQUEST' }).usd], [0.000016]);
  assert.deepEqual([costOf({ CapacityUnits: 3 }, { billing: 'PROVISIONED' }).billing, costOf({ CapacityUnits: 3 }, { billing: 'PROVISIONED' }).usd], ['provisioned', 0]);
  assert.deepEqual(costOf({ CapacityUnits: 3 }, { local: true, billing: 'PAY_PER_REQUEST' }), { readUnits: 3, billing: 'local', usd: 0 });
  assert.ok(sealCursor('a', {}) !== sealCursor('a', {}));
});

test('the client sends GetItem, Query and Scan only in a session opened for item reads, and never a write', async () => {
  const sent = [];
  class Command { constructor(input) { this.input = input; } }
  const library = { DynamoDBClient: class { constructor() { this.config = { region: async () => 'us-east-1' }; } async send(command) { sent.push(command.constructor.name); return {}; } destroy() {} } };
  for (const name of ['ListTables', 'DescribeTable', 'GetItem', 'Query', 'Scan', 'PutItem']) library[`${name}Command`] = { [name]: class extends Command {} }[name];
  const client = createDynamoClient({ aws: { profile: 'p' } }, { resolveAwsConfig: async () => ({ region: 'us-east-1' }), sdk: () => library });
  await assert.rejects(client.session(call => call('Query', {})), { kind: 'policy' });
  await assert.rejects(client.session(call => call('PutItem', {}), { itemReads: true }), { kind: 'policy' });
  await client.session(call => call('Scan', {}), { itemReads: true });
  assert.deepEqual(sent, ['Scan']);
});
