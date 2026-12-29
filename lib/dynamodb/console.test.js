'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { marshall } = require('@aws-sdk/util-dynamodb');
const { parsePartiql, planOf, runDynamoConsole } = require('./console');
const { createDynamoClient } = require('./client');

const ORDERS = {
  name: 'orders',
  partition: { name: 'customer', type: 'S' },
  sort: { name: 'at', type: 'S' },
  items: 12000,
  sizeBytes: 4096 * 1000,
  capacity: { mode: 'on-demand' },
  globalIndexes: [{ name: 'byStatus', partition: { name: 'status', type: 'S' }, sort: null }],
  localIndexes: [],
};
const plan = sql => planOf(parsePartiql(sql), ORDERS);

test('only one SELECT is read; writes are refused with the reason', () => {
  for (const [sql, reason] of [
    ["INSERT INTO orders VALUE {'customer': 'a'}", /only reads: INSERT/],
    ["UPDATE orders SET total = 1 WHERE customer = 'a'", /only reads: UPDATE/],
    ["DELETE FROM orders WHERE customer = 'a'", /only reads: DELETE/],
    ["EXISTS(SELECT * FROM orders WHERE customer = 'a')", /only reads: EXISTS/],
    ["SELECT * FROM orders; DELETE FROM orders WHERE customer = 'a'", /One statement per run/],
    ["SELECT * FROM orders WHERE customer = ?", /sends no parameters/],
    ['SELECT *', /Name the table/],
    ["SELECT * FROM orders WHERE customer = 'a", /not closed/],
    ['   ', /Write a statement/],
  ]) assert.throws(() => parsePartiql(sql), error => error.kind === 'invalid_query' && reason.test(error.message), sql);
  const parsed = parsePartiql('-- open orders\nSELECT "total" FROM "orders"."byStatus" WHERE "status" = \'open\';');
  assert.deepEqual([parsed.table, parsed.index, parsed.where.length], ['orders', 'byStatus', 3]);
});

test('Query when the top-level WHERE fixes the partition key with = or IN; Scan otherwise', () => {
  assert.equal(plan("SELECT * FROM orders WHERE customer = 'ana'").operation, 'query');
  assert.equal(plan("SELECT * FROM orders WHERE 'ana' = \"customer\" AND at > '2026'").operation, 'query');
  assert.equal(plan("SELECT * FROM orders WHERE customer IN ['ana', 'bob'] AND total > 10").operation, 'query');
  assert.equal(plan("SELECT * FROM orders WHERE (customer = 'ana' AND at BETWEEN '2026-01' AND '2026-02')").operation, 'query');
  assert.equal(plan("SELECT * FROM \"orders\".\"byStatus\" WHERE status = 'open'").operation, 'query');
  for (const [sql, reason] of [
    ['SELECT * FROM orders', 'no_where'],
    ["SELECT * FROM orders WHERE total > 10", 'no_key_condition'],
    ["SELECT * FROM orders WHERE customer = 'ana' OR total > 10", 'or'],
    ["SELECT * FROM orders WHERE customer > 'a'", 'no_key_condition'],
    ["SELECT * FROM orders WHERE customer = other", 'no_key_condition'],
    ["SELECT * FROM \"orders\".\"byStatus\" WHERE customer = 'ana'", 'no_key_condition'],
  ]) assert.deepEqual([plan(sql).operation, plan(sql).reason], ['scan', reason], sql);
  assert.throws(() => plan("SELECT * FROM orders.nope WHERE customer = 'a'"), /no index nope/);
});

/** A fake consoleSession: DescribeTable answers ORDERS, ExecuteStatement pages through items. */
function fakeSession({ items = [], pageSize = 2, local = false } = {}) {
  const sent = [];
  const session = async fn => fn(async (name, input) => {
    sent.push({ name, input });
    if (name === 'DescribeTable') {
      return { Table: { TableName: 'orders', ItemCount: 12000, TableSizeBytes: 4096 * 1000, BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' },
        KeySchema: [{ AttributeName: 'customer', KeyType: 'HASH' }, { AttributeName: 'at', KeyType: 'RANGE' }], AttributeDefinitions: [{ AttributeName: 'customer', AttributeType: 'S' }, { AttributeName: 'at', AttributeType: 'S' }] } };
    }
    const from = input.NextToken ? Number(input.NextToken) : 0;
    const take = Math.min(pageSize, input.Limit);
    const page = items.slice(from, from + take);
    return { Items: page.map(item => marshall(item)), ConsumedCapacity: { CapacityUnits: 0.5 * page.length }, ...(from + take < items.length ? { NextToken: String(from + take) } : {}) };
  }, { engine: 'dynamodb', local });
  return { session, sent };
}

test('a scan waits for the person to confirm it, with its most cost; nothing is read before', async () => {
  const { session, sent } = fakeSession({ items: [{ customer: 'ana', at: '1' }] });
  const asked = await runDynamoConsole(session, { sql: 'SELECT * FROM orders WHERE total > 10' });
  assert.deepEqual([asked.confirm, asked.reason, asked.operation, asked.tableItems], ['scan', 'no_key_condition', 'scan', 12000]);
  assert.deepEqual([asked.estimate.readUnits, asked.estimate.billing], [500, 'on-demand']);
  assert.deepEqual(sent.map(call => call.name), ['DescribeTable']);
  const confirmed = await runDynamoConsole(session, { sql: 'SELECT * FROM orders WHERE total > 10', confirmScan: true });
  assert.equal(confirmed.confirm, undefined);
  assert.equal(sent.at(-1).name, 'ExecuteStatement');
});

test('a query pages with exactly the rows still wanted, answers the next cursor, and reports the cost', async () => {
  const items = Array.from({ length: 7 }, (_, n) => ({ customer: 'ana', at: String(n), total: n * 10, tags: new Set(['a']), big: 12345678901234567890n }));
  const { session, sent } = fakeSession({ items, pageSize: 2 });
  const answer = await runDynamoConsole(session, { sql: "SELECT * FROM orders WHERE customer = 'ana'", limit: 5 });
  assert.deepEqual(sent.filter(call => call.name === 'ExecuteStatement').map(call => call.input.Limit), [5, 3, 1]);
  assert.ok(sent.every(call => call.name !== 'ExecuteStatement' || call.input.ReturnConsumedCapacity === 'TOTAL'));
  assert.deepEqual([answer.operation, answer.rowCount, answer.truncated, answer.cursor, answer.pages], ['query', 5, 'rows', '5', 3]);
  assert.deepEqual(answer.columns.map(column => column.name).slice(0, 2), ['customer', 'at'], 'the keys come first');
  assert.deepEqual(answer.rows[1].slice(0, 3), ['ana', '1', 10]);
  assert.equal(answer.documents[0].big, '12345678901234567890', 'a number JavaScript would round stays text');
  assert.deepEqual(answer.cost, { readUnits: 2.5, billing: 'on-demand', usd: 3.13e-7, price: '$0.125 per million read request units (us-east-1 list price)' });
  const next = await runDynamoConsole(session, { sql: "SELECT * FROM orders WHERE customer = 'ana'", limit: 5, cursor: answer.cursor });
  assert.deepEqual([next.rows.map(row => row[1]), next.cursor, next.truncated], [['5', '6'], null, false]);
});

test('DynamoDB Local costs nothing; a bad cursor is refused', async () => {
  const { session } = fakeSession({ items: [{ customer: 'ana', at: '1' }], local: true });
  assert.deepEqual((await runDynamoConsole(session, { sql: "SELECT * FROM orders WHERE customer = 'ana'" })).cost, { readUnits: 0.5, billing: 'local', usd: 0 });
  await assert.rejects(runDynamoConsole(session, { sql: 'SELECT * FROM orders', cursor: '' }), { kind: 'invalid_request' });
});

test('the client sends ExecuteStatement only from the console session, and only a SELECT', async () => {
  const sent = [];
  class Command { constructor(input) { this.input = input; } }
  const library = { DynamoDBClient: class { constructor() { this.config = { region: async () => 'us-east-1' }; } async send(command) { sent.push(command.input); return {}; } destroy() {} }, ExecuteStatementCommand: Command, DescribeTableCommand: Command };
  const client = createDynamoClient({ aws: { profile: 'p', region: 'us-east-1' } }, { resolveAwsConfig: async () => ({}), sdk: () => library });
  await assert.rejects(client.session(call => call('ExecuteStatement', { Statement: 'SELECT * FROM t' })), { kind: 'policy' });
  await assert.rejects(client.session(call => call('ExecuteStatement', { Statement: 'SELECT * FROM t' }), { itemReads: true }), { kind: 'policy' });
  await assert.rejects(client.consoleSession(call => call('ExecuteStatement', { Statement: "DELETE FROM t WHERE k = 'a'" })), { kind: 'invalid_query' });
  await assert.rejects(client.consoleSession(call => call('ExecuteStatement', { Statement: "/* x */ UPDATE t SET a = 1 WHERE k = 'a'" })), { kind: 'invalid_query' });
  await assert.rejects(client.consoleSession(call => call('Scan', { TableName: 't' })), { kind: 'policy' });
  await client.consoleSession(call => call('ExecuteStatement', { Statement: '-- read\nSELECT * FROM t' }));
  assert.equal(sent.length, 1);
});

test('the SELECT check reads comments in linear time (CodeQL js/redos)', async () => {
  const sent = [];
  class Command { constructor(input) { this.input = input; } }
  const library = { DynamoDBClient: class { constructor() { this.config = { region: async () => 'us-east-1' }; } async send(command) { sent.push(command.input); return {}; } destroy() {} }, ExecuteStatementCommand: Command };
  const client = createDynamoClient({ aws: { profile: 'p', region: 'us-east-1' } }, { resolveAwsConfig: async () => ({}), sdk: () => library });
  const started = Date.now();
  await assert.rejects(client.consoleSession(call => call('ExecuteStatement', { Statement: `/*${'*//*'.repeat(50000)}` })), { kind: 'invalid_query' });
  assert.ok(Date.now() - started < 1000);
  await assert.rejects(client.consoleSession(call => call('ExecuteStatement', { Statement: 'SELECTED' })), { kind: 'invalid_query' });
  await client.consoleSession(call => call('ExecuteStatement', { Statement: '/* a */ -- b\n  select * FROM t' }));
  assert.equal(sent.length, 1);
});
