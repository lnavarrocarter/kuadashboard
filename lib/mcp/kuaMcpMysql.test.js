'use strict';
// MySQL tools for agents (#533) end to end: MCP tools → MySQL routes → a recorded session.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const express = require('express');
const { createMysqlRouter } = require('../../routes/mysql');

const policyOf = level => ({ level, id: ['off', 'structure', 'read', 'request-writes'][level], production: false, writeApproval: 'kua-ui' });

async function fixture({ levels = { m1: 2 }, pluginOn = true, changes = null } = {}) {
  const statements = [];
  const audit = [];
  const session = async fn => fn(async (sql, params, options = {}) => {
    statements.push(sql);
    if (sql.startsWith('SELECT @@SESSION.sql_mode')) return [{ mode: '' }];
    if (sql.startsWith('EXPLAIN')) return [{ id: 1, table: 'orders', type: 'ALL', rows: 120 }];
    if (options.withFields) {
      return { rows: [[1, 'ana@example.cl', '120.50']], fields: [{ name: 'id', orgName: 'id', db: 'shop' }, { name: 'email', orgName: 'email', db: 'shop' }, { name: 'total', orgName: 'total', db: 'shop' }] };
    }
    return [];
  }, { version: '8.4.13', engine: 'mysql' });
  const app = express();
  app.use(express.json());
  app.get('/api/plugins/providers', (_req, res) => res.json({ providers: [{ id: 'aws', active: true }, { id: 'mysql', active: pluginOn }] }));
  app.use('/api/cloud/mysql', createMysqlRouter({
    resolveProfile: async id => ({ id, host: 'db', user: 'kua_ro', password: 'never-shown', tls: 'verify', policy: policyOf(levels[id] ?? 0), agentSchemas: null, maskColumns: [] }),
    listConnections: async () => Object.keys(levels).map(id => ({ id, name: `db-${id}`, policy: policyOf(levels[id]) })),
    createClient: () => ({ session }),
    overview: async () => ({ schemas: { available: true, items: [{ name: 'shop' }] }, tables: { available: true, items: [] } }),
    schema: async (_session, name) => ({
      schema: name,
      columns: { available: true, items: [{ table: 'orders', name: 'id' }, { table: 'customers', name: 'email' }] },
      indexes: { available: true, items: [{ table: 'orders', name: 'PRIMARY' }] },
      foreignKeys: { available: true, items: [] },
    }),
    health: async () => ({ status: { available: true, items: [] } }),
    audit: { log: entry => audit.push(entry) },
    changes,
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { createKuaMcp, httpRequest } = await import('./kuaMcp.mjs');
  const mcp = createKuaMcp({ request: httpRequest(`http://127.0.0.1:${server.address().port}`), version: '9.9.9' });
  const call = async (name, args = {}) => {
    const result = await mcp.callTool(name, args);
    const text = result.content.map(item => item.text).join('\n');
    return result.isError ? { error: text } : JSON.parse(text);
  };
  return { call, mcp, statements, audit, close: () => new Promise(resolve => server.close(resolve)) };
}

test('connections are listed with their level, and one connection needs no name', async () => {
  const subject = await fixture({ levels: { m1: 1 } });
  try {
    assert.deepEqual(await subject.call('list_database_connections'), { connections: [{ id: 'm1', name: 'db-m1', policy: policyOf(1) }] });
    const described = await subject.call('describe_database', { schema: 'shop', table: 'orders' });
    assert.deepEqual(described.columns.items, [{ table: 'orders', name: 'id' }]);
    assert.deepEqual(described.indexes.items, [{ table: 'orders', name: 'PRIMARY' }]);
    assert.equal(described.policy.level, 1);
    assert.match((await subject.call('describe_database', { schema: 'shop', table: 'nope' })).error, /no table "nope"/);
    assert.match((await subject.call('describe_database', { table: 'orders' })).error, /"table" needs "schema"/);
    assert.match((await subject.call('describe_database', { connection: 'other' })).error, /No MySQL connection "other".*db-m1 \(m1, level 1\)/);
    assert.equal((await subject.call('database_health', { connection: 'db-m1' })).policy.level, 1);
    assert.match((await subject.call('explain_query', { sql: 'SELECT * FROM shop.orders' })).error, /this needs level 2 \(read\)/, 'a plan can leak values: EXPLAIN is level 2');
  } finally { await subject.close(); }
});

test('a connection at level 1 refuses run_read_query and says which level it needs', async () => {
  const subject = await fixture({ levels: { m1: 1 } });
  try {
    const refused = await subject.call('run_read_query', { sql: 'SELECT id FROM shop.orders' });
    assert.match(refused.error, /KUA answered 403 \(policy\).*level 1 \(structure\); this needs level 2 \(read\).*do not retry/);
    assert.ok(!subject.statements.some(sql => sql.includes('shop.orders')), 'nothing reached MySQL');
    assert.equal(subject.audit[0].action, 'MySQL query refused');
  } finally { await subject.close(); }
});

test('level 0 refuses even the structure', async () => {
  const subject = await fixture({ levels: { m1: 0 } });
  try {
    assert.match((await subject.call('describe_database')).error, /level 0 \(off\); this needs level 1/);
    assert.match((await subject.call('explain_query', { sql: 'SELECT 1' })).error, /this needs level 2/);
  } finally { await subject.close(); }
});

test('run_read_query at level 2: rows masked, limited on the server, with a notice', async () => {
  const subject = await fixture({ levels: { m1: 2 } });
  try {
    const answer = await subject.call('run_read_query', { sql: 'SELECT id, email, total FROM shop.customers', limit: 5 });
    assert.deepEqual(answer.rows, [[1, '[masked]', '120.50']]);
    assert.deepEqual(answer.masked, ['email']);
    assert.equal(answer.truncated, false);
    assert.match(answer.notice, /sent to your model provider/);
    assert.deepEqual((await subject.call('explain_query', { sql: 'SELECT * FROM shop.orders' })).plan, [{ id: 1, table: 'orders', type: 'ALL', rows: 120 }]);
    assert.ok(subject.statements.includes('SELECT id, email, total FROM shop.customers\nLIMIT 6'));
    assert.match((await subject.call('run_read_query', { sql: 'SELECT 1; DROP TABLE shop.customers' })).error, /KUA answered 400 \(invalid_query\): One statement/);
    assert.match((await subject.call('run_read_query', { sql: 'SELECT SLEEP(30)' })).error, /"SLEEP" is not allowed/);
    assert.equal(subject.audit.find(entry => entry.action === 'MySQL rows read').details.rows, 1);
  } finally { await subject.close(); }
});

test('the database tools leave the list while the Databases plugin is off', async () => {
  const subject = await fixture({ pluginOn: false });
  try {
    const { result } = await subject.mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.ok(!result.tools.some(tool => tool.name === 'run_read_query' || tool.name === 'list_database_connections'));
    assert.match((await subject.mcp.callTool('run_read_query', { sql: 'SELECT 1' })).content[0].text, /Databases plugin is turned off.*PLUGIN_DISABLED/);
  } finally { await subject.close(); }
  const on = await fixture();
  try {
    const { result } = await on.mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const read = result.tools.find(tool => tool.name === 'run_read_query');
    assert.deepEqual(read.annotations, { title: 'Run a read-only query', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  } finally { await on.close(); }
});

test('an agent proposes a change and reads its state; no tool applies it (#534)', async () => {
  const plans = new Map();
  const changes = {
    preview: async ({ profileId, sql, reason, actor }) => {
      const plan = { id: 'c1', profileId, sql, reason, requestedBy: actor, status: 'pending', expectedRows: 2 };
      plans.set(plan.id, plan);
      return plan;
    },
    get: id => { if (!plans.has(id)) throw Object.assign(new Error('No MySQL change'), { kind: 'not_found' }); return plans.get(id); },
    list: () => [...plans.values()],
    reject: id => plans.get(id),
  };
  const subject = await fixture({ levels: { m1: 3 }, changes });
  try {
    const plan = await subject.call('preview_database_change', { sql: 'UPDATE shop.orders SET total = 0 WHERE id < 3', reason: 'reset' });
    assert.deepEqual([plan.status, plan.requestedBy, plan.reason], ['pending', 'mcp', 'reset']);
    assert.match(plan.next, /approve or reject it in the KUA desktop app/);
    assert.equal((await subject.call('get_database_change', { planId: 'c1' })).status, 'pending');
    assert.match((await subject.call('get_database_change', {})).error, /"planId" is required/);
    const { result } = await subject.mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = result.tools.map(tool => tool.name);
    assert.ok(names.includes('preview_database_change') && names.includes('get_database_change'));
    assert.ok(!names.some(name => /apply_database|approve/.test(name)), 'there is no tool to apply or approve a change');
  } finally { await subject.close(); }
});

test('read_redis_value (#547): level 2, through the value route, masked by key and field name', async () => {
  const { readValue } = require('../redis/values');
  const app = express();
  app.use(express.json());
  app.get('/api/plugins/providers', (_req, res) => res.json({ providers: [{ id: 'mysql', active: true }] }));
  const levels = { r1: 1, r2: 2 };
  const session = fn => fn(
    async (command, key) => (command === 'TYPE' ? (key === 'user:1' ? 'hash' : 'none') : command === 'HLEN' ? 2 : command === 'PTTL' ? -1 : 'OK'),
    { engine: 'valkey' },
    async () => ['0', [Buffer.from('name'), Buffer.from('Ana'), Buffer.from('email'), Buffer.from('ana@example.cl')]],
  );
  app.use('/api/cloud/mysql', createMysqlRouter({
    resolveProfile: async id => ({ id, engine: 'redis', db: 0, host: 'cache', user: null, password: 'never-shown', tls: 'off', policy: policyOf(levels[id]), agentSchemas: null, maskColumns: [] }),
    listConnections: async () => Object.keys(levels).map(id => ({ id, name: `cache-${id}`, engine: 'redis', policy: policyOf(levels[id]) })),
    createClient: () => ({ engine: 'redis', session, valueSession: session }),
    redis: { value: readValue },
    audit: { log: () => {} },
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { createKuaMcp, httpRequest } = await import('./kuaMcp.mjs');
    const mcp = createKuaMcp({ request: httpRequest(`http://127.0.0.1:${server.address().port}`), version: '9.9.9' });
    const call = async args => {
      const result = await mcp.callTool('read_redis_value', args);
      const text = result.content.map(item => item.text).join('\n');
      return result.isError ? { error: text } : JSON.parse(text);
    };
    assert.match((await call({ connection: 'r1', key: 'user:1' })).error, /level 2/i);
    const value = await call({ connection: 'r2', key: 'user:1' });
    assert.deepEqual(value.items.map(item => [item.field, item.value]), [['name', 'Ana'], ['email', '[masked]']]);
    assert.ok(!JSON.stringify(value).includes('ana@example.cl'));
    assert.ok((await call({ connection: 'r2', key: 'gone' })).error);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('find_documents (#548): level 2, through the documents route, masked by field name, audited', async () => {
  const app = express();
  app.use(express.json());
  app.get('/api/plugins/providers', (_req, res) => res.json({ providers: [{ id: 'mysql', active: true }] }));
  const levels = { m1: 1, m2: 2 };
  const audited = [];
  const pipelines = [];
  const session = fn => fn({ readDocuments: async (db, collection, pipeline) => { pipelines.push(pipeline); return [{ name: 'Ana', password: 'hunter2' }]; } });
  app.use('/api/cloud/mysql', createMysqlRouter({
    resolveProfile: async id => ({ id, engine: 'mongo', host: 'mongo', user: 'r', password: 'never-shown', tls: 'off', policy: policyOf(levels[id]), agentSchemas: ['shop'], maskColumns: [] }),
    listConnections: async () => Object.keys(levels).map(id => ({ id, name: `mongo-${id}`, engine: 'mongo', policy: policyOf(levels[id]) })),
    createClient: () => ({ engine: 'mongo', session }),
    audit: { log: entry => audited.push(entry) },
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { createKuaMcp, httpRequest } = await import('./kuaMcp.mjs');
    const mcp = createKuaMcp({ request: httpRequest(`http://127.0.0.1:${server.address().port}`), version: '9.9.9' });
    const call = async args => {
      const result = await mcp.callTool('find_documents', args);
      const text = result.content.map(item => item.text).join('\n');
      return result.isError ? { error: text } : JSON.parse(text);
    };
    assert.match((await call({ connection: 'm1', database: 'shop', collection: 'customers' })).error, /level 2/i);
    const found = await call({ connection: 'm2', database: 'shop', collection: 'customers', filter: { city: 'Lima' }, limit: 5 });
    assert.deepEqual(found.documents, [{ name: 'Ana', password: '[masked]' }]);
    assert.deepEqual(pipelines[0], [{ $match: { city: 'Lima' } }, { $limit: 6 }]);
    assert.match((await call({ connection: 'm2', database: 'crm', collection: 'leads' })).error, /outside the databases/);
    assert.ok(audited.some(entry => JSON.stringify(entry).includes('MongoDB documents read')));
    assert.ok(audited.some(entry => JSON.stringify(entry).includes('MongoDB documents refused')));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('read_dynamodb_items (#550): level 2, through the items route, masked, with its cost, audited', async () => {
  const app = express();
  app.use(express.json());
  app.get('/api/plugins/providers', (_req, res) => res.json({ providers: [{ id: 'mysql', active: true }] }));
  const levels = { d1: 1, d2: 2 };
  const audited = [];
  const sent = [];
  const session = (fn, options) => fn(async (name, input) => {
    sent.push([name, options?.itemReads === true]);
    if (name === 'DescribeTable') return { Table: { BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' } } };
    return { Items: [{ pk: { S: 'user#1' }, email: { S: 'ana@example.cl' } }], Count: 1, ScannedCount: 1, ConsumedCapacity: { CapacityUnits: 0.5 } };
  }, { local: false });
  app.use('/api/cloud/mysql', createMysqlRouter({
    resolveProfile: async id => ({ id, engine: 'dynamodb', aws: { profile: 'p' }, policy: policyOf(levels[id]), maskColumns: [] }),
    listConnections: async () => Object.keys(levels).map(id => ({ id, name: `dynamo-${id}`, engine: 'dynamodb', policy: policyOf(levels[id]) })),
    createClient: () => ({ engine: 'dynamodb', session }),
    audit: { log: entry => audited.push(entry) },
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { createKuaMcp, httpRequest } = await import('./kuaMcp.mjs');
    const mcp = createKuaMcp({ request: httpRequest(`http://127.0.0.1:${server.address().port}`), version: '9.9.9' });
    const call = async args => {
      const result = await mcp.callTool('read_dynamodb_items', args);
      const text = result.content.map(item => item.text).join('\n');
      return result.isError ? { error: text } : JSON.parse(text);
    };
    assert.match((await call({ connection: 'd1', table: 'users', key: { pk: 'user#1' } })).error, /level 2/i);
    assert.equal(sent.length, 0);
    const read = await call({ connection: 'd2', table: 'users', keyCondition: '#pk = :pk', names: { '#pk': 'pk' }, values: { ':pk': 'user#1' } });
    assert.deepEqual([read.operation, read.items, read.cost.readUnits, read.cost.billing], ['query', [{ pk: 'user#1', email: '[masked]' }], 0.5, 'on-demand']);
    assert.ok(!JSON.stringify(read).includes('ana@example.cl'));
    assert.deepEqual(sent, [['DescribeTable', true], ['Query', true]]);
    assert.ok(audited.some(entry => JSON.stringify(entry).includes('DynamoDB items read') && JSON.stringify(entry).includes('readUnits')));
    assert.match((await call({ connection: 'd2', table: 'x' })).error, /table name/i);
    assert.ok(audited.some(entry => JSON.stringify(entry).includes('DynamoDB items refused')));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('read_firestore_documents (#550): level 2, through the documents route, masked, with its cost, audited', async () => {
  const app = express();
  app.use(express.json());
  app.get('/api/plugins/providers', (_req, res) => res.json({ providers: [{ id: 'mysql', active: true }] }));
  const levels = { f1: 1, f2: 2 };
  const audited = [];
  const sent = [];
  // A level-2 session as lib/firestore/client.js gives it: the call, its billing, the cost.
  const documentSession = async fn => {
    const cost = { reads: 0 };
    const call = async (name, input) => {
      sent.push(name);
      cost.reads += name === 'getDocument' ? 1 : 0;
      return { name: 'projects/p/databases/(default)/documents/users/u1', fields: { plan: { stringValue: 'pro' }, email: { stringValue: 'ana@example.cl' } }, input };
    };
    call.bill = reads => { cost.reads += reads; };
    const result = await fn(call);
    return { ...result, cost: { reads: cost.reads, usd: cost.reads * 3e-7 } };
  };
  app.use('/api/cloud/mysql', createMysqlRouter({
    resolveProfile: async id => ({ id, engine: 'firestore', gcp: { profile: 'g' }, policy: policyOf(levels[id]), maskColumns: [] }),
    listConnections: async () => Object.keys(levels).map(id => ({ id, name: `fs-${id}`, engine: 'firestore', policy: policyOf(levels[id]) })),
    createClient: () => ({ engine: 'firestore', documentSession }),
    audit: { log: entry => audited.push(entry) },
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const { createKuaMcp, httpRequest } = await import('./kuaMcp.mjs');
    const mcp = createKuaMcp({ request: httpRequest(`http://127.0.0.1:${server.address().port}`), version: '9.9.9' });
    const call = async args => {
      const result = await mcp.callTool('read_firestore_documents', args);
      const text = result.content.map(item => item.text).join('\n');
      return result.isError ? { error: text } : JSON.parse(text);
    };
    assert.match((await call({ connection: 'f1', path: 'users/u1' })).error, /level 2/i);
    assert.equal(sent.length, 0);
    const read = await call({ connection: 'f2', path: 'users/u1' });
    assert.deepEqual([read.operation, read.documents[0].fields, read.cost.reads], ['get', { plan: 'pro', email: '[masked]' }, 1]);
    assert.ok(!JSON.stringify(read).includes('ana@example.cl'));
    assert.deepEqual(sent, ['getDocument']);
    assert.ok(audited.some(entry => JSON.stringify(entry).includes('Firestore documents read') && JSON.stringify(entry).includes('"reads":1')));
    assert.match((await call({ connection: 'f2', path: 'users' })).error, /even number/i);
    assert.ok(audited.some(entry => JSON.stringify(entry).includes('Firestore documents refused')));
  } finally { await new Promise(resolve => server.close(resolve)); }
});
