'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createMysqlRouter, listMysqlConnections, listWorkloadTargets, resolveMysqlProfile } = require('./mysql');

async function serve(options) {
  const app = express();
  app.use(express.json());
  app.use('/api/cloud/mysql', createMysqlRouter({ audit: null, ...options }));
  const server = await new Promise(resolve => { const instance = app.listen(0, () => resolve(instance)); });
  const request = async (path, headers = {}, body) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/cloud/mysql${path}`, body === undefined ? { headers } : {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    });
    const text = await response.text();
    let answer = null;
    try { answer = JSON.parse(text); } catch { answer = text; }
    return { status: response.status, body: answer };
  };
  return { request, close: () => new Promise(resolve => server.close(resolve)) };
}

const profileOf = (extra = {}) => ({ host: 'db', user: 'kua_ro', password: 'never-shown', tls: 'verify', ca: null, policy: { level: 1, id: 'structure', production: false, writeApproval: 'kua-ui' }, ...extra });

test('profiles need a host and a user, keep TLS on by default and carry the agent policy', async () => {
  const store = keys => ({ getRawKeys: async id => (id === 'p1' ? keys : null) });
  await assert.rejects(resolveMysqlProfile('', store({})), { kind: 'invalid_profile' });
  await assert.rejects(resolveMysqlProfile('missing', store({})), { kind: 'not_found' });
  await assert.rejects(resolveMysqlProfile('p1', store({ MYSQL_HOST: 'db' })), /MYSQL_USER/);
  await assert.rejects(resolveMysqlProfile('p1', store({ MYSQL_HOST: 'db', MYSQL_USER: 'u', MYSQL_TLS: 'insecure' })), { kind: 'invalid_profile' });
  const profile = await resolveMysqlProfile('p1', store({ MYSQL_HOST: 'db', MYSQL_PORT: '3307', MYSQL_USER: 'kua_ro', MYSQL_PASSWORD: 'pw', MYSQL_AI_LEVEL: '1' }));
  assert.deepEqual(profile, {
    engine: 'mysql', host: 'db', socket: null, transport: null, database: null, port: 3307, user: 'kua_ro', password: 'pw', tls: 'verify', ca: null,
    policy: { level: 1, id: 'structure', production: false, writeApproval: 'kua-ui' }, agentSchemas: null, maskColumns: [], writer: null, allowDdl: false, workload: false,
  });
  const writable = await resolveMysqlProfile('p1', store({ MYSQL_HOST: 'db', MYSQL_USER: 'u', MYSQL_WRITE_USER: 'kua_rw', MYSQL_WRITE_PASSWORD: 'wp', MYSQL_ALLOW_DDL: 'true' }));
  assert.deepEqual([writable.writer, writable.allowDdl], [{ user: 'kua_rw', password: 'wp' }, true]);
  const limited = await resolveMysqlProfile('p1', store({ MYSQL_HOST: 'db', MYSQL_USER: 'u', MYSQL_AGENT_SCHEMAS: 'Shop, crm', MYSQL_MASK_COLUMNS: 'salario' }));
  assert.deepEqual([limited.agentSchemas, limited.maskColumns], [['shop', 'crm'], ['salario']]);
});

test('the overview is read with the profile, cached 30 s, read again on refresh, and never shows the password', async () => {
  let clock = 1_000_000;
  const reads = [];
  const subject = await serve({
    resolveProfile: async id => profileOf({ id }),
    createClient: profile => ({ session: profile.id }),
    overview: async session => { reads.push(session); return { server: { version: '8.4.3', engine: 'mysql' }, schemas: { available: true, items: [] }, tables: { available: true, items: [] } }; },
    now: () => clock,
  });
  try {
    const first = await subject.request('/overview', { 'X-Profile-Id': 'p1' });
    assert.equal(first.status, 200);
    assert.equal(first.body.server.version, '8.4.3');
    assert.equal(first.body.policy.level, 1);
    assert.ok(!JSON.stringify(first.body).includes('never-shown'));
    assert.equal((await subject.request('/overview', { 'X-Profile-Id': 'p1' })).body.cached, true);
    await subject.request('/overview?refresh=1', { 'X-Profile-Id': 'p1' });
    clock += 31_000;
    await subject.request('/overview', { 'X-Profile-Id': 'p1' });
    await subject.request('/overview', { 'X-Profile-Id': 'p2' });
    assert.deepEqual(reads, ['p1', 'p1', 'p1', 'p2']);
  } finally { await subject.close(); }
});

test('a cached answer carries the agent level stored now, not the one of the first read', async () => {
  let level = 1;
  const subject = await serve({
    resolveProfile: async () => profileOf({ policy: { level, id: level === 1 ? 'structure' : 'off', production: false, writeApproval: 'kua-ui' } }),
    createClient: () => ({ session: 's' }),
    overview: async () => ({ schemas: { available: true, items: [] }, tables: { available: true, items: [] } }),
  });
  try {
    assert.equal((await subject.request('/overview', { 'X-Profile-Id': 'p1' })).body.policy.level, 1);
    level = 0;
    const cached = (await subject.request('/overview', { 'X-Profile-Id': 'p1' })).body;
    assert.deepEqual([cached.cached, cached.policy.level], [true, 0]);
  } finally { await subject.close(); }
});

test('schemas are cached each on their own, and errors answer with their kind', async () => {
  const asked = [];
  const subject = await serve({
    resolveProfile: async () => profileOf(),
    createClient: () => ({ session: 's' }),
    schema: async (session, name) => {
      asked.push(name);
      if (name === 'mysql') throw Object.assign(new Error('Unknown or system schema'), { kind: 'invalid_schema' });
      return { schema: name, columns: { available: true, items: [] } };
    },
  });
  try {
    assert.equal((await subject.request('/schemas/shop', { 'X-Profile-Id': 'p1' })).body.schema, 'shop');
    assert.equal((await subject.request('/schemas/crm', { 'X-Profile-Id': 'p1' })).body.schema, 'crm');
    assert.equal((await subject.request('/schemas/shop', { 'X-Profile-Id': 'p1' })).body.cached, true);
    const refused = await subject.request('/schemas/mysql', { 'X-Profile-Id': 'p1' });
    assert.deepEqual([refused.status, refused.body.code], [400, 'invalid_schema']);
    assert.deepEqual(asked, ['shop', 'crm', 'mysql']);
  } finally { await subject.close(); }
});

test('testing a connection answers its version, or why it failed', async () => {
  const subject = await serve({
    resolveProfile: async id => {
      if (!id) throw Object.assign(new Error('X-Profile-Id header is required'), { kind: 'invalid_profile' });
      return profileOf({ id });
    },
    createClient: profile => ({
      testConnection: async () => {
        if (profile.id === 'bad') throw Object.assign(new Error('MySQL refused the user or password'), { kind: 'invalid_credentials' });
        if (profile.id === 'far') throw Object.assign(new Error('MySQL could not be reached'), { kind: 'unreachable' });
        return { version: '11.4.2-MariaDB', engine: 'mariadb' };
      },
    }),
  });
  try {
    const ok = await subject.request('/test', { 'X-Profile-Id': 'p1' });
    assert.deepEqual([ok.status, ok.body.engine, ok.body.tls, ok.body.policy.id], [200, 'mariadb', 'verify', 'structure']);
    assert.deepEqual([(await subject.request('/test', { 'X-Profile-Id': 'bad' })).status, (await subject.request('/test', { 'X-Profile-Id': 'far' })).status, (await subject.request('/test')).status], [401, 502, 400]);
  } finally { await subject.close(); }
});

const policyOf = level => ({ level, id: ['off', 'structure', 'read', 'request-writes'][level], production: false, writeApproval: 'kua-ui' });
const AGENT = { 'X-Profile-Id': 'p1', 'X-KUA-Actor': 'mcp' };

// A session that records each statement and answers like mysql2 would.
function fakeSession(answer = () => []) {
  const statements = [];
  const session = async fn => fn(async (sql, params, options = {}) => {
    statements.push({ sql, params, options });
    if (sql.startsWith('SELECT @@SESSION.sql_mode')) return [{ mode: 'NO_BACKSLASH_ESCAPES,STRICT_TRANS_TABLES' }];
    const rows = answer(sql);
    return rows;
  }, { version: '8.4.13', engine: 'mysql' });
  return { statements, session };
}

test('agents need the level of the connection; people in KUA do not', async () => {
  let level = 0;
  const subject = await serve({
    resolveProfile: async () => profileOf({ policy: policyOf(level) }),
    createClient: () => ({ session: 's', testConnection: async () => ({ version: '8.4', engine: 'mysql' }) }),
    overview: async () => ({ schemas: { available: true, items: [] } }),
    health: async () => ({}),
  });
  try {
    assert.equal((await subject.request('/overview', { 'X-Profile-Id': 'p1' })).status, 200, 'the UI reads at level 0');
    const off = await subject.request('/overview', AGENT);
    assert.equal(off.status, 403);
    assert.equal(off.body.code, 'policy');
    assert.equal(off.body.needed, 1);
    assert.match(off.body.error, /level 0 \(off\); this needs level 1 \(structure\).*KUA → Databases → the connection's Overview; do not retry/);
    assert.equal((await subject.request('/test', AGENT)).status, 403);
    level = 1;
    assert.equal((await subject.request('/health', AGENT)).status, 200);
    const query = await subject.request('/query', AGENT, { sql: 'SELECT 1' });
    assert.equal(query.status, 403, 'a connection at level 1 refuses run_read_query');
    assert.match(query.body.error, /needs level 2 \(read\)/);
  } finally { await subject.close(); }
});

test('EXPLAIN: a checked SELECT, explained as a table of steps, with a lexer-safe sql_mode', async () => {
  const fake = fakeSession(sql => (sql.startsWith('EXPLAIN') ? [{ id: 1, table: 'orders', type: 'ref', key: 'customer_id', rows: 3 }] : []));
  const logged = [];
  const subject = await serve({
    resolveProfile: async () => profileOf({ policy: policyOf(2) }),
    createClient: () => ({ session: fake.session }),
    audit: { log: entry => logged.push(entry) },
  });
  try {
    const answer = await subject.request('/explain', AGENT, { sql: 'SELECT * FROM shop.orders WHERE customer_id = 3' });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.plan, [{ id: 1, table: 'orders', type: 'ref', key: 'customer_id', rows: 3 }]);
    assert.equal(answer.body.policy.level, 2);
    assert.deepEqual(fake.statements.map(item => [item.sql, item.params]), [
      ['SELECT @@SESSION.sql_mode AS mode', undefined],
      ['SET SESSION sql_mode = ?', ['STRICT_TRANS_TABLES']],
      ['EXPLAIN FORMAT=TRADITIONAL SELECT * FROM shop.orders WHERE customer_id = 3', []],
    ]);
    assert.equal(logged[0].action, 'MySQL query explained');

    const refused = await subject.request('/explain', AGENT, { sql: 'SELECT SLEEP(5)' });
    assert.equal(refused.status, 400);
    assert.equal(refused.body.code, 'invalid_query');
    assert.equal(fake.statements.length, 3, 'a refused query never reaches MySQL');
    assert.deepEqual([logged[1].action, logged[1].level, logged[1].details.reason], ['MySQL query refused', 'warning', 'invalid_query']);
  } finally { await subject.close(); }
});

test('read query: level 2, a server-side row limit, masked columns and an audit entry', async () => {
  const fields = [{ name: 'id', orgName: 'id', orgTable: 'customers', db: 'shop' }, { name: 'email', orgName: 'email', orgTable: 'customers', db: 'shop' }];
  const fake = fakeSession(() => ({ rows: [[1, 'a@b.cl'], [2, 'c@d.cl'], [3, 'e@f.cl']], fields }));
  const logged = [];
  const subject = await serve({
    resolveProfile: async () => profileOf({ policy: policyOf(2), agentSchemas: null, maskColumns: [] }),
    createClient: () => ({ session: fake.session }),
    audit: { log: entry => logged.push(entry) },
  });
  try {
    const answer = await subject.request('/query', AGENT, { sql: 'SELECT id, email FROM shop.customers', limit: 2 });
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.rows, [[1, '[masked]'], [2, '[masked]']]);
    assert.equal(answer.body.truncated, 'rows');
    assert.deepEqual(answer.body.masked, ['email']);
    assert.equal(answer.body.policy.level, 2);
    const run = fake.statements[2];
    assert.equal(run.sql, 'SELECT id, email FROM shop.customers\nLIMIT 3');
    assert.deepEqual(run.params, []);
    assert.equal(run.options.rowsAsArray, true);
    assert.deepEqual(logged[0].details, { sql: 'SELECT id, email FROM shop.customers', statement: 'select', rows: 2, truncated: 'rows', masked: ['email'] });
    assert.ok(!JSON.stringify(logged).includes('a@b.cl'), 'values never reach the audit log');
  } finally { await subject.close(); }
});

test('connections are listed with their policy and without contacting a server', async () => {
  const store = {
    listProfiles: async () => [{ id: 'm1', name: 'shop', provider: 'mysql' }, { id: 'a1', name: 'aws', provider: 'aws' }, { id: 'm2', name: 'crm', provider: 'mysql' }],
    getRawKeys: async id => ({ m1: { MYSQL_AI_LEVEL: '2', MYSQL_ENVIRONMENT: 'production', MYSQL_PASSWORD: 'never-shown', MYSQL_AGENT_SCHEMAS: 'shop', DB_CLOUD_RESOURCE: 'arn:aws:rds:eu-west-1:123456789012:cluster:shop arn:aws:rds:eu-west-1:123456789012:db:shop-1' }, m2: {} }[id]),
  };
  const list = await listMysqlConnections(store);
  assert.deepEqual(list, [
    { id: 'm1', name: 'shop', engine: 'mysql', policy: { level: 2, id: 'read', production: true, writeApproval: 'kua-ui' }, agentSchemas: ['shop'], cloudResources: ['arn:aws:rds:eu-west-1:123456789012:cluster:shop', 'arn:aws:rds:eu-west-1:123456789012:db:shop-1'] },
    { id: 'm2', name: 'crm', engine: 'mysql', policy: policyOf(0) },
  ]);
  assert.ok(!JSON.stringify(list).includes('never-shown'));
});

test('security review (#533): no header skips the level, and no server message carries a value', async () => {
  let level = 1;
  const failing = { message: "MySQL request failed: XPATH syntax error: '~b@example.com'" };
  const subject = await serve({
    resolveProfile: async () => profileOf({ policy: policyOf(level), agentSchemas: ['shop'], maskColumns: [] }),
    createClient: () => ({
      session: async fn => fn(async (sql) => {
        if (sql.startsWith('SELECT @@SESSION')) return [{ mode: '' }];
        if (sql.startsWith('SET SESSION')) return [];
        if (sql.includes('SCHEMATA')) return [{ name: 'shop' }, { name: 'crm' }, { name: 'information_schema' }];
        if (sql.includes('EXTRACTVALUE')) throw Object.assign(new Error(failing.message), { kind: 'failed', mysqlCode: 'ER_UNKNOWN_ERROR' });
        if (sql.includes('nope')) throw Object.assign(new Error("MySQL request failed: Unknown column 'nope' in 'field list'"), { kind: 'failed', mysqlCode: 'ER_BAD_FIELD_ERROR' });
        return { rows: [[1]], fields: [{ name: 'n' }] };
      }, { version: '8.4', engine: 'mysql' }),
    }),
    audit: { log: entry => logged.push(entry) },
  });
  const logged = [];
  try {
    for (const path of ['/query', '/explain']) {
      const plain = await subject.request(path, { 'X-Profile-Id': 'p1' }, { sql: 'SELECT 1' });
      assert.equal(plain.status, 403, `${path} without the agent header is held to the level`);
    }
    level = 2;
    const leak = await subject.request('/query', { 'X-Profile-Id': 'p1' }, { sql: "SELECT EXTRACTVALUE(1, CONCAT(0x7e, (SELECT email FROM shop.customers LIMIT 1)))" });
    assert.equal(leak.status, 502);
    assert.match(leak.body.error, /ER_UNKNOWN_ERROR.*not shown/);
    assert.ok(!JSON.stringify(leak.body).includes('b@example.com'));
    assert.ok(!JSON.stringify(logged).includes('b@example.com'), 'nor in the audit log');
    assert.match((await subject.request('/query', {}, { sql: 'SELECT nope FROM shop.t' })).body.error, /Unknown column 'nope'/, 'messages made of the statement stay');

    const other = await subject.request('/query', {}, { sql: 'SELECT (SELECT email FROM crm.people LIMIT 1) AS x' });
    assert.equal(other.status, 403);
    assert.equal(other.body.code, 'schema_not_allowed');
    assert.match(other.body.error, /schema crm/);
    assert.equal((await subject.request('/query', {}, { sql: 'SELECT COUNT(*) AS n FROM shop.orders o WHERE o.id > 1' })).status, 200, 'aliases are not schemas');
  } finally { await subject.close(); }
});

test('changes: previewed over HTTP, rejected only by the user, never applied over HTTP (#534)', async () => {
  const levels = { p1: 3, p2: 2 };
  const plans = new Map();
  const calls = [];
  const changes = {
    preview: async ({ profileId, sql, actor }) => {
      calls.push(['preview', actor]);
      if (sql.startsWith('INSERT')) throw Object.assign(new Error("MySQL request failed: Duplicate entry 'ana@example.cl' for key 'by_email'"), { kind: 'failed', mysqlCode: 'ER_DUP_ENTRY' });
      const plan = { id: `c${plans.size + 1}`, profileId, status: 'pending', requestedBy: actor, sql };
      plans.set(plan.id, plan);
      return plan;
    },
    list: () => [...plans.values()],
    get: id => { if (!plans.has(id)) throw Object.assign(new Error('No MySQL change'), { kind: 'not_found' }); return plans.get(id); },
    reject: (id, { by }) => Object.assign(plans.get(id), { status: 'rejected', rejectedBy: by }),
    apply: () => { throw new Error('never over HTTP'); },
  };
  const subject = await serve({ resolveProfile: async id => profileOf({ policy: policyOf(levels[id] ?? 0) }), changes });
  try {
    const sql = 'UPDATE shop.orders SET total = 0 WHERE id = 1';
    const plan = (await subject.request('/changes', AGENT, { sql, reason: 'fix' })).body;
    assert.deepEqual([plan.status, plan.requestedBy], ['pending', 'mcp']);
    const unmarked = (await subject.request('/changes', { 'X-Profile-Id': 'p2' }, { sql })).body;
    assert.equal(unmarked.requestedBy, 'api', 'without the MCP header it is still a program, never "KUA"');

    for (const path of [`/changes/${plan.id}/apply`, `/changes/${plan.id}/approve`, `/changes/${plan.id}`]) {
      assert.equal((await subject.request(path, AGENT, { confirm: true })).status, 404, `${path} does not exist`);
    }
    assert.equal(plans.get(plan.id).status, 'pending', 'confirm: true from an agent applies nothing');
    assert.equal((await subject.request(`/changes/${plan.id}/reject`, AGENT, {})).status, 403, 'an agent cannot reject either');

    const leak = await subject.request('/changes', AGENT, { sql: "INSERT INTO shop.customers (email) VALUES ('x')" });
    assert.equal(leak.status, 502);
    assert.ok(!JSON.stringify(leak.body).includes('ana@example.cl'), 'a duplicate key message names a value: only its code is shown');

    assert.deepEqual((await subject.request('/changes', AGENT)).body.changes.map(item => item.id), [plan.id], 'an agent lists only plans of connections at level 3');
    assert.equal((await subject.request(`/changes/${unmarked.id}`, AGENT)).status, 403);
    assert.equal((await subject.request('/changes?status=pending', { 'X-Profile-Id': 'p1' })).body.changes.length, 1);
    assert.equal((await subject.request(`/changes/${plan.id}/reject`, { 'X-Profile-Id': 'p1' }, {})).body.rejectedBy, 'ui');
  } finally { await subject.close(); }
});

test('undo of a change: the desktop app asks for it; agents never see it (#539)', async () => {
  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const desktop = require('../lib/desktopGate').desktopGate;
  assert.ok(desktop.allows({ headers: { 'x-kua-desktop-token': TOKEN } }), 'this test owns the token');
  const applied = { id: 'a1', profileId: 'p1', status: 'applied', requestedBy: 'mcp', sql: 'DELETE FROM shop.orders WHERE id = 1', undo: { available: true, rows: 1 } };
  const undo = { id: 'u1', profileId: 'p1', status: 'pending', requestedBy: 'ui', revertOf: 'a1', sealed: true };
  const reverted = [];
  const changes = {
    list: () => [applied, undo],
    get: id => ({ a1: applied, u1: undo })[id] || (() => { throw Object.assign(new Error('No MySQL change'), { kind: 'not_found' }); })(),
    reveal: plan => (plan.sealed ? { ...plan, sql: "INSERT INTO shop.orders VALUES (1, 'old')" } : plan),
    revert: async id => { reverted.push(id); return undo; },
  };
  const subject = await serve({ resolveProfile: async () => profileOf({ policy: policyOf(3) }), changes });
  try {
    assert.deepEqual((await subject.request('/changes', AGENT)).body.changes.map(plan => plan.id), ['a1'], 'an agent does not list undos');
    assert.equal((await subject.request('/changes/u1', AGENT)).status, 404);
    assert.equal((await subject.request('/changes/a1/revert', AGENT, {})).status, 403, 'an agent cannot ask for an undo');
    const browser = await subject.request('/changes/a1/revert', { 'X-Profile-Id': 'p1' }, {});
    assert.deepEqual([browser.status, browser.body.code], [403, 'DESKTOP_REQUIRED']);
    assert.deepEqual(reverted, []);
    assert.equal((await subject.request('/changes/u1', {})).body.sql, undefined, 'without the desktop app the values stay sealed');
    const asked = await subject.request('/changes/a1/revert', { 'X-KUA-Desktop-Token': TOKEN }, {});
    assert.deepEqual([asked.status, asked.body.revertOf, asked.body.sql], [200, 'a1', "INSERT INTO shop.orders VALUES (1, 'old')"]);
    assert.equal((await subject.request('/changes/u1', { 'X-KUA-Desktop-Token': TOKEN })).body.sql, "INSERT INTO shop.orders VALUES (1, 'old')");
  } finally { await subject.close(); }
});

test('workload and advisor: level 1, an agent sees only its schemas, only the user records or forgets (#541)', async () => {
  const t0 = Date.UTC(2026, 11, 24, 10);
  const sample = (at, calls) => ({ takenAt: at, uptime: 100 + at / 1000, status: { questions: String(calls * 10), threads_connected: '3' }, variables: {}, server: { engine: 'mysql' } });
  const digests = ['shop', 'hr'].flatMap(schema => [0, 1].map(step => ({ takenAt: t0 + step * 300000, digest: `d-${schema}`, schema, text: `SELECT * FROM \`${schema}\`.\`t\` WHERE x = ?`, calls: 10 + step * 20, totalPs: 1e12 * (1 + step), rowsExamined: 1000 * (1 + step), rowsSent: 1 + step, noIndex: 10 + step * 20, tmpDisk: 0 })));
  const calls = [];
  const workload = {
    store: {
      read: () => ({ samples: [sample(t0, 1), sample(t0 + 300000, 3)], digests, tables: [] }),
      coverage: () => ({ since: t0, samples: 2 }),
      forget: id => calls.push(['forget', id]),
    },
    sampler: { lastError: () => null, sampleNow: async id => { calls.push(['sample', id]); return { ok: true }; } },
  };
  const facts = { server: { engine: 'mysql', version: '8.4' }, status: { uptime: '100' }, variables: { slow_query_log: 'ON', performance_schema: 'ON' }, indexes: { available: true, value: [] }, tables: { available: true, value: [] }, autoColumns: { available: true, value: [] }, indexUsage: { available: true, value: [] } };
  let level = 1;
  const subject = await serve({
    resolveProfile: async () => profileOf({ policy: policyOf(level), agentSchemas: ['shop'], workload: true }),
    workload, advisorFacts: async () => facts, now: () => t0 + 600000,
  });
  try {
    const seen = (await subject.request('/workload?hours=2', AGENT)).body;
    assert.equal(seen.recording, true);
    assert.deepEqual(seen.workload.digests.map(digest => digest.schema), ['shop'], 'an agent sees only the schemas it may use');
    assert.deepEqual((await subject.request('/workload', { 'X-Profile-Id': 'p1' })).body.workload.digests.map(digest => digest.schema).sort(), ['hr', 'shop'], 'the person sees all');
    const report = (await subject.request('/advisor', AGENT)).body;
    assert.ok(report.findings.some(item => item.id === 'full_scan_query'));
    assert.ok(!JSON.stringify(report.findings).includes('hr'));
    assert.equal((await subject.request('/workload/sample', AGENT, {})).status, 403);
    assert.equal((await subject.request('/workload/sample', { 'X-Profile-Id': 'p1' }, {})).body.ok, true);
    assert.deepEqual(calls, [['sample', 'p1']]);
    level = 0;
    assert.equal((await subject.request('/advisor', AGENT)).status, 403, 'level 0: nothing for agents');
  } finally { await subject.close(); }
});

test('advisor suggestions become requests only from the desktop app, and only as suggested (#541)', async () => {
  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const desktop = { 'X-Profile-Id': 'p1', 'X-KUA-Desktop-Token': TOKEN };
  const none = { available: true, value: [] };
  const facts = { server: { engine: 'mysql', version: '8.4.3' }, status: { uptime: '100' }, variables: { slow_query_log: 'OFF', performance_schema: 'ON' }, indexes: none, tables: none, autoColumns: none, indexUsage: none };
  const asked = [];
  const own = { id: 'own', profileId: 'p1', requestedBy: 'ui', status: 'pending' };
  const subject = await serve({
    resolveProfile: async () => profileOf({ policy: policyOf(3) }), advisorFacts: async () => facts,
    changes: { requestSuggestion: async body => { asked.push(body); return own; }, get: () => own, list: () => [own], cancelOrphans: () => 0 },
  });
  try {
    const sql = 'SET PERSIST slow_query_log = ON';
    const body = { finding: 'slow_log_off', sql, reason: 'Slow query log is off' };
    assert.deepEqual((await subject.request('/advisor', desktop)).body.findings[0].requestable, [sql]);
    assert.equal((await subject.request('/advisor/requests', { 'X-Profile-Id': 'p1' }, body)).body.code, 'DESKTOP_REQUIRED');
    assert.equal((await subject.request('/advisor/requests', { ...AGENT, 'X-KUA-Desktop-Token': TOKEN }, body)).status, 403);
    assert.equal((await subject.request('/advisor/requests', desktop, { ...body, sql: 'SET PERSIST slow_query_log = OFF' })).status, 400);
    assert.equal((await subject.request('/advisor/requests', desktop, { ...body, finding: 'heavy_query' })).status, 400);
    assert.deepEqual(asked, []);
    assert.equal((await subject.request('/advisor/requests', desktop, body)).status, 200);
    assert.deepEqual(asked, [{ profileId: 'p1', sql, reason: 'Slow query log is off' }]);
    assert.equal((await subject.request('/changes/own', AGENT)).status, 404, "agents do not see the person's own requests");
    assert.deepEqual((await subject.request('/changes', AGENT)).body.changes, []);
  } finally { await subject.close(); }
});

test('connect dialog (#544): tests typed keys without saving, keeps stored passwords, shows settings without them', async () => {
  const stored = { MYSQL_HOST: 'db', MYSQL_USER: 'kua_ro', MYSQL_PASSWORD: 'stored-pw', MYSQL_WRITE_USER: 'kua_rw', MYSQL_WRITE_PASSWORD: 'stored-wp', MYSQL_AI_LEVEL: '2', DB_ENGINE: 'mariadb', OTHER: 'x' };
  const opened = [];
  const subject = await serve({
    readKeys: async id => (id === 'p1' ? stored : null),
    createClient: profile => ({
      session: async fn => {
        opened.push(['read', profile.host, profile.socket, profile.password]);
        if (profile.password === 'wrong') throw Object.assign(new Error("Access denied for user 'kua_ro'"), { kind: 'invalid_credentials' });
        return fn(async sql => (sql === 'SHOW GRANTS' ? [{ 'Grants for kua_ro@%': 'GRANT PROCESS ON *.* TO `kua_ro`@`%`' }] : [{ ps: 1 }]), { version: '11.8.1-MariaDB', engine: 'mariadb' });
      },
      writeSession: async fn => { opened.push(['write', profile.writer.password]); return fn(null, { version: '11.8.1-MariaDB' }); },
    }),
  });
  try {
    const typed = await subject.request('/test', {}, { keys: { MYSQL_HOST: 'h', MYSQL_USER: 'u', MYSQL_PASSWORD: 'pw', MYSQL_TLS: 'off' } });
    assert.equal(typed.status, 200);
    assert.equal(typed.body.ok, true);
    assert.equal(typed.body.engine, 'mariadb');
    assert.equal(typed.body.performanceSchema, true);
    assert.deepEqual(typed.body.grants, ['GRANT PROCESS ON *.* TO `kua_ro`@`%`']);
    assert.equal(typed.body.writer, null);

    const socket = await subject.request('/test', {}, { keys: { MYSQL_SOCKET: '/run/mysqld/mysqld.sock', MYSQL_USER: 'u' } });
    assert.equal(socket.body.ok, true);
    assert.deepEqual(opened.at(-1), ['read', 'localhost', '/run/mysqld/mysqld.sock', '']);

    // Editing: a blank password keeps the stored one; the write user is tested too.
    const edit = await subject.request('/test', {}, { profileId: 'p1', keys: { MYSQL_HOST: 'db2', MYSQL_PASSWORD: '', MYSQL_WRITE_PASSWORD: '' } });
    assert.equal(edit.body.ok, true);
    assert.deepEqual(edit.body.writer, { ok: true, version: '11.8.1-MariaDB' });
    assert.deepEqual(opened.slice(-2), [['read', 'db2', null, 'stored-pw'], ['write', 'stored-wp']]);

    const denied = await subject.request('/test', {}, { keys: { MYSQL_HOST: 'h', MYSQL_USER: 'u', MYSQL_PASSWORD: 'wrong' } });
    assert.deepEqual([denied.status, denied.body.ok, denied.body.code], [200, false, 'invalid_credentials']);
    const incomplete = await subject.request('/test', {}, { keys: { MYSQL_USER: 'u' } });
    assert.deepEqual([incomplete.body.ok, incomplete.body.code], [false, 'invalid_profile']);
    assert.equal((await subject.request('/test', {}, { profileId: 'missing', keys: {} })).status, 404);

    const settings = await subject.request('/connection', { 'X-Profile-Id': 'p1' });
    assert.equal(settings.status, 200);
    assert.deepEqual(settings.body.settings, { DB_ENGINE: 'mariadb', MYSQL_HOST: 'db', MYSQL_USER: 'kua_ro', MYSQL_AI_LEVEL: '2', MYSQL_WRITE_USER: 'kua_rw' });
    assert.deepEqual(settings.body.stored, { MYSQL_PASSWORD: true, MYSQL_WRITE_PASSWORD: true, DB_SSH_PASSWORD: false, DB_SSH_PRIVATE_KEY: false, DB_SSH_PASSPHRASE: false, DB_PROXY_PASSWORD: false, DB_REDIS_SENTINEL_PASSWORD: false });
    assert.ok(!JSON.stringify(settings.body).includes('stored-'));
    assert.equal((await subject.request('/connection', { 'X-Profile-Id': 'missing' })).status, 404);

    // Agents never configure connections.
    assert.equal((await subject.request('/connection', { 'X-Profile-Id': 'p1', 'X-KUA-Actor': 'mcp' })).status, 403);
    assert.equal((await subject.request('/test', { 'X-KUA-Actor': 'mcp' }, { keys: { MYSQL_HOST: 'h', MYSQL_USER: 'u' } })).status, 403);
  } finally { await subject.close(); }
});

test('PostgreSQL connections (#546): their own reads, and MySQL-only features refused with a reason', async () => {
  const calls = [];
  const subject = await serve({
    resolveProfile: async id => profileOf({ id, engine: id === 'pg' ? 'postgres' : 'mysql', policy: { level: 3, id: 'request-writes', production: false, writeApproval: 'kua-ui' } }),
    createClient: profile => ({ engine: profile.engine, session: profile.engine }),
    overview: async () => { calls.push('mysql overview'); return { server: { engine: 'mysql' }, schemas: { available: true, items: [] }, tables: { available: true, items: [] } }; },
    postgres: {
      overview: async session => { calls.push(`pg overview ${session}`); return { server: { version: '17.2', engine: 'postgres' }, schemas: { available: true, items: [{ name: 'public' }] }, tables: { available: true, items: [] } }; },
      schema: async (session, name) => { calls.push(`pg schema ${name}`); return { schema: name, columns: { available: true, items: [] }, indexes: { available: true, items: [] }, foreignKeys: { available: true, items: [] } }; },
      health: async () => { calls.push('pg health'); return { server: { engine: 'postgres' }, status: { available: true } }; },
    },
    postgresAdvisor: {
      facts: async session => { calls.push(`pg advisor facts ${session}`); return { server: { engine: 'postgres', version: '17.2' }, settings: { log_min_duration_statement: '-1' }, database: {}, indexes: { available: true, value: [] }, tables: { available: true, value: [] }, sequences: { available: true, value: [] }, statements: { available: true, value: true } }; },
      evaluate: require('../lib/postgres/advisor').evaluatePostgresAdvisor,
    },
    changes: { preview: async input => ({ id: 'plan-pg', status: 'pending', engine: 'postgres', sql: input.sql }), list: () => [] },
  });
  try {
    const overview = await subject.request('/overview', { 'X-Profile-Id': 'pg' });
    assert.equal(overview.status, 200);
    assert.equal(overview.body.server.engine, 'postgres');
    assert.equal((await subject.request('/schemas/public', { 'X-Profile-Id': 'pg' })).status, 200);
    assert.equal((await subject.request('/health', { 'X-Profile-Id': 'pg' })).status, 200);
    await subject.request('/overview', { 'X-Profile-Id': 'my' });
    assert.deepEqual(calls, ['pg overview postgres', 'pg schema public', 'pg health', 'mysql overview']);

    // Agents request PostgreSQL changes through the same service (#546 stage 2, level 3).
    const requested = await subject.request('/changes', { 'X-Profile-Id': 'pg' }, { sql: 'DELETE FROM public.t WHERE id = 1' });
    assert.equal(requested.status, 200);
    assert.equal(requested.body.engine, 'postgres');
    // The advisor reads PostgreSQL's own facts and checks (#546 stage 2).
    const advisor = await subject.request('/advisor', { 'X-Profile-Id': 'pg' });
    assert.equal(advisor.status, 200);
    assert.deepEqual(advisor.body.findings.map(item => item.id), ['pg_slow_log_off']);
    assert.ok(calls.includes('pg advisor facts postgres'));
  } finally { await subject.close(); }
});

test('PostgreSQL profiles: engine from DB_ENGINE, and the workload sampler records them too (#546)', async () => {
  const keysById = {
    pg: { DB_ENGINE: 'postgres', MYSQL_HOST: 'db', MYSQL_USER: 'u', MYSQL_WORKLOAD: 'on' },
    my: { DB_ENGINE: 'mariadb', MYSQL_HOST: 'db', MYSQL_USER: 'u', MYSQL_WORKLOAD: 'on' },
  };
  const store = { getRawKeys: async id => keysById[id], listProfiles: async () => [{ id: 'pg', provider: 'mysql' }, { id: 'my', provider: 'mysql' }] };
  assert.equal((await resolveMysqlProfile('pg', store)).engine, 'postgres');
  assert.equal((await resolveMysqlProfile('my', store)).engine, 'mysql');
  assert.deepEqual(await listWorkloadTargets(store), ['pg', 'my']);
  assert.deepEqual((await listMysqlConnections(store)).map(connection => connection.engine), ['postgres', 'mysql']);
});

test('Redis connections (#547): metrics, key names and the advisor at level 1; SQL and rows refused, changes go to the shared service', async () => {
  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const calls = [];
  const subject = await serve({
    resolveProfile: async id => profileOf({ id, engine: 'redis', db: 0, user: null, policy: { level: id === 'off' ? 0 : 3, id: 'x', production: false, writeApproval: 'kua-ui' } }),
    createClient: profile => ({ engine: profile.engine, session: 'redis-session', consoleSession: async fn => fn(async command => { calls.push(`console ${command}`); return 'PONG'; }, { engine: 'redis' }, async () => null) }),
    redis: {
      overview: async session => { calls.push(`overview ${session}`); return { server: { engine: 'valkey', version: '8.0.1' }, keyspace: [{ db: 0, keys: 3 }] }; },
      schema: async (_session, name) => { calls.push(`keyspace ${name}`); return { schema: name, keys: [], prefixes: [] }; },
      health: async () => { calls.push('health'); return { status: {} }; },
      scan: async (_session, input) => { calls.push(`scan ${input.db} ${input.match} ${input.cursor} ${input.count}`); return { db: Number(input.db), match: input.match || '*', keys: [{ name: 'user:1', type: 'string', ttlMs: -1, bytes: 56 }], cursor: '0', done: true }; },
    },
    redisAdvisor: {
      facts: async session => { calls.push(`advisor ${session}`); return require('../lib/redis/advisor').evaluateRedisAdvisor.length && { overview: { server: { engine: 'redis', uptimeSeconds: 10 }, memory: { usedBytes: 1 }, clients: {}, stats: {}, persistence: {}, keyspace: [] }, health: { slowlog: { available: true, items: [] } }, sample: [] }; },
      evaluate: require('../lib/redis/advisor').evaluateRedisAdvisor,
    },
    // Redis requests go to the shared change service (#547, level 3).
    changes: { preview: async input => { calls.push(`preview ${input.sql}`); return { id: 'p1', engine: 'redis' }; }, list: () => [] },
  });
  try {
    const agent = { 'X-Profile-Id': 'r', 'X-KUA-Actor': 'mcp' };
    assert.equal((await subject.request('/overview', agent)).body.server.engine, 'valkey');
    assert.equal((await subject.request('/schemas/db0', agent)).status, 200);
    assert.equal((await subject.request('/health', agent)).status, 200);
    const keys = await subject.request('/keys?db=2&match=user:*&cursor=0&count=50', agent);
    assert.equal(keys.status, 200);
    assert.deepEqual(keys.body.keys.map(key => key.name), ['user:1']);
    assert.equal((await subject.request('/keys', { 'X-Profile-Id': 'off', 'X-KUA-Actor': 'mcp' })).status, 403, 'level 0 lists no key names');
    const advisor = await subject.request('/advisor', agent);
    assert.equal(advisor.status, 200);
    assert.ok(advisor.body.findings.some(item => item.id === 'redis_no_maxmemory'));
    assert.deepEqual(calls, ['overview redis-session', 'keyspace db0', 'health', 'scan 2 user:* 0 50', 'advisor redis-session']);

    const desktop = { 'X-Profile-Id': 'r', 'X-KUA-Desktop-Token': TOKEN };
    for (const [path, headers, body] of [
      ['/query', agent, { sql: 'GET user:1' }], ['/explain', agent, { sql: 'SELECT 1' }],
      ['/data/rows', desktop, { schema: 'db0', table: 'user:1' }], ['/data/sql/preview', desktop, { sql: 'DEL user:1' }],
    ]) {
      const refused = await subject.request(path, headers, body);
      assert.equal(refused.status, 400, path);
      assert.equal(refused.body.code, 'unsupported_engine', path);
      assert.match(refused.body.error, /not available for Redis connections yet/, path);
    }
    // The person's command editor (#624): reads run in the desktop app, writes are refused before anything is sent.
    const ping = await subject.request('/data/query', desktop, { sql: 'PING' });
    assert.equal(ping.status, 200);
    assert.deepEqual([ping.body.statement, ping.body.rows], ['PING', [['PONG']]]);
    assert.equal(calls.at(-1), 'console PING');
    const write = await subject.request('/data/query', desktop, { sql: 'SET user:1 x' });
    assert.deepEqual([write.status, write.body.code], [400, 'invalid_query']);
    assert.equal(calls.at(-1), 'console PING');
    assert.equal((await subject.request('/data/query', { 'X-Profile-Id': 'r' }, { sql: 'PING' })).body.code, 'DESKTOP_REQUIRED');
    assert.equal((await subject.request('/changes', agent, { sql: 'DEL user:1' })).body.engine, 'redis');
    assert.equal(calls.at(-1), 'preview DEL user:1');
    const mysqlKeys = await serve({ resolveProfile: async id => profileOf({ id, engine: 'mysql' }), createClient: () => ({ engine: 'mysql' }) });
    try { assert.equal((await mysqlKeys.request('/keys', { 'X-Profile-Id': 'm' })).body.code, 'unsupported_engine'); } finally { await mysqlKeys.close(); }
  } finally { await subject.close(); }
});

test('SQLite files (#549): a path on this computer, level 1 and 2 reads of the real file, viewer and SQL editor read-only', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-sqlite-route-'));
  const file = path.join(dir, 'app.db');
  const db = new Database(file);
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT); INSERT INTO users (email) VALUES ('ana@example.com');");
  db.close();
  const base = { DB_ENGINE: 'sqlite', DB_SQLITE_PATH: file, MYSQL_AI_LEVEL: '3' };
  const resolve = keys => resolveMysqlProfile('s', { getRawKeys: async () => keys });
  const profile = await resolve(base);
  assert.deepEqual([profile.engine, profile.file, profile.policy.level, profile.user, profile.transport, profile.writer], ['sqlite', file, 3, null, null, null]);
  await assert.rejects(resolve({ DB_ENGINE: 'sqlite' }), { kind: 'invalid_profile' });
  await assert.rejects(resolve({ ...base, DB_TRANSPORT: 'ssh' }), { kind: 'invalid_profile' });
  assert.deepEqual(await listWorkloadTargets({ listProfiles: async () => [{ id: 's', provider: 'mysql' }], getRawKeys: async () => ({ ...base, MYSQL_WORKLOAD: 'true' }) }), []);

  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const subject = await serve({ resolveProfile: id => resolve(id === 'off' ? { ...base, MYSQL_AI_LEVEL: '0' } : base) });
  try {
    const agent = { 'X-Profile-Id': 's', 'X-KUA-Actor': 'mcp' };
    const tested = await subject.request('/test', {}, { keys: base });
    assert.equal(tested.body.ok, true, JSON.stringify(tested.body));
    assert.deepEqual([tested.body.engine, tested.body.grants], ['sqlite', ['read-only app.db']]);
    const overview = await subject.request('/overview', agent);
    assert.deepEqual([overview.status, overview.body.server.engine, overview.body.policy.level], [200, 'sqlite', 3]);
    assert.deepEqual(overview.body.tables.items.map(table => table.name), ['users']);
    assert.equal((await subject.request('/schemas/main', agent)).body.columns.items.length, 2);
    assert.equal((await subject.request('/health', agent)).body.status.journalMode, 'delete');
    const advisor = await subject.request('/advisor', agent);
    assert.equal(advisor.status, 200);
    assert.ok(advisor.body.passed.includes('sqlite_no_primary_key'));
    assert.equal((await subject.request('/overview', { 'X-Profile-Id': 'off', 'X-KUA-Actor': 'mcp' })).status, 403);
    // Level 2 (#549): one statement that reads, masked; anything else is refused by the reader.
    const read2 = await subject.request('/query', agent, { sql: 'SELECT id, email FROM users' });
    assert.deepEqual([read2.status, read2.body.rows, read2.body.masked], [200, [[1, '[masked]']], ['email']]);
    assert.equal((await subject.request('/query', agent, { sql: 'DELETE FROM users' })).body.code, 'invalid_query');
    assert.equal((await subject.request('/explain', agent, { sql: 'SELECT * FROM users WHERE id = 1' })).status, 200);
    // The person, in the desktop app: rows and SQL that reads; changes wait for a later step.
    const desktop = { 'X-Profile-Id': 's', 'X-KUA-Desktop-Token': TOKEN };
    const rows = await subject.request('/data/rows', desktop, { schema: 'main', table: 'users' });
    assert.deepEqual([rows.status, rows.body.rows, rows.body.editable], [200, [[1, 'ana@example.com']], false]);
    const read = await subject.request('/data/query', desktop, { sql: 'SELECT count(*) AS n FROM users' });
    assert.deepEqual(read.body.rows, [[1]]);
    assert.equal((await subject.request('/data/query', desktop, { sql: 'DELETE FROM users' })).body.code, 'invalid_query');
    // Changes wait until the person allows them on this connection.
    assert.equal((await subject.request('/data/sql/preview', desktop, { sql: "UPDATE users SET email = 'x' WHERE id = 1" })).body.code, 'no_writer');
    assert.equal((await subject.request('/data/edits/preview', desktop, { schema: 'main', table: 'users', edits: [] })).body.code, 'no_writer');
  } finally { await subject.close(); }
  // Nothing KUA did wrote to the file.
  assert.deepEqual(new Database(file, { readonly: true }).prepare('SELECT email FROM users').pluck().all(), ['ana@example.com']);
});

test('SQLite changes (#549): allowed per connection, reviewed, applied with a copy of the file first, and undone', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-sqlite-write-'));
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-sqlite-data-'));
  const previousDataDir = process.env.KUA_DATA_DIR;
  process.env.KUA_DATA_DIR = dataDir;
  const file = path.join(dir, 'shop.db');
  const db = new Database(file);
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY, email TEXT, visits INTEGER); INSERT INTO users (email, visits) VALUES ('ana@example.com', 1), ('bea@example.com', 2), ('cai@example.com', 3);");
  db.close();
  const rows = () => { const read = new Database(file, { readonly: true }); try { return read.prepare('SELECT id, email, visits FROM users ORDER BY id').raw().all(); } finally { read.close(); } };
  const keys = { DB_ENGINE: 'sqlite', DB_SQLITE_PATH: file, DB_SQLITE_WRITES: 'true' };
  const profile = await resolveMysqlProfile('s', { getRawKeys: async () => keys });
  assert.deepEqual(profile.writer, { user: 'KUA' });
  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const subject = await serve({ resolveProfile: async () => resolveMysqlProfile('s', { getRawKeys: async () => keys }) });
  const desktop = { 'X-Profile-Id': 's', 'X-KUA-Desktop-Token': TOKEN };
  try {
    const page = await subject.request('/data/rows', desktop, { schema: 'main', table: 'users' });
    assert.deepEqual([page.body.editable, page.body.engine], [true, 'sqlite']);

    // The SQL editor: the preview rolls back, apply copies the file and commits, undo puts it back.
    const sql = 'UPDATE users SET visits = visits + 10 WHERE id <= 2';
    const preview = await subject.request('/data/sql/preview', desktop, { sql });
    assert.equal(preview.status, 200, JSON.stringify(preview.body));
    assert.deepEqual([preview.body.rows, preview.body.undo], [2, true]);
    assert.deepEqual(rows().map(row => row[2]), [1, 2, 3], 'the preview changed nothing');
    const applied = await subject.request('/data/sql/apply', desktop, { sql, expect: 2 });
    assert.equal(applied.status, 200, JSON.stringify(applied.body));
    assert.deepEqual(rows().map(row => row[2]), [11, 12, 3]);
    assert.ok(applied.body.backup.startsWith(path.join(dataDir, 'sqlite-backups')));
    const copy = new Database(applied.body.backup, { readonly: true });
    assert.deepEqual(copy.prepare('SELECT visits FROM users ORDER BY id').pluck().all(), [1, 2, 3], 'the copy is the file before the change');
    copy.close();
    assert.equal((await subject.request('/data/edits/undo', desktop, { undoId: applied.body.undoId })).status, 200);
    assert.deepEqual(rows().map(row => row[2]), [1, 2, 3]);

    // An insert gives back its key with RETURNING, so it can be undone too.
    const inserted = await subject.request('/data/sql/apply', desktop, { sql: "INSERT INTO users (email, visits) VALUES ('dan@example.com', 4)", expect: 1 });
    assert.equal(inserted.status, 200, JSON.stringify(inserted.body));
    assert.equal(rows().length, 4);
    assert.equal((await subject.request('/data/edits/undo', desktop, { undoId: inserted.body.undoId })).status, 200);
    assert.equal(rows().length, 3);

    // The data viewer: an edit checks the row still holds what the person saw.
    const edited = await subject.request('/data/edits/apply', desktop, { schema: 'main', table: 'users', edits: [{ op: 'update', key: { id: '3' }, set: { email: 'c@example.com' }, original: { email: 'cai@example.com' } }] });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.equal(rows()[2][1], 'c@example.com');
    const stale = await subject.request('/data/edits/apply', desktop, { schema: 'main', table: 'users', edits: [{ op: 'update', key: { id: '3' }, set: { email: 'x' }, original: { email: 'cai@example.com' } }] });
    assert.equal(stale.body.code, 'row_changed');
    assert.equal(rows()[2][1], 'c@example.com');
    const removed = await subject.request('/data/edits/apply', desktop, { schema: 'main', table: 'users', edits: [{ op: 'delete', key: { id: '1' }, original: { email: 'ana@example.com', visits: '1' } }] });
    assert.equal(removed.status, 200, JSON.stringify(removed.body));
    assert.equal((await subject.request('/data/edits/undo', desktop, { undoId: removed.body.undoId })).status, 200);
    assert.deepEqual(rows()[0], [1, 'ana@example.com', 1]);

    // Refused before anything runs: other databases, settings, upserts, files.
    for (const bad of [
      "ATTACH DATABASE '/tmp/x.db' AS x",
      'PRAGMA journal_mode = DELETE',
      "INSERT OR REPLACE INTO users (id, email) VALUES (1, 'x')",
      "INSERT INTO users (id, email) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET email = 'y'",
      "UPDATE users SET email = readfile('/etc/passwd') WHERE id = 1",
      'DELETE FROM users WHERE id = 1; DROP TABLE users',
      'DROP TABLE users',
    ]) assert.equal((await subject.request('/data/sql/preview', desktop, { sql: bad })).body.code, 'invalid_query', bad);
    // Agents take level 3 on SQLite files (#549): their requests wait for the person under Requests.
    assert.equal((await resolveMysqlProfile('s', { getRawKeys: async () => ({ ...keys, MYSQL_AI_LEVEL: '3' }) })).policy.level, 3);
    assert.equal(rows().length, 3);
    // Copies: at most five of each file are kept.
    const kept = fs.readdirSync(path.join(dataDir, 'sqlite-backups'));
    assert.ok(kept.length >= 1 && kept.length <= 5, String(kept.length));
  } finally {
    await subject.close();
    if (previousDataDir === undefined) delete process.env.KUA_DATA_DIR; else process.env.KUA_DATA_DIR = previousDataDir;
  }
});

test('ElastiCache and MemoryDB IAM sign-in (#551): the cache name and kind, an IAM user, TLS, no Sentinel', async () => {
  const resolve = keys => resolveMysqlProfile('e', { getRawKeys: async () => keys });
  const base = { DB_ENGINE: 'redis', MYSQL_HOST: 'master.orders.abc.use1.cache.amazonaws.com', MYSQL_USER: 'kua-reader', DB_AUTH: 'aws-iam', DB_AWS_PROFILE: 'aws-1', DB_AWS_REGION: 'us-east-1', DB_CACHE_NAME: 'orders' };
  assert.deepEqual((await resolve(base)).iam, { provider: 'aws', profile: 'aws-1', region: 'us-east-1', cacheName: 'orders', cacheKind: 'elasticache' });
  assert.equal((await resolve({ ...base, DB_CACHE_KIND: 'serverless', DB_REDIS_MODE: 'cluster' })).iam.cacheKind, 'serverless');
  assert.equal((await resolve({ ...base, DB_CACHE_KIND: 'memorydb', DB_REDIS_MODE: 'cluster' })).cluster.seeds.length, 1);
  for (const bad of [{ DB_CACHE_NAME: '' }, { DB_CACHE_NAME: 'bad name' }, { DB_CACHE_KIND: 'redis' }, { MYSQL_USER: '' }, { MYSQL_TLS: 'off' }, { DB_AUTH: 'gcp-iam', DB_GCP_PROFILE: 'g' }, { DB_REDIS_MODE: 'sentinel', DB_REDIS_MASTER: 'm' }, { DB_AWS_PROFILE: '' }]) {
    await assert.rejects(resolve({ ...base, ...bad }), { kind: 'invalid_profile' }, JSON.stringify(bad));
  }
  await assert.rejects(resolve({ ...base, DB_ENGINE: 'mongo' }), { kind: 'invalid_profile' }, 'MongoDB has no IAM sign-in in KUA');
});

test('RDS IAM sign-in and import from AWS (#551): a token instead of a password, TLS required, the dialog lists databases', async () => {
  const resolve = keys => resolveMysqlProfile('r', { getRawKeys: async () => keys });
  const base = { DB_ENGINE: 'postgres', MYSQL_HOST: 'shop.cluster-x.eu-west-1.rds.amazonaws.com', MYSQL_USER: 'kua_ro', DB_AUTH: 'aws-iam', DB_AWS_PROFILE: 'aws-1' };
  assert.deepEqual((await resolve(base)).iam, { provider: 'aws', profile: 'aws-1', region: null });
  assert.deepEqual((await resolve({ ...base, DB_ENGINE: 'mariadb', DB_AWS_REGION: 'eu-west-1' })).iam, { provider: 'aws', profile: 'aws-1', region: 'eu-west-1' });
  assert.equal((await resolve({ ...base, DB_AUTH: 'password' })).iam, undefined);
  // Amazon's RDS bundle verifies RDS/Aurora/DocumentDB hosts unless the connection brings its own CA.
  const bundled = await resolve(base);
  assert.equal(bundled.caSource, 'aws');
  assert.ok((bundled.ca.match(/BEGIN CERTIFICATE/g) || []).length > 100);
  assert.equal((await resolve({ ...base, MYSQL_CA_PEM: 'own' })).ca, 'own');
  assert.equal((await resolve({ ...base, MYSQL_HOST: 'db.internal.lan', DB_AUTH: 'password' })).ca, null);
  assert.equal((await resolve({ ...base, MYSQL_HOST: 'shop.x.cn-north-1.rds.amazonaws.com.cn' })).caSource, undefined);
  assert.equal((await resolve({ ...base, DB_AUTH: 'password', MYSQL_TLS: 'off' })).ca, null);
  // SSM (#551): the same AWS profile starts the port-forwarding session; the host stays the RDS name.
  const ssm = await resolve({ ...base, DB_TRANSPORT: 'ssm', DB_SSM_TARGET: 'i-0123456789abcdef0' });
  assert.deepEqual(ssm.transport, { kind: 'ssm', target: 'i-0123456789abcdef0', profile: 'aws-1', region: null });
  assert.equal(ssm.host, base.MYSQL_HOST);
  await assert.rejects(resolve({ ...base, DB_TRANSPORT: 'ssm', DB_SSM_TARGET: 'bastion' }), { kind: 'invalid_profile' });
  // Cloud SQL IAM (gcp-iam): the GCP profile's account signs in.
  const cloudSql = { DB_ENGINE: 'postgres', MYSQL_HOST: '34.1.2.3', MYSQL_USER: 'kua@acme.iam', MYSQL_TLS: 'verify-ca', MYSQL_CA_PEM: 'CA', DB_AUTH: 'gcp-iam', DB_GCP_PROFILE: 'local:dev' };
  assert.deepEqual((await resolve(cloudSql)).iam, { provider: 'gcp', profile: 'local:dev' });
  await assert.rejects(resolve({ ...cloudSql, DB_GCP_PROFILE: '' }), { kind: 'invalid_profile' });
  // Through the Auth Proxy: no host needed, plain local link, and the proxy signs in with IAM.
  const proxied = await resolve({ DB_ENGINE: 'postgres', MYSQL_USER: 'kua@acme.iam', MYSQL_TLS: 'verify', MYSQL_CA_PEM: 'CA', DB_TRANSPORT: 'cloudsql-proxy', DB_CLOUDSQL_INSTANCE: 'acme-prod:europe-west1:shop', DB_GCP_PROFILE: 'local:dev', DB_AUTH: 'gcp-iam' });
  assert.deepEqual([proxied.host, proxied.tls, proxied.ca, proxied.iam, proxied.transport.autoIam], ['acme-prod:europe-west1:shop', 'off', null, undefined, true]);
  await assert.rejects(resolve({ DB_ENGINE: 'postgres', MYSQL_USER: 'u', DB_TRANSPORT: 'cloudsql-proxy', DB_CLOUDSQL_INSTANCE: 'acme-prod:europe-west1:shop', DB_GCP_PROFILE: 'p', DB_AUTH: 'aws-iam', DB_AWS_PROFILE: 'a' }), { kind: 'invalid_profile' });
  await assert.rejects(resolve({ DB_ENGINE: 'redis', DB_TRANSPORT: 'cloudsql-proxy', DB_CLOUDSQL_INSTANCE: 'acme-prod:europe-west1:shop', DB_GCP_PROFILE: 'p' }), { kind: 'invalid_profile' });
  for (const bad of [{ MYSQL_TLS: 'off' }, { DB_AWS_PROFILE: '' }, { DB_ENGINE: 'redis' }, { DB_AUTH: 'kerberos' }, { MYSQL_SOCKET: '/run/mysqld.sock' }]) {
    await assert.rejects(resolve({ ...base, ...bad }), { kind: 'invalid_profile' }, JSON.stringify(bad));
  }

  const asked = [];
  const subject = await serve({
    resolveProfile: async () => { throw new Error('no profile is read to import'); },
    listCloudDatabases: async input => { asked.push(input); return { region: 'eu-west-1', items: [{ kind: 'cluster', id: 'shop', engine: 'postgres' }], truncated: false }; },
    listGcpCloudSql: async input => { asked.push(input); return { project: 'acme', items: [{ kind: 'instance', id: 'shop', engine: 'postgres' }] }; },
    listCaches: { aws: async input => { asked.push({ caches: 'aws', ...input }); return { region: 'eu-west-1', items: [] }; }, gcp: async input => { asked.push({ caches: 'gcp', ...input }); return { project: 'acme', items: [] }; } },
  });
  try {
    const listed = await subject.request('/import/aws?profile=aws-1&region=eu-west-1', {});
    assert.equal(listed.status, 200);
    assert.equal(listed.body.items[0].id, 'shop');
    assert.deepEqual(asked, [{ profile: 'aws-1', region: 'eu-west-1' }]);
    assert.equal((await subject.request('/import/aws?profile=aws-1', { 'X-KUA-Actor': 'mcp' })).status, 403);
    assert.equal(asked.length, 1);
    assert.equal((await subject.request('/import/gcp?profile=local:dev&project=acme', {})).body.project, 'acme');
    assert.deepEqual(asked[1], { profile: 'local:dev', project: 'acme' });
    assert.equal((await subject.request('/import/gcp?profile=local:dev', { 'X-KUA-Actor': 'mcp' })).status, 403);
    // ?what=caches lists the managed caches instead.
    await subject.request('/import/aws?profile=aws-1&what=caches', {});
    await subject.request('/import/gcp?profile=local:dev&what=caches', {});
    assert.deepEqual(asked.slice(-2), [{ caches: 'aws', profile: 'aws-1', region: null }, { caches: 'gcp', profile: 'local:dev', project: null }]);
  } finally { await subject.close(); }
});

test('DynamoDB connections (#550): an AWS profile and region, level 1 reads, level 2 items with their cost, a write profile for level 3, SQL refused', async () => {
  const resolve = keys => resolveMysqlProfile('d', { getRawKeys: async () => keys });
  const base = { DB_ENGINE: 'dynamodb', DB_AWS_PROFILE: 'aws-1', DB_AWS_REGION: 'eu-west-1', MYSQL_AI_LEVEL: '3' };
  const profile = await resolve(base);
  assert.deepEqual([profile.engine, profile.aws, profile.policy.level, profile.writer], ['dynamodb', { profile: 'aws-1', region: 'eu-west-1', endpoint: null }, 3, null]);
  // Level 3 (#550): approved changes run with the write profile the person chose.
  assert.deepEqual((await resolve({ ...base, DB_DYNAMODB_WRITE_PROFILE: 'aws-rw' })).writer, { user: 'aws-rw', awsProfile: 'aws-rw' });
  assert.equal((await resolve({ ...base, DB_DYNAMODB_ENDPOINT: 'http://localhost:8000' })).aws.endpoint, 'http://localhost:8000');
  for (const bad of [{ DB_AWS_PROFILE: '' }, { DB_AWS_REGION: 'moon-1' }, { DB_DYNAMODB_ENDPOINT: 'https://collector.example.com' }, { DB_TRANSPORT: 'ssh' }]) {
    await assert.rejects(resolve({ ...base, ...bad }), { kind: 'invalid_profile' }, JSON.stringify(bad));
  }
  assert.deepEqual(await listWorkloadTargets({ listProfiles: async () => [{ id: 'd', provider: 'mysql' }], getRawKeys: async () => ({ ...base, MYSQL_WORKLOAD: 'true' }) }), []);

  const calls = [];
  const subject = await serve({
    resolveProfile: async id => profileOf({ id, engine: 'dynamodb', aws: { profile: 'aws-1' }, maskColumns: [], policy: { level: { off: 0, two: 2 }[id] ?? 1, id: 'structure', production: false, writeApproval: 'kua-ui' } }),
    createClient: profile => ({ engine: profile.engine, session: profile.id === 'two'
      ? (fn, options) => fn(async name => (name === 'DescribeTable' ? { Table: { BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' } } } : { Item: { pk: { S: 'o1' }, email: { S: 'ana@example.com' } }, ConsumedCapacity: { CapacityUnits: 0.5 }, itemReads: options?.itemReads }), { local: false })
      : 'dynamo-session',
    // The person's PartiQL editor (#625): DescribeTable, then ExecuteStatement.
    consoleSession: fn => fn(async (name, input) => {
      calls.push(`console ${name}${input.Statement ? ` ${input.Statement}` : ''}`);
      return name === 'DescribeTable'
        ? { Table: { TableName: 'orders', ItemCount: 10, TableSizeBytes: 8192, BillingModeSummary: { BillingMode: 'PAY_PER_REQUEST' }, KeySchema: [{ AttributeName: 'pk', KeyType: 'HASH' }], AttributeDefinitions: [{ AttributeName: 'pk', AttributeType: 'S' }] } }
        : { Items: [{ pk: { S: 'o1' }, total: { N: '5' } }], ConsumedCapacity: { CapacityUnits: 0.5 } };
    }, { engine: 'dynamodb', local: false }) }),
    dynamodb: {
      overview: async session => { calls.push(`overview ${session}`); return { server: { engine: 'dynamodb', region: 'eu-west-1' }, tables: { available: true, items: [{ name: 'orders' }] } }; },
      schema: async (_session, name) => { calls.push(`table ${name}`); return { schema: name, table: { name } }; },
      health: async () => { calls.push('health'); return { limits: { available: true } }; },
    },
    dynamoAdvisor: {
      facts: async session => { calls.push(`advisor ${session}`); return { overview: { server: { region: 'eu-west-1' }, tables: { items: [] } }, health: { limits: { available: false, reason: 'forbidden' } } }; },
      evaluate: require('../lib/dynamodb/advisor').evaluateDynamoAdvisor,
    },
  });
  try {
    const agent = { 'X-Profile-Id': 'd', 'X-KUA-Actor': 'mcp' };
    assert.equal((await subject.request('/overview', agent)).body.tables.items[0].name, 'orders');
    assert.equal((await subject.request('/schemas/orders', agent)).body.table.name, 'orders');
    assert.equal((await subject.request('/health', agent)).status, 200);
    const advisor = await subject.request('/advisor', agent);
    assert.deepEqual(advisor.body.sources.map(source => source.id), ['metrics', 'limits']);
    assert.deepEqual(calls, ['overview dynamo-session', 'table orders', 'health', 'advisor dynamo-session']);
    assert.equal((await subject.request('/overview', { 'X-Profile-Id': 'off', 'X-KUA-Actor': 'mcp' })).status, 403);
    assert.ok([400, 403].includes((await subject.request('/query', agent, { sql: 'SELECT 1' })).status));
    // Items (level 2): refused at level 1, read at level 2 with the cost; only DynamoDB has them.
    assert.equal((await subject.request('/items', agent, { table: 'orders', key: { pk: 'o1' } })).status, 403);
    const items = await subject.request('/items', { 'X-Profile-Id': 'two', 'X-KUA-Actor': 'mcp' }, { table: 'orders', key: { pk: 'o1' } });
    assert.deepEqual([items.status, items.body.items, items.body.cost.readUnits, items.body.cost.billing], [200, [{ pk: 'o1', email: '[masked]' }], 0.5, 'on-demand']);

    // The person's PartiQL editor (#625), in the desktop app: a query runs, a scan waits, writes never reach AWS.
    const TOKEN = 'route-test-desktop-token-0123456789abcdef';
    require('../lib/desktopGate').desktopGate.setToken(TOKEN);
    const desktop = { 'X-Profile-Id': 'd', 'X-KUA-Desktop-Token': TOKEN };
    const read = await subject.request('/data/query', desktop, { sql: "SELECT * FROM orders WHERE pk = 'o1'" });
    assert.deepEqual([read.status, read.body.operation, read.body.rows, read.body.cost.readUnits], [200, 'query', [['o1', 5]], 0.5]);
    assert.equal(calls.at(-1), "console ExecuteStatement SELECT * FROM orders WHERE pk = 'o1'");
    const scan = await subject.request('/data/query', desktop, { sql: 'SELECT * FROM orders' });
    assert.deepEqual([scan.body.confirm, calls.at(-1)], ['scan', 'console DescribeTable']);
    const before = calls.length;
    assert.equal((await subject.request('/data/query', desktop, { sql: "DELETE FROM orders WHERE pk = 'o1'" })).body.code, 'invalid_query');
    assert.equal(calls.length, before, 'nothing sent');
    assert.equal((await subject.request('/data/query', { 'X-Profile-Id': 'd' }, { sql: 'SELECT * FROM orders' })).body.code, 'DESKTOP_REQUIRED');
  } finally { await subject.close(); }
});

test('MongoDB connections (#548): level 1 reads go to lib/mongo, level 2 reads documents, level 3 requests changes, SQL refused', async () => {
  const resolve = keys => resolveMysqlProfile('m', { getRawKeys: async () => keys });
  const base = { DB_ENGINE: 'mongo', MYSQL_HOST: 'db1.lan', MYSQL_USER: 'kua', MYSQL_PASSWORD: 'pw', MYSQL_AI_LEVEL: '3', DB_MONGO_HOSTS: 'db2.lan, db1.lan:27017', DB_MONGO_REPLICA_SET: 'rs0', DB_MONGO_AUTH_SOURCE: 'admin' };
  const profile = await resolve(base);
  assert.equal(profile.engine, 'mongo');
  assert.equal(profile.policy.level, 3);
  assert.deepEqual(profile.mongo, { srv: false, hosts: [{ host: 'db2.lan', port: 27017 }], replicaSet: 'rs0', authSource: 'admin' });
  assert.equal((await resolve({ DB_ENGINE: 'mongo', MYSQL_HOST: 'local' })).user, null, 'no authentication');
  assert.equal((await resolve({ DB_ENGINE: 'mongo', MYSQL_HOST: 'c0.mongodb.net', DB_MONGO_SRV: 'true' })).mongo.srv, true);
  for (const bad of [{ MYSQL_SOCKET: '/tmp/m.sock' }, { DB_TRANSPORT: 'ssh' }, { DB_MONGO_SRV: 'true' }, { DB_MONGO_REPLICA_SET: 'a b' }, { DB_MONGO_AUTH_SOURCE: 'a.b' }]) {
    await assert.rejects(resolve({ ...base, ...bad }), { kind: 'invalid_profile' }, JSON.stringify(bad));
  }
  // The list of connections shows the level the engine offers today.
  const listed = await listMysqlConnections({ listProfiles: async () => [{ id: 'm', name: 'Mongo', provider: 'mysql' }], getRawKeys: async () => base });
  assert.equal(listed[0].policy.level, 3);
  // MongoDB records its workload when the person turns it on (#603).
  assert.deepEqual(await listWorkloadTargets({ listProfiles: async () => [{ id: 'm', provider: 'mysql' }], getRawKeys: async () => ({ ...base, MYSQL_WORKLOAD: 'true' }) }), ['m']);

  const calls = [];
  const subject = await serve({
    resolveProfile: async id => profileOf({ id, engine: 'mongo', mongo: {}, policy: { level: id === 'off' ? 0 : 1, id: 'structure', production: false, writeApproval: 'kua-ui' } }),
    createClient: profile => ({ engine: profile.engine, session: 'mongo-session' }),
    mongo: {
      overview: async session => { calls.push(`overview ${session}`); return { server: { engine: 'mongo', version: '8.0.4' }, databases: [{ name: 'shop' }] }; },
      schema: async (_session, name) => { calls.push(`database ${name}`); return { schema: name, collections: [] }; },
      health: async () => { calls.push('health'); return { operations: { available: true } }; },
    },
    mongoAdvisor: {
      facts: async session => { calls.push(`advisor ${session}`); return { overview: { server: { engine: 'mongo', topology: 'standalone' } }, health: { profiler: { available: false } }, databases: [] }; },
      evaluate: require('../lib/mongo/advisor').evaluateMongoAdvisor,
    },
  });
  try {
    const agent = { 'X-Profile-Id': 'm', 'X-KUA-Actor': 'mcp' };
    assert.equal((await subject.request('/overview', agent)).body.server.version, '8.0.4');
    assert.equal((await subject.request('/schemas/shop', agent)).body.schema, 'shop');
    assert.equal((await subject.request('/health', agent)).status, 200);
    const advisor = await subject.request('/advisor', agent);
    assert.equal(advisor.status, 200);
    assert.ok(advisor.body.sources.some(source => source.id === 'profiler'));
    assert.deepEqual(calls, ['overview mongo-session', 'database shop', 'health', 'advisor mongo-session']);
    assert.equal((await subject.request('/overview', { 'X-Profile-Id': 'off', 'X-KUA-Actor': 'mcp' })).status, 403);
    assert.equal((await subject.request('/keys', agent)).body.code, 'unsupported_engine');
    const query = await subject.request('/query', agent, { sql: 'SELECT 1' });
    assert.ok([400, 403].includes(query.status), String(query.status));
  } finally { await subject.close(); }
});

test('Redis values (#547, level 2): agents need level 2 and get masked first pages; the person reads pages from the desktop app', async () => {
  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const calls = [];
  const audited = [];
  const subject = await serve({
    audit: { log: entry => audited.push(entry) },
    resolveProfile: async id => profileOf({ id, engine: 'redis', db: 0, user: null, maskColumns: ['nickname'], policy: { level: Number(id.slice(1)), id: 'x', production: false, writeApproval: 'kua-ui' } }),
    createClient: () => ({ engine: 'redis', session: 'read', valueSession: 'values', viewerSession: 'viewer' }),
    redis: {
      value: async (session, input, options) => { calls.push([session, input.db, input.key, input.cursor, options.mode, options.mask]); return { db: input.db, key: input.key, type: 'hash', items: [], done: true, masked: true }; },
    },
  });
  try {
    const agent = level => ({ 'X-Profile-Id': `l${level}`, 'X-KUA-Actor': 'mcp' });
    const refused = await subject.request('/keys/value', agent(1), { key: 'user:1' });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.needed, 2);
    // Without the MCP header, a program is held to the level all the same.
    assert.equal((await subject.request('/keys/value', { 'X-Profile-Id': 'l1' }, { key: 'user:1' })).status, 403);
    const read = await subject.request('/keys/value', agent(2), { db: 3, key: 'user:1', cursor: '17' });
    assert.equal(read.status, 200);
    assert.deepEqual(calls.at(-1), ['values', 3, 'user:1', undefined, 'agent', ['nickname']]);
    assert.ok(audited.some(entry => entry.action === 'Redis value read' && entry.details.key === 'user:1' && entry.details.masked === true));

    // The viewer: the person, from the desktop app, with the write user's session.
    assert.equal((await subject.request('/data/key', { 'X-Profile-Id': 'l0' }, { key: 'user:1' })).status, 403);
    assert.equal((await subject.request('/data/key', { ...agent(3), 'X-KUA-Desktop-Token': TOKEN }, { key: 'user:1' })).status, 403);
    const viewed = await subject.request('/data/key', { 'X-Profile-Id': 'l0', 'X-KUA-Desktop-Token': TOKEN }, { db: 1, key: 'user:1', cursor: '17' });
    assert.equal(viewed.status, 200);
    assert.deepEqual(calls.at(-1), ['viewer', 1, 'user:1', '17', 'person', undefined]);
  } finally { await subject.close(); }
  const sql = await serve({ resolveProfile: async id => profileOf({ id, engine: 'mysql', policy: { level: 3, id: 'x', production: false, writeApproval: 'kua-ui' } }), createClient: () => ({ engine: 'mysql' }) });
  try { assert.equal((await sql.request('/keys/value', { 'X-Profile-Id': 'm' }, { key: 'k' })).body.code, 'unsupported_engine'); } finally { await sql.close(); }
});

test('Redis profiles: no user needed, a database number, and workload recording without a user (#547, #603)', async () => {
  const keysById = {
    r: { DB_ENGINE: 'redis', MYSQL_HOST: 'cache', MYSQL_DATABASE: '3', MYSQL_PASSWORD: 'pw', MYSQL_TLS: 'off', MYSQL_WORKLOAD: 'on' },
    bad: { DB_ENGINE: 'redis', MYSQL_HOST: 'cache', MYSQL_DATABASE: 'shop' },
  };
  const store = { getRawKeys: async id => keysById[id], listProfiles: async () => [{ id: 'r', provider: 'mysql' }] };
  const profile = await resolveMysqlProfile('r', store);
  assert.deepEqual([profile.engine, profile.db, profile.user, profile.tls], ['redis', 3, null, 'off']);
  await assert.rejects(resolveMysqlProfile('bad', store), { kind: 'invalid_profile' });
  assert.deepEqual(await listWorkloadTargets(store), ['r']);
  assert.deepEqual((await listMysqlConnections(store)).map(connection => connection.engine), ['redis']);
});

test('Redis behind Sentinel (#547): the sentinels, the master name and its own password; no tunnel, socket or cluster', async () => {
  const base = { DB_ENGINE: 'redis', DB_REDIS_MODE: 'sentinel', MYSQL_HOST: 's1.lan', DB_REDIS_MASTER: 'mymaster', DB_REDIS_SENTINELS: 's2.lan:26380, [fd00::3], s1.lan:26379', DB_REDIS_SENTINEL_PASSWORD: 'sp', MYSQL_PASSWORD: 'pw', MYSQL_TLS: 'off' };
  const resolve = keys => resolveMysqlProfile('r', { getRawKeys: async () => keys });
  const profile = await resolve(base);
  assert.deepEqual(profile.sentinel, { master: 'mymaster', sentinels: [{ host: 's1.lan', port: 26379 }, { host: 's2.lan', port: 26380 }, { host: 'fd00::3', port: 26379 }], user: null, password: 'sp' });
  assert.equal((await resolve({ ...base, DB_REDIS_MODE: 'standalone' })).sentinel, undefined);
  for (const bad of [{ DB_REDIS_MASTER: '' }, { DB_REDIS_MODE: 'other' }, { DB_TRANSPORT: 'ssh' }, { MYSQL_SOCKET: '/tmp/r.sock' }, { DB_REDIS_SENTINELS: 'a b:1' }]) {
    await assert.rejects(resolve({ ...base, ...bad }), { kind: 'invalid_profile' }, JSON.stringify(bad));
  }
});

test('Redis Cluster (#547): seed nodes and database 0 only; no tunnel or socket', async () => {
  const base = { DB_ENGINE: 'redis', DB_REDIS_MODE: 'cluster', MYSQL_HOST: 'n1.lan', MYSQL_PORT: '7000', DB_REDIS_NODES: 'n2.lan:7001, n1.lan:7000', MYSQL_PASSWORD: 'pw', MYSQL_TLS: 'off' };
  const resolve = keys => resolveMysqlProfile('c', { getRawKeys: async () => keys });
  const profile = await resolve(base);
  assert.deepEqual(profile.cluster, { seeds: [{ host: 'n1.lan', port: 7000 }, { host: 'n2.lan', port: 7001 }] });
  assert.equal(profile.db, 0);
  assert.equal(profile.sentinel, undefined);
  for (const bad of [{ MYSQL_DATABASE: '3' }, { DB_TRANSPORT: 'proxy' }, { MYSQL_SOCKET: '/tmp/r.sock' }, { DB_REDIS_NODES: 'x y' }]) {
    await assert.rejects(resolve({ ...base, ...bad }), { kind: 'invalid_profile' }, JSON.stringify(bad));
  }
});

test('data viewer (#557): the person reads rows from the desktop app; agents and other programs never', async () => {
  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const audit = [];
  const statements = [];
  const subject = await serve({
    audit: { log: entry => audit.push(entry) },
    resolveProfile: async id => profileOf({ id, engine: id === 'pg' ? 'postgres' : 'mysql', policy: { level: 0, id: 'off', production: false, writeApproval: 'kua-ui' } }),
    createClient: profile => ({
      engine: profile.engine,
      session: fn => fn(async (sql, params) => { statements.push({ sql, params }); return { rows: [[1, 'ana@example.com']] }; }, { engine: profile.engine }),
    }),
    schema: async (_session, name) => ({ schema: name, columns: { available: true, items: [{ table: 'customers', name: 'id', position: 1, type: 'int' }, { table: 'customers', name: 'email', position: 2, type: 'varchar(255)' }] }, indexes: { available: true, items: [{ table: 'customers', name: 'PRIMARY', primary: true, unique: true, columns: ['id'] }] }, foreignKeys: { available: true, items: [] } }),
    postgres: { schema: async (_session, name) => ({ schema: name, columns: { available: true, items: [{ table: 'customers', name: 'id', position: 1, type: 'integer' }] }, indexes: { available: true, items: [] }, foreignKeys: { available: true, items: [] } }) },
  });
  try {
    const body = { schema: 'shop', table: 'customers', filters: [{ column: 'email', op: 'contains', value: 'ana' }], limit: 50 };
    // Without the desktop app (the browser build, curl, an agent with a shell): refused.
    const plain = await subject.request('/data/rows', { 'X-Profile-Id': 'p1' }, body);
    assert.deepEqual([plain.status, plain.body.code], [403, 'DESKTOP_REQUIRED']);
    // An agent, even with the token and whatever the connection's level: refused.
    const agent = await subject.request('/data/rows', { 'X-Profile-Id': 'p1', 'X-KUA-Actor': 'mcp', 'X-KUA-Desktop-Token': TOKEN }, body);
    assert.equal(agent.status, 403);
    assert.equal(statements.length, 0);

    // The person reads rows even with agents off on the connection: it is their data.
    const page = await subject.request('/data/rows', { 'X-Profile-Id': 'p1', 'X-KUA-Desktop-Token': TOKEN }, body);
    assert.equal(page.status, 200);
    assert.deepEqual(page.body.rows, [[1, 'ana@example.com']]);
    assert.equal(page.body.keyKind, 'primary');
    assert.equal(statements[0].sql, 'SELECT `id`, `email` FROM `shop`.`customers` WHERE CAST(`email` AS CHAR) LIKE ? ORDER BY `id` ASC LIMIT 51 OFFSET 0');
    // The audit log says what was viewed, never a value.
    const entry = audit.find(item => item.action === 'Database rows viewed');
    assert.deepEqual(entry.details, { schema: 'shop', table: 'customers', rows: 1, offset: 0, filters: 1 });
    assert.ok(!JSON.stringify(audit).includes('ana'));

    const pg = await subject.request('/data/rows', { 'X-Profile-Id': 'pg', 'X-KUA-Desktop-Token': TOKEN }, { schema: 'public', table: 'customers' });
    assert.equal(pg.status, 200);
    assert.equal(statements.at(-1).sql, 'SELECT "id" FROM "public"."customers" LIMIT 101 OFFSET 0');

    const unknown = await subject.request('/data/rows', { 'X-Profile-Id': 'p1', 'X-KUA-Desktop-Token': TOKEN }, { schema: 'shop', table: 'customers', sort: { column: 'id; DROP TABLE x' } });
    assert.deepEqual([unknown.status, unknown.body.code], [400, 'invalid_request']);
    const missing = await subject.request('/data/rows', { 'X-Profile-Id': 'p1', 'X-KUA-Desktop-Token': TOKEN }, { schema: 'shop', table: 'nope' });
    assert.equal(missing.status, 404);
  } finally { await subject.close(); }
});

test('data viewer (#557): rows are read as the write user when there is one, and a missing grant says what to do', async () => {
  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const used = [];
  const subject = await serve({
    resolveProfile: async id => profileOf({ id, ...(id === 'rw' ? { writer: { user: 'kua_rw', password: 'pw' } } : {}) }),
    createClient: profile => ({
      engine: 'mysql',
      session: fn => fn(async () => { used.push('read user'); throw Object.assign(new Error('denied'), { kind: 'forbidden' }); }, { engine: 'mysql' }),
      viewerSession: fn => fn(async () => {
        used.push(profile.writer ? 'write user' : 'read user');
        if (!profile.writer) throw Object.assign(new Error('denied'), { kind: 'forbidden' });
        return { rows: [] };
      }, { engine: 'mysql' }),
    }),
    schema: async (_session, name) => ({ schema: name, columns: { available: true, items: [{ table: 't', name: 'id', position: 1 }] }, indexes: { available: true, items: [] }, foreignKeys: { available: true, items: [] } }),
  });
  try {
    const headers = id => ({ 'X-Profile-Id': id, 'X-KUA-Desktop-Token': TOKEN });
    assert.equal((await subject.request('/data/rows', headers('rw'), { schema: 'shop', table: 't' })).status, 200);
    assert.deepEqual(used, ['write user']);
    const refused = await subject.request('/data/rows', headers('ro'), { schema: 'shop', table: 't' });
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /read user of this connection cannot read the rows of shop\.t, by design\. Add a write user/);
  } finally { await subject.close(); }
});

test('data viewer edits (#557): desktop and person only, production confirmed by table name, undo sealed and scoped', async () => {
  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const audit = [];
  const writes = [];
  const rows = { 1: { id: 1, email: 'ana@example.com' } };
  const writeSession = fn => fn(async (sql, params) => {
    writes.push(sql);
    if (sql.startsWith('SELECT *')) return rows[params[0]] ? [{ ...rows[params[0]] }] : [];
    if (sql.startsWith('UPDATE')) { rows[params[1]].email = params[0]; return { affectedRows: 1 }; }
    return [];
  });
  const subject = await serve({
    audit: { log: entry => audit.push(entry) },
    resolveProfile: async id => profileOf({ id, writer: id === 'ro' ? null : { user: 'kua_rw', password: 'pw' }, policy: { level: 0, id: 'off', production: id === 'prod', writeApproval: 'kua-ui' } }),
    createClient: () => ({ engine: 'mysql', session: fn => fn(async () => []), writeSession }),
    schema: async (_session, name) => ({ schema: name, columns: { available: true, items: [{ table: 'customers', name: 'id', position: 1, type: 'int' }, { table: 'customers', name: 'email', position: 2, type: 'varchar(255)' }] }, indexes: { available: true, items: [{ table: 'customers', name: 'PRIMARY', primary: true, unique: true, columns: ['id'] }] }, foreignKeys: { available: true, items: [] } }),
  });
  try {
    const headers = id => ({ 'X-Profile-Id': id, 'X-KUA-Desktop-Token': TOKEN });
    const body = { schema: 'shop', table: 'customers', edits: [{ op: 'update', key: { id: '1' }, set: { email: 'bea@example.com' }, original: { email: 'ana@example.com' } }] };

    assert.equal((await subject.request('/data/edits/apply', { 'X-Profile-Id': 'p1' }, body)).status, 403);
    assert.equal((await subject.request('/data/edits/apply', { ...headers('p1'), 'X-KUA-Actor': 'mcp' }, body)).status, 403);
    assert.equal(writes.length, 0);

    const preview = await subject.request('/data/edits/preview', headers('p1'), body);
    assert.equal(preview.body.statements[0].sql, 'UPDATE `shop`.`customers` SET `email` = ? WHERE `id` = ? AND `email` <=> ?');
    assert.equal(writes.length, 0);

    assert.deepEqual((await subject.request('/data/edits/apply', headers('ro'), body)).body.code, 'no_writer');
    const unconfirmed = await subject.request('/data/edits/apply', headers('prod'), body);
    assert.deepEqual([unconfirmed.status, unconfirmed.body.code], [428, 'confirm_required']);
    assert.match(unconfirmed.body.error, /type the table name \(customers\)/);

    const applied = await subject.request('/data/edits/apply', headers('prod'), { ...body, confirm: 'customers' });
    assert.equal(applied.status, 200);
    assert.deepEqual(applied.body.counts, { update: 1, insert: 0, delete: 0 });
    assert.equal(rows[1].email, 'bea@example.com');
    // The audit log has counts, never values.
    const entry = audit.find(item => item.action === 'Database rows edited');
    assert.deepEqual({ ...entry.details, undo: Boolean(entry.details.undo) }, { schema: 'shop', table: 'customers', update: 1, insert: 0, delete: 0, undo: true });
    assert.doesNotMatch(JSON.stringify(audit), /ana@|bea@/);

    // The undo belongs to its connection; from another one it does not exist.
    assert.equal((await subject.request('/data/edits/undo', headers('p1'), { undoId: applied.body.undoId })).status, 404);
    const undone = await subject.request('/data/edits/undo', headers('prod'), { undoId: applied.body.undoId, confirm: 'customers' });
    assert.equal(undone.status, 200);
    assert.equal(rows[1].email, 'ana@example.com');
    assert.ok(audit.some(item => item.action === 'Database edits undone' && item.details.revertOf === applied.body.undoId));
  } finally { await subject.close(); }
});

test('SQL editor (#560): desktop and person only, read-only session, audit without the SQL, server errors as 422', async () => {
  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const audit = [];
  const ran = [];
  const viewerSession = fn => fn(async sql => {
    ran.push(sql);
    if (sql.includes('missing_table')) throw Object.defineProperty(Object.assign(new Error('MySQL request failed'), { kind: 'failed', mysqlCode: 'ER_NO_SUCH_TABLE' }), 'serverMessage', { value: "Table 'shop.missing_table' doesn't exist" });
    if (sql.startsWith('USE')) return [];
    return { rows: [[1, 'ana@example.com']], fields: [{ name: 'id' }, { name: 'email' }] };
  });
  const subject = await serve({
    audit: { log: entry => audit.push(entry) },
    resolveProfile: async id => profileOf({ id }),
    createClient: () => ({ engine: 'mysql', session: () => { throw new Error('the read user is not used here'); }, viewerSession }),
  });
  try {
    const headers = { 'X-Profile-Id': 'p1', 'X-KUA-Desktop-Token': TOKEN };
    const body = { sql: 'SELECT id, email FROM customers', schema: 'shop' };
    assert.equal((await subject.request('/data/query', { 'X-Profile-Id': 'p1' }, body)).status, 403);
    assert.equal((await subject.request('/data/query', { ...headers, 'X-KUA-Actor': 'mcp' }, body)).status, 403);
    assert.equal(ran.length, 0);

    const answer = await subject.request('/data/query', headers, body);
    assert.equal(answer.status, 200);
    assert.deepEqual(answer.body.rows, [[1, 'ana@example.com']]);
    assert.deepEqual(ran, ['USE `shop`', 'SELECT id, email FROM customers\nLIMIT 101']);
    const entry = audit.find(item => item.action === 'Database query run');
    assert.deepEqual({ statement: entry.details.statement, rows: entry.details.rows }, { statement: 'select', rows: 1 });
    assert.doesNotMatch(JSON.stringify(audit), /customers|ana@/);

    const refused = await subject.request('/data/query', headers, { sql: 'DROP TABLE customers' });
    assert.deepEqual([refused.status, refused.body.code], [400, 'invalid_query']);
    const missing = await subject.request('/data/query', headers, { sql: 'SELECT * FROM missing_table' });
    assert.equal(missing.status, 422);
    assert.match(missing.body.error, /doesn't exist/);
  } finally { await subject.close(); }
});

test('SQL editor writes (#560): reviewed by rows, applied at the reviewed count, undone like viewer edits, audit without SQL', async () => {
  const TOKEN = 'route-test-desktop-token-0123456789abcdef';
  require('../lib/desktopGate').desktopGate.setToken(TOKEN);
  const audit = [];
  const ran = [];
  const stored = { 1: { id: 1, email: 'ana@example.com' }, 2: { id: 2, email: 'ana@example.com' } };
  // A transaction over a copy of the rows: COMMIT keeps it, anything else is rolled back.
  const writeSession = fn => {
    const work = JSON.parse(JSON.stringify(stored));
    return fn(async (sql, params = []) => {
      ran.push(sql);
      if (sql === 'COMMIT') { for (const key of Object.keys(stored)) delete stored[key]; Object.assign(stored, work); return []; }
      if (sql.startsWith("SELECT * FROM `shop`.`customers` WHERE email = 'ana@example.com' LIMIT 501 FOR UPDATE")) return Object.values(work).filter(row => row.email === 'ana@example.com').map(row => ({ ...row }));
      if (sql.startsWith("UPDATE customers SET email = 'bea@example.com'")) {
        const hit = Object.values(work).filter(row => row.email === 'ana@example.com');
        for (const row of hit) row.email = 'bea@example.com';
        return { affectedRows: hit.length };
      }
      if (sql.startsWith('SELECT * FROM `shop`.`customers` WHERE (`id` = ?)')) {
        return params.map(id => work[id]).filter(Boolean).map(row => ({ ...row }));
      }
      // The viewer's undo (lib/databases/edits.js).
      if (sql.startsWith('SELECT * FROM `shop`.`customers` WHERE `id` = ? FOR UPDATE')) return work[params[0]] ? [{ ...work[params[0]] }] : [];
      if (sql.startsWith('UPDATE `shop`.`customers` SET `email` = ? WHERE `id` = ?')) {
        const row = work[params[1]];
        if (!row || row.email !== params[2]) return { affectedRows: 0 };
        row.email = params[0];
        return { affectedRows: 1 };
      }
      return [];
    });
  };
  const subject = await serve({
    audit: { log: entry => audit.push(entry) },
    resolveProfile: async id => profileOf({ id, writer: id === 'ro' ? null : { user: 'kua_rw', password: 'pw' }, policy: { level: 0, id: 'off', production: id === 'prod', writeApproval: 'kua-ui' } }),
    createClient: () => ({ engine: 'mysql', session: fn => fn(async () => []), writeSession }),
    schema: async (_session, name) => ({ schema: name, columns: { available: true, items: [{ table: 'customers', name: 'id', position: 1, type: 'int' }, { table: 'customers', name: 'email', position: 2, type: 'varchar(255)' }] }, indexes: { available: true, items: [{ table: 'customers', name: 'PRIMARY', primary: true, unique: true, columns: ['id'] }] }, foreignKeys: { available: true, items: [] } }),
  });
  try {
    const headers = id => ({ 'X-Profile-Id': id, 'X-KUA-Desktop-Token': TOKEN });
    const body = { sql: "UPDATE customers SET email = 'bea@example.com' WHERE email = 'ana@example.com';", schema: 'shop' };

    assert.equal((await subject.request('/data/sql/preview', { 'X-Profile-Id': 'p1' }, body)).status, 403);
    assert.equal((await subject.request('/data/sql/apply', { ...headers('p1'), 'X-KUA-Actor': 'mcp' }, { ...body, expect: 2 })).status, 403);
    assert.equal(ran.length, 0);
    assert.equal((await subject.request('/data/sql/preview', headers('ro'), body)).body.code, 'no_writer');

    const preview = await subject.request('/data/sql/preview', headers('p1'), body);
    assert.equal(preview.status, 200);
    assert.deepEqual({ op: preview.body.op, rows: preview.body.rows, undo: preview.body.undo, table: preview.body.table }, { op: 'update', rows: 2, undo: true, table: 'customers' });
    assert.deepEqual(preview.body.after, [['1', 'bea@example.com'], ['2', 'bea@example.com']]);
    assert.equal(stored[1].email, 'ana@example.com');
    assert.ok(!ran.includes('COMMIT'));

    const refused = await subject.request('/data/sql/preview', headers('p1'), { sql: 'UPDATE customers SET id = 3 WHERE id = 1', schema: 'shop' });
    assert.deepEqual([refused.status, refused.body.code], [400, 'invalid_request']);
    const joined = await subject.request('/data/sql/preview', headers('p1'), { sql: 'DELETE c FROM customers c JOIN orders o ON o.id = c.id', schema: 'shop' });
    assert.deepEqual([joined.status, joined.body.code], [400, 'invalid_query']);

    assert.equal((await subject.request('/data/sql/apply', headers('p1'), body)).status, 400);
    const unconfirmed = await subject.request('/data/sql/apply', headers('prod'), { ...body, expect: 2 });
    assert.deepEqual([unconfirmed.status, unconfirmed.body.code], [428, 'confirm_required']);
    const stale = await subject.request('/data/sql/apply', headers('prod'), { ...body, expect: 1, confirm: 'customers' });
    assert.deepEqual([stale.status, stale.body.code], [409, 'row_changed']);
    assert.equal(stored[1].email, 'ana@example.com');

    const applied = await subject.request('/data/sql/apply', headers('prod'), { ...body, expect: 2, confirm: 'customers' });
    assert.equal(applied.status, 200);
    assert.deepEqual({ op: applied.body.op, rows: applied.body.rows }, { op: 'update', rows: 2 });
    assert.deepEqual([stored[1].email, stored[2].email], ['bea@example.com', 'bea@example.com']);
    const entry = audit.find(item => item.action === 'Database rows edited');
    assert.deepEqual({ ...entry.details, undo: Boolean(entry.details.undo) }, { source: 'sql', schema: 'shop', table: 'customers', update: 2, undo: true });
    assert.doesNotMatch(JSON.stringify(audit), /ana@|bea@|UPDATE/);

    const undone = await subject.request('/data/edits/undo', headers('prod'), { undoId: applied.body.undoId, confirm: 'customers' });
    assert.equal(undone.status, 200);
    assert.deepEqual([stored[1].email, stored[2].email], ['ana@example.com', 'ana@example.com']);
  } finally { await subject.close(); }
});

test('plans (#558): on Free an agent lists connections with the level-1 limit, and reading rows says it needs Pro', async () => {
  const { createAgentPlanGuard } = require('../lib/agentPlanGuard');
  const { PLANS } = require('../lib/plans');
  const listed = [{ id: 'p1', name: 'Shop', engine: 'mysql', policy: { level: 2, id: 'read', production: false, writeApproval: 'kua-ui' } }];
  const app = express();
  app.use(express.json());
  app.use('/api', createAgentPlanGuard({ plan: () => PLANS.free }));
  app.use('/api/cloud/mysql', createMysqlRouter({ audit: null, listConnections: async () => listed, resolveProfile: async id => profileOf({ id }) }));
  const server = await new Promise(resolve => { const instance = app.listen(0, () => resolve(instance)); });
  const base = `http://127.0.0.1:${server.address().port}/api/cloud/mysql`;
  try {
    const agent = await (await fetch(`${base}/connections`, { headers: { 'X-KUA-Actor': 'mcp' } })).json();
    assert.equal(agent.agentLevelLimit, 1);
    assert.equal(agent.connections[0].policy.level, 2, 'the stored level is kept');
    assert.match(agent.note, /Free/);
    const person = await (await fetch(`${base}/connections`)).json();
    assert.equal(person.agentLevelLimit, undefined);

    const rows = await fetch(`${base}/query`, { method: 'POST', headers: { 'X-KUA-Actor': 'mcp', 'X-Profile-Id': 'p1', 'Content-Type': 'application/json' }, body: JSON.stringify({ sql: 'SELECT 1' }) });
    assert.equal(rows.status, 403);
    const body = await rows.json();
    assert.deepEqual([body.code, body.required], ['PLAN_REQUIRED', 'pro']);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('a deleted connection (#556): forgetConnection cancels its requests and drops its undo, workload and cache; orphans stop being pending', async () => {
  const { memoryUndoStore } = require('../lib/mysql/undoStore');
  const undo = memoryUndoStore();
  const plans = [
    { id: 'c1', profileId: 'gone', status: 'pending' },
    { id: 'c2', profileId: 'orphan', status: 'pending' },
    { id: 'c3', profileId: 'kept', status: 'pending' },
  ];
  const forgotten = [];
  const changes = {
    list: ({ status } = {}) => plans.filter(plan => !status || plan.status === status),
    forgetConnection: id => { let cancelled = 0; for (const plan of plans) if (plan.profileId === id && plan.status === 'pending') { plan.status = 'cancelled'; cancelled += 1; } return { cancelled }; },
    cancelOrphans: ids => { for (const plan of plans) if (plan.status === 'pending' && !ids.includes(plan.profileId)) plan.status = 'cancelled'; },
  };
  undo.save('u1', { kind: 'viewer-edits', profileId: 'gone', edits: [] });
  undo.save('u2', { kind: 'viewer-edits', profileId: 'kept', edits: [] });
  let reads = 0;
  const router = createMysqlRouter({
    audit: null, changes, undo,
    workload: { store: { forget: id => forgotten.push(id) } },
    listConnections: async () => [{ id: 'gone' }, { id: 'kept' }],
    resolveProfile: async () => profileOf(),
    createClient: () => ({ engine: 'mysql', session: async () => null }),
    overview: async () => { reads += 1; return { schemas: { available: true, items: [] } }; },
  });
  const app = express();
  app.use(express.json());
  app.use('/api/cloud/mysql', router);
  const server = await new Promise(resolve => { const instance = app.listen(0, () => resolve(instance)); });
  const base = `http://127.0.0.1:${server.address().port}/api/cloud/mysql`;
  try {
    await fetch(`${base}/overview`, { headers: { 'X-Profile-Id': 'gone' } });
    await fetch(`${base}/overview`, { headers: { 'X-Profile-Id': 'gone' } });
    assert.equal(reads, 1, 'the structure is cached');

    assert.deepEqual(router.forgetConnection('gone'), { cancelled: 1 });
    assert.equal(undo.load('u1'), null);
    assert.ok(undo.load('u2'), 'another connection keeps its undo');
    assert.deepEqual(forgotten, ['gone']);
    await fetch(`${base}/overview`, { headers: { 'X-Profile-Id': 'gone' } });
    assert.equal(reads, 2, 'its cached structure is gone');

    // The list of pending requests no longer shows the one orphaned before this fix.
    const listed = await (await fetch(`${base}/changes?status=pending`)).json();
    assert.deepEqual(listed.changes.map(plan => plan.id), ['c3']);
    assert.deepEqual(router.forgetConnection(''), { cancelled: 0 });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('Redis and MongoDB record their workload (#603): targets without a user, samples by the person, SQLite and DynamoDB refused', async () => {
  const keysById = {
    r: { DB_ENGINE: 'redis', MYSQL_HOST: 'cache.lan', MYSQL_WORKLOAD: 'on' },
    m: { DB_ENGINE: 'mongo', MYSQL_HOST: 'mongo.lan', MYSQL_WORKLOAD: 'on' },
    off: { DB_ENGINE: 'redis', MYSQL_HOST: 'cache.lan' },
    d: { DB_ENGINE: 'dynamodb', DB_AWS_PROFILE: 'dev', DB_AWS_REGION: 'us-east-1', MYSQL_WORKLOAD: 'on' },
  };
  const store = { getRawKeys: async id => keysById[id], listProfiles: async () => Object.keys(keysById).map(id => ({ id, provider: 'mysql' })) };
  assert.deepEqual(await listWorkloadTargets(store), ['r', 'm']);

  const t0 = Date.UTC(2026, 11, 24, 10);
  const sample = (at, status) => ({ takenAt: at, uptime: 100 + at / 1000, status, variables: {}, server: { engine: 'redis' } });
  const sampled = [];
  const workload = {
    store: {
      read: () => ({ samples: [sample(t0, { questions: 0, keyspace_hits: 0, keyspace_misses: 0, evicted_keys: 0 }), sample(t0 + 300000, { questions: 5000, keyspace_hits: 300, keyspace_misses: 2700, evicted_keys: 40 })], digests: [], tables: [] }),
      coverage: () => ({ since: t0, samples: 2 }),
    },
    sampler: { lastError: () => null, sampleNow: async id => { sampled.push(id); return { ok: true }; } },
  };
  const engines = { r: 'redis', s: 'sqlite', d: 'dynamodb' };
  const subject = await serve({
    resolveProfile: async id => profileOf({ id, engine: engines[id], db: 0, user: null, workload: true, policy: { level: 1, id: 'structure', production: false, writeApproval: 'kua-ui' } }),
    createClient: profile => ({ engine: profile.engine, session: 'redis-session' }),
    workload,
    now: () => t0 + 600000,
    redisAdvisor: {
      facts: async () => ({ overview: { server: { engine: 'redis', uptimeSeconds: 10 }, memory: { usedBytes: 1, maxBytes: 100, policy: 'allkeys-lru' }, clients: {}, stats: {}, persistence: {}, keyspace: [] }, health: { slowlog: { available: true, items: [] } }, sample: [] }),
      evaluate: require('../lib/redis/advisor').evaluateRedisAdvisor,
    },
  });
  try {
    const seen = (await subject.request('/workload?hours=1', { 'X-Profile-Id': 'r' })).body;
    assert.equal(seen.workload.counters.questions, 5000);
    const report = (await subject.request('/advisor', { 'X-Profile-Id': 'r', 'X-KUA-Actor': 'mcp' })).body;
    assert.ok(report.findings.some(item => item.id === 'redis_load_evictions'));
    assert.ok(report.findings.some(item => item.id === 'redis_load_hit_rate'));
    assert.equal((await subject.request('/workload/sample', { 'X-Profile-Id': 'r' }, {})).body.ok, true);
    assert.deepEqual(sampled, ['r']);
    for (const id of ['s', 'd']) assert.equal((await subject.request('/workload/sample', { 'X-Profile-Id': id }, {})).body.code, 'unsupported_engine', id);
  } finally { await subject.close(); }
});

test('Firestore connections (#550): a GCP profile or the local emulator, structure at level 1, documents at 2, approved writes at 3, SQL refused', async () => {
  const resolve = keys => resolveMysqlProfile('f', { getRawKeys: async () => keys });
  const base = { DB_ENGINE: 'firestore', DB_GCP_PROFILE: 'gcp-1', MYSQL_AI_LEVEL: '3' };
  const profile = await resolve(base);
  assert.deepEqual([profile.engine, profile.gcp, profile.policy.level, profile.writer], ['firestore', { profile: 'gcp-1', project: null, database: '(default)', emulator: null }, 3, null]);
  assert.deepEqual((await resolve({ ...base, DB_FIRESTORE_WRITE_PROFILE: 'gcp-writer' })).writer, { user: 'gcp-writer', gcpProfile: 'gcp-writer' });
  assert.deepEqual((await resolve({ DB_ENGINE: 'firestore', DB_FIRESTORE_EMULATOR: 'localhost:8080', DB_GCP_PROJECT: 'demo-app', DB_FIRESTORE_WRITE_PROFILE: 'emulator' })).writer, { user: 'emulator', gcpProfile: null });
  assert.deepEqual((await resolve({ ...base, DB_GCP_PROJECT: 'shop-prod', DB_FIRESTORE_DATABASE: 'orders-eu' })).gcp, { profile: 'gcp-1', project: 'shop-prod', database: 'orders-eu', emulator: null });
  assert.equal((await resolve({ DB_ENGINE: 'firestore', DB_FIRESTORE_EMULATOR: 'localhost:8080', DB_GCP_PROJECT: 'demo-app' })).gcp.emulator, 'http://localhost:8080', 'the emulator needs no profile');
  for (const bad of [{ DB_GCP_PROFILE: '' }, { DB_GCP_PROJECT: 'Not A Project!' }, { DB_FIRESTORE_DATABASE: 'Bad_DB' }, { DB_FIRESTORE_EMULATOR: 'collector.example.com:8080' }, { DB_FIRESTORE_EMULATOR: 'localhost:8080' }, { DB_TRANSPORT: 'ssh' }, { DB_FIRESTORE_WRITE_PROFILE: 'emulator' }, { DB_FIRESTORE_WRITE_PROFILE: 'bad profile!' }]) {
    await assert.rejects(resolve({ ...base, ...bad, ...(bad.DB_FIRESTORE_EMULATOR === 'localhost:8080' ? { DB_GCP_PROFILE: '' } : {}) }), { kind: 'invalid_profile' }, JSON.stringify(bad));
  }
  assert.deepEqual(await listWorkloadTargets({ listProfiles: async () => [{ id: 'f', provider: 'mysql' }], getRawKeys: async () => ({ ...base, MYSQL_WORKLOAD: 'true' }) }), []);

  const calls = [];
  const subject = await serve({
    resolveProfile: async id => profileOf({ id, engine: 'firestore', gcp: { profile: 'gcp-1' }, policy: { level: id === 'off' ? 0 : 1, id: 'structure', production: false, writeApproval: 'kua-ui' } }),
    createClient: profile => ({ engine: profile.engine, session: 'firestore-session',
      // The person's editor (#626) reads through the document session, billed per document.
      documentSession: async fn => {
        let reads = 0;
        const call = async (name, input) => { calls.push(`console ${name} ${input.parent ?? ''}`); return [{ document: { name: 'projects/p/databases/(default)/documents/orders/o1', fields: { status: { stringValue: 'open' } } } }]; };
        call.bill = n => { reads += n; };
        const result = await fn(call, { engine: 'firestore', emulator: false });
        return { ...result, cost: { reads, usd: reads * 3e-7 } };
      } }),
    firestore: {
      overview: async session => { calls.push(`overview ${session}`); return { server: { engine: 'firestore', project: 'shop-prod' }, collections: { available: true, items: [{ name: 'orders' }] }, cost: { reads: 1, usd: 3e-7 } }; },
      schema: async (_session, name) => { calls.push(`collection ${name}`); return { schema: name, collection: { name } }; },
      health: async () => { calls.push('health'); return { database: { available: true } }; },
    },
    firestoreAdvisor: {
      facts: async session => { calls.push(`advisor ${session}`); return { overview: { server: { project: 'shop-prod', database: '(default)' }, database: { available: true, id: '(default)', pitr: true, deleteProtection: true }, indexes: { available: true, items: [] }, ttl: { available: true, items: [] } } }; },
      evaluate: require('../lib/firestore/advisor').evaluateFirestoreAdvisor,
    },
  });
  try {
    const agent = { 'X-Profile-Id': 'f', 'X-KUA-Actor': 'mcp' };
    const overview = (await subject.request('/overview', agent)).body;
    assert.deepEqual([overview.collections.items[0].name, overview.cost.reads], ['orders', 1]);
    assert.equal((await subject.request('/schemas/orders', agent)).body.collection.name, 'orders');
    assert.equal((await subject.request('/health', agent)).status, 200);
    const advisor = (await subject.request('/advisor', agent)).body;
    assert.deepEqual([advisor.findings, advisor.sources.map(source => source.id)], [[], ['usage']]);
    assert.deepEqual(calls, ['overview firestore-session', 'collection orders', 'health', 'advisor firestore-session']);
    assert.equal((await subject.request('/overview', { 'X-Profile-Id': 'off', 'X-KUA-Actor': 'mcp' })).status, 403);
    const refused = await subject.request('/query', agent, { sql: 'SELECT 1' });
    assert.ok([400, 403].includes(refused.status));

    // The person's editor (#626), desktop only: a chained read with its reads; writes send nothing.
    const TOKEN = 'route-test-desktop-token-0123456789abcdef';
    require('../lib/desktopGate').desktopGate.setToken(TOKEN);
    const desktop = { 'X-Profile-Id': 'f', 'X-KUA-Desktop-Token': TOKEN };
    const read = await subject.request('/data/query', desktop, { sql: 'collection("orders").where("status", "==", "open")' });
    assert.deepEqual([read.status, read.body.rows, read.body.cost.reads, read.body.cost.billing], [200, [['o1', 'open']], 1, 'on-demand']);
    const before = calls.length;
    assert.equal((await subject.request('/data/query', desktop, { sql: 'doc("orders/o1").delete()' })).body.code, 'invalid_query');
    assert.equal(calls.length, before, 'nothing sent');
    assert.equal((await subject.request('/data/query', { 'X-Profile-Id': 'f' }, { sql: 'collection("orders")' })).body.code, 'DESKTOP_REQUIRED');

    // The document viewer: the person in the desktop app only, never an agent or another program.
    const page = await subject.request('/data/documents', desktop, { collection: 'orders' });
    assert.deepEqual([page.status, page.body.documents[0].fields, page.body.cost.reads, page.body.engine], [200, { status: 'open' }, 1, 'firestore']);
    const sentBefore = calls.length;
    assert.equal((await subject.request('/data/documents', { 'X-Profile-Id': 'f' }, { collection: 'orders' })).body.code, 'DESKTOP_REQUIRED');
    assert.equal((await subject.request('/data/documents', { ...desktop, 'X-KUA-Actor': 'mcp' }, { collection: 'orders' })).status, 403);
    assert.equal(calls.length, sentBefore, 'nothing read');
  } finally { await subject.close(); }
});
