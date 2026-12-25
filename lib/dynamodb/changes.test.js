'use strict';
// DynamoDB level 3 (#550) without a server: the statements KUA takes, the canonical form that
// fingerprints an item, the exact-item condition, the cost estimate and the client's refusals.
const test = require('node:test');
const assert = require('node:assert/strict');
const { canonical, estimateCost, exactly, fromCanonical, parseDynamoStatement, sha256 } = require('./changes');
const { createDynamoClient } = require('./client');

test('the statements: putItem, updateItem with set, remove and add, deleteItem; anything else refused', () => {
  assert.deepEqual(parseDynamoStatement('putItem("orders", {"pk": "o#1", "total": 12.5})'), { op: 'insert', table: 'orders', item: { pk: 'o#1', total: 12.5 }, sql: 'putItem("orders", {"pk":"o#1","total":12.5})' });
  const update = parseDynamoStatement('updateItem("orders", {"pk": "o#1"}, {"set": {"status": "paid"}, "remove": ["note", "note"], "add": {"n": 1}});');
  assert.deepEqual(update.update, { set: { status: 'paid' }, remove: ['note'], add: { n: 1 } });
  assert.equal(parseDynamoStatement('deleteItem("orders", {"pk": "o#1", "sk": 2})').op, 'delete');
  for (const [sql, pattern] of [
    ['Scan("orders")', /KUA proposes one/],
    ['putItem("orders", {"pk": "o#1"}, {})', /takes 2 arguments/],
    ['putItem("x", {"pk": 1})', /table name/],
    ['putItem("orders", {})', /one item/],
    ['updateItem("orders", {"pk": "o"}, {"SET": {"a": 1}})', /"set", "remove" and "add"/],
    ['updateItem("orders", {"pk": "o"}, {"add": {"n": "1"}})', /"add" takes numbers/],
    ['updateItem("orders", {"pk": "o"}, {"set": {"a": 1}, "remove": ["a"]})', /more than one clause/],
    ['deleteItem("orders", {"a": 1, "b": 2, "c": 3})', /partition key/],
    ['deleteItem("orders", {pk: 1})', /valid JSON/],
  ]) assert.throws(() => parseDynamoStatement(sql), pattern, sql);
});

test('an item fingerprints the same whatever the order of its keys and sets, binary included', () => {
  const a = { pk: { S: 'x' }, tags: { SS: ['b', 'a'] }, blob: { B: new Uint8Array([1, 2]) }, m: { M: { y: { N: '1' }, x: { BOOL: true } } } };
  const b = { m: { M: { x: { BOOL: true }, y: { N: '1' } } }, blob: { B: new Uint8Array([1, 2]) }, tags: { SS: ['a', 'b'] }, pk: { S: 'x' } };
  assert.equal(sha256(a), sha256(b));
  assert.notEqual(sha256(a), sha256({ ...a, pk: { S: 'y' } }));
  assert.deepEqual(fromCanonical(canonical(a)).blob.B, new Uint8Array([1, 2]));
  assert.equal(sha256(null), 'none');
});

test('the condition names every attribute; too many attributes are refused', () => {
  const condition = exactly({ pk: { S: 'x' }, n: { N: '1' } });
  assert.equal(condition.ConditionExpression, '#c0 = :c0 AND #c1 = :c1');
  assert.deepEqual(condition.ExpressionAttributeNames, { '#c0': 'pk', '#c1': 'n' });
  const wide = Object.fromEntries(Array.from({ length: 151 }, (_, index) => [`a${index}`, { N: '1' }]));
  assert.throws(() => exactly(wide), /more than 150 attributes/);
});

test('the cost: write units by the larger item, on demand at the list price, nothing on DynamoDB Local', () => {
  const small = { pk: { S: 'x' } };
  const big = { pk: { S: 'x' }, body: { S: 'y'.repeat(3000) } };
  assert.deepEqual(estimateCost({ before: small, after: big, billing: 'PAY_PER_REQUEST', local: false }).writeUnits, 3);
  assert.equal(estimateCost({ before: small, after: small, billing: 'PAY_PER_REQUEST', local: false }).usd, 0.00000075);
  assert.equal(estimateCost({ before: small, after: null, billing: 'PAY_PER_REQUEST', local: true }).usd, 0);
  assert.equal(estimateCost({ before: small, after: null, billing: 'PROVISIONED', local: false }).billing, 'provisioned');
});

test('the client: item writes only in a write session, with the write profile', async () => {
  const sent = [];
  class Command { constructor(input) { this.input = input; } }
  const sdk = () => ({
    DynamoDBClient: class { constructor() { this.config = { region: async () => 'us-east-1' }; } send(command) { sent.push(command.constructor.name); return {}; } destroy() {} },
    ListTablesCommand: class ListTablesCommand extends Command {},
    PutItemCommand: class PutItemCommand extends Command {},
    GetItemCommand: class GetItemCommand extends Command {},
  });
  const profiles = [];
  const resolveAwsConfig = async id => { profiles.push(id); return { region: 'us-east-1' }; };
  const reader = createDynamoClient({ aws: { profile: 'reader' } }, { sdk, resolveAwsConfig });
  await assert.rejects(reader.session(call => call('PutItem', {})), { kind: 'policy' });
  await assert.rejects(reader.session(call => call('PutItem', {}), { itemReads: true }), /outside an approved change/);
  assert.throws(() => reader.writeSession(async () => {}), { kind: 'no_writer' });
  const writer = createDynamoClient({ aws: { profile: 'reader' }, writer: { user: 'rw', awsProfile: 'rw' } }, { sdk, resolveAwsConfig });
  await writer.writeSession(async call => { await call('GetItem', {}); await call('PutItem', {}); });
  assert.deepEqual(sent, ['GetItemCommand', 'PutItemCommand']);
  assert.deepEqual(profiles.at(-1), 'rw');
});
