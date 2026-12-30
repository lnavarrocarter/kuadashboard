'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { MAX_PENDING, createFileStore, createMysqlChanges, memoryStore, sha256 } = require('./changes');

const policyOf = (level, production = false) => ({ level, id: 'x', production, writeApproval: 'kua-ui' });
const COLUMNS = ['id', 'email', 'total', 'updated_at'];

/**
 * A server with one InnoDB table shop.orders (id, email, total, updated_at ON UPDATE). `state`
 * holds what the next statements see; tests change it between preview and apply.
 */
function fakeServer(overrides = {}) {
  const state = {
    engine: 'InnoDB',
    rows: [['1', 'a@b.cl', '10.00', '2026-01-01'], ['2', 'c@d.cl', '20.00', '2026-01-01']],
    after: rows => rows.map(row => [row[0], row[1], '0.00', '2026-12-23']),
    affected: rows => rows.length,
    triggers: [],
    cascades: {},
    mirrorError: null,
    ...overrides,
  };
  const log = [];
  let changed = null;
  const read = async (sql, params = [], options = {}) => {
    log.push(['read', sql]);
    if (sql.includes('information_schema.TABLES')) return params[1] === 'missing' ? [] : [{ engine: state.engine, type: 'BASE TABLE', rowsEstimate: 40, dataBytes: 16384, indexBytes: 0 }];
    if (sql.includes('information_schema.COLUMNS')) return COLUMNS.map(name => ({ name, extra: name === 'updated_at' ? 'on update CURRENT_TIMESTAMP' : '' }));
    if (sql.includes('KEY_COLUMN_USAGE')) return [{ name: 'id' }];
    if (sql.includes('information_schema.TRIGGERS')) return state.triggers;
    if (sql.includes('REFERENTIAL_CONSTRAINTS')) return state.cascades[`${params[0]}.${params[1]}`] || [];
    if (sql.endsWith('LIMIT 0')) { if (state.mirrorError) throw state.mirrorError; return []; }
    if (sql.startsWith('SELECT COUNT(*)')) return [{ n: String(state.rows.length) }];
    if (sql.startsWith('SELECT *') && options.withFields) return { rows: state.rows.slice(0, 5), fields: COLUMNS.map(name => ({ name, orgName: name })) };
    return [];
  };
  const write = timeoutMs => async (sql, params = [], options = {}) => {
    log.push(['write', sql, timeoutMs]);
    if (sql.startsWith('EXPLAIN')) return [{ id: 1, type: 'range' }];
    if (sql.endsWith('FOR UPDATE')) { changed = null; return state.rows.map(row => row.slice(0, 3)); }
    if (/^(UPDATE|DELETE|INSERT|REPLACE)/.test(sql)) { changed = state.after(state.rows); return { affectedRows: state.affected(state.rows) }; }
    if (/^(ALTER|CREATE|DROP)/.test(sql)) return { affectedRows: 0 };
    if (sql.includes(') IN (')) return (changed || state.rows).map(row => row.slice(0, 3));
    if (sql.startsWith('SHOW')) return [{ File: 'binlog.000002', Position: 1234 }];
    return [];
  };
  const client = () => ({
    session: async fn => fn(read, { version: '8.4.13', engine: 'mysql' }),
    writeSession: async (fn, options = {}) => fn(write(options.timeoutMs), { version: '8.4.13', engine: 'mysql' }),
  });
  return { state, log, client, writes: () => log.filter(entry => entry[0] === 'write').map(entry => entry[1]) };
}

function subject({ level = 3, production = false, writer = true, allowDdl = false, agentSchemas = null, server = fakeServer(), store = memoryStore(), clock = { now: 1_000_000 } } = {}) {
  const audit = [];
  const profile = { policy: policyOf(level, production), writer: writer ? { user: 'kua_rw', password: 'w' } : null, allowDdl, maskColumns: [], agentSchemas };
  const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient: server.client, store, audit: { log: entry => audit.push(entry) }, now: () => clock.now });
  const approve = (plan, extra = {}) => changes.apply(plan.id, { sqlHash: sha256(plan.sql), ...extra });
  return { changes, audit, server, clock, profile, approve };
}

const UPDATE = 'UPDATE shop.orders SET total = 0 WHERE id < 3';

test('a preview needs level 3, reads with the read user, rehearses with the write user and rolls back', async () => {
  await assert.rejects(subject({ level: 2 }).changes.preview({ profileId: 'm1', sql: UPDATE }), { kind: 'policy', needed: 3 });
  const { changes, server, audit } = subject();
  const plan = await changes.preview({ profileId: 'm1', sql: UPDATE, reason: 'reset test totals' });
  assert.deepEqual([plan.status, plan.expectedRows, plan.count, plan.canApply, plan.risk.level], ['pending', 2, 2, true, 'low']);
  assert.deepEqual(plan.dryRun.before.rows[0], ['1', '[masked]', '10.00', '2026-01-01'], 'the sample comes from the read user, masked');
  assert.deepEqual(plan.dryRun.after.rows[0], ['1', '[masked]', '0.00', null].slice(0, 3), 'the rows after, by primary key, without columns MySQL sets itself');
  assert.deepEqual(plan.fingerprint.columns, ['id', 'email', 'total'], 'ON UPDATE columns differ on every run: left out');
  assert.ok(plan.fingerprint.before && plan.fingerprint.after);
  const reads = server.log.filter(entry => entry[0] === 'read').map(entry => entry[1]);
  assert.ok(reads.includes('SELECT (0) FROM shop.orders WHERE id < 3 LIMIT 0'), 'what the change reads, first by the read user');
  assert.ok(reads.some(sql => sql.startsWith('SELECT COUNT(*)')), 'the count, by the read user');
  const writes = server.writes();
  assert.match(writes[0], /information_schema\.TRIGGERS/, 'the write user looks for triggers too: MySQL shows them only with TRIGGER');
  assert.deepEqual(writes.slice(1, 3), ['START TRANSACTION', 'EXPLAIN FORMAT=TRADITIONAL UPDATE shop.orders SET total = 0 WHERE id < 3'], 'EXPLAIN runs inside the rolled-back transaction');
  assert.equal(writes.at(-1), 'ROLLBACK');
  assert.ok(!writes.includes('COMMIT'));
  assert.equal(audit[0].action, 'MySQL change requested');
});

test('what the read user cannot read, a change cannot read either', async () => {
  const server = fakeServer({ mirrorError: Object.assign(new Error("SELECT command denied to user 'kua_ro' for table 'secrets'"), { kind: 'failed', mysqlCode: 'ER_TABLEACCESS_DENIED_ERROR' }) });
  await assert.rejects(subject({ server }).changes.preview({ profileId: 'm1', sql: 'UPDATE shop.orders SET email = (SELECT token FROM shop.secrets LIMIT 1) WHERE id = 3' }), { kind: 'forbidden', message: /read user first.*denied/ });
  const leak = fakeServer({ mirrorError: Object.assign(new Error("XPATH syntax error: '~TOPSECRET'"), { kind: 'failed', mysqlCode: 'ER_UNKNOWN_ERROR' }) });
  await assert.rejects(subject({ server: leak }).changes.preview({ profileId: 'm1', sql: UPDATE }), error => !error.message.includes('TOPSECRET'));
});

test('schemas, cascades, triggers, sizes and LIMIT', async () => {
  await assert.rejects(subject({ agentSchemas: ['app'] }).changes.preview({ profileId: 'm1', sql: UPDATE }), { kind: 'schema_not_allowed' });
  const cascading = fakeServer({ cascades: { 'shop.orders': [{ childSchema: 'billing', childTable: 'lines', name: 'fk_order', onDelete: 'CASCADE', onUpdate: 'RESTRICT' }] } });
  await assert.rejects(subject({ server: cascading, agentSchemas: ['shop'] }).changes.preview({ profileId: 'm1', sql: 'DELETE FROM shop.orders WHERE id = 1' }), { kind: 'schema_not_allowed', message: /schema billing/ });
  const listed = await subject({ server: cascading }).changes.preview({ profileId: 'm1', sql: 'DELETE FROM shop.orders WHERE id = 1' });
  assert.deepEqual(listed.cascades.map(cascade => cascade.table), ['billing.lines']);
  assert.ok(listed.risk.reasons.includes('cascades') && listed.notes.includes('cascades_not_counted'));

  const triggered = fakeServer({ triggers: [{ name: 'log_changes', timing: 'AFTER', event: 'UPDATE' }] });
  const { changes, server } = subject({ server: triggered });
  const plan = await changes.preview({ profileId: 'm1', sql: UPDATE });
  assert.deepEqual([plan.dryRun.available, plan.dryRun.reason, plan.expectedRows, plan.canApply], [false, 'triggers', 2, true]);
  assert.ok(!server.writes().some(sql => sql.startsWith('UPDATE')), 'a trigger can write where a rollback does not reach: not rehearsed');
  assert.ok(plan.fingerprint.before, 'the rows are still fingerprinted');

  await assert.rejects(subject().changes.preview({ profileId: 'm1', sql: 'UPDATE shop.orders SET a = 1 WHERE id > 0 LIMIT 5' }), /ORDER BY with LIMIT/);
  await assert.rejects(subject({ server: fakeServer({ engine: 'MyISAM' }) }).changes.preview({ profileId: 'm1', sql: UPDATE }), /only in InnoDB tables/);
  await assert.rejects(subject().changes.preview({ profileId: 'm1', sql: 'UPDATE shop.missing SET a = 1 WHERE id = 1' }), { kind: 'not_found' });
  const big = fakeServer({ rows: Array.from({ length: 10001 }, (_, index) => [String(index), 'x', '1', 'd']) });
  await assert.rejects(subject({ server: big }).changes.preview({ profileId: 'm1', sql: UPDATE }), /at most 10000 rows/);
  const wide = await subject({ production: true }).changes.preview({ profileId: 'm1', sql: 'DELETE FROM shop.orders' });
  assert.deepEqual([wide.risk.level, wide.risk.reasons], ['high', ['production', 'no_where']]);
});

test('without a write user nothing is rehearsed and nothing can be applied, even once one is added', async () => {
  const subjectNoWriter = subject({ writer: false });
  const plan = await subjectNoWriter.changes.preview({ profileId: 'm1', sql: UPDATE });
  assert.deepEqual([plan.canApply, plan.dryRun.available, plan.dryRun.reason], [false, false, 'no_writer']);
  subjectNoWriter.profile.writer = { user: 'kua_rw' };
  await assert.rejects(subjectNoWriter.approve(plan), { kind: 'no_writer' });
  assert.equal(subjectNoWriter.changes.get(plan.id).status, 'pending');
});

test('DDL is never rehearsed, and a production connection takes it only when allowed', async () => {
  const { changes, server, approve } = subject();
  const plan = await changes.preview({ profileId: 'm1', sql: 'ALTER TABLE shop.orders ADD COLUMN note VARCHAR(20)' });
  assert.deepEqual([plan.kind, plan.ddl, plan.expectedRows, plan.dryRun.reason, plan.risk.level], ['ddl', 'alter table', null, 'ddl_commits', 'high']);
  assert.deepEqual(plan.notes, ['implicit_commit', 'backup_first', 'online_estimate']);
  assert.deepEqual([plan.ddlImpact.algorithm, plan.ddlImpact.lock], ['instant', 'none'], 'MySQL 8.4 adds a column as metadata only');
  const copy = await changes.preview({ profileId: 'm1', sql: 'ALTER TABLE shop.orders CONVERT TO CHARACTER SET utf8mb4' });
  assert.ok(copy.risk.reasons.includes('table_copy'));
  const enforced = await changes.preview({ profileId: 'm1', sql: 'ALTER TABLE shop.orders ADD COLUMN memo INT, ALGORITHM=INSTANT' });
  assert.deepEqual([enforced.ddlImpact.enforced, enforced.notes.includes('online_estimate')], [{ algorithm: 'instant' }, true], 'the lock is still an estimate');
  assert.deepEqual(server.writes(), [], 'no write session for DDL before approval');
  assert.equal((await approve(plan)).status, 'applied');
  await assert.rejects(subject({ production: true }).changes.preview({ profileId: 'm1', sql: 'CREATE INDEX by_total ON shop.orders (total)' }), /does not accept DDL/);
  assert.equal((await subject({ production: true, allowDdl: true }).changes.preview({ profileId: 'm1', sql: 'CREATE INDEX by_total ON shop.orders (total)' })).status, 'pending');
});

test('apply needs the SQL that was shown, commits once, and records who asked and who approved', async () => {
  const { changes, server, audit, approve } = subject();
  const plan = await changes.preview({ profileId: 'm1', sql: UPDATE });
  await assert.rejects(changes.apply(plan.id), /not the change that was shown/);
  await assert.rejects(changes.apply(plan.id, { sqlHash: sha256(`${plan.sql} `) }), /not the change that was shown/);
  const applied = await approve(plan, { approvedBy: 'desktop' });
  assert.deepEqual([applied.status, applied.affectedRows, applied.binlog], ['applied', 2, { file: 'binlog.000002', position: 1234 }]);
  const writes = server.writes();
  assert.equal(writes.at(-1).startsWith('SHOW'), true);
  assert.ok(writes.includes('COMMIT'));
  const timeouts = server.log.filter(entry => entry[0] === 'write' && entry[1] === 'COMMIT').map(entry => entry[2]);
  assert.deepEqual(timeouts, [120000]);
  const commits = writes.filter(sql => sql === 'COMMIT').length;
  assert.equal((await approve(plan)).status, 'applied');
  assert.equal(server.writes().filter(sql => sql === 'COMMIT').length, commits, 'applying again writes nothing');
  const entry = audit.find(item => item.action === 'MySQL change applied');
  assert.deepEqual([entry.details.requestedBy, entry.details.approvedBy, entry.actor], ['mcp', 'desktop', undefined]);
});

test('apply rolls back when the rows changed, grew, or would get other values than rehearsed', async () => {
  const cases = [
    [state => { state.rows = [...state.rows, ['3', 'e@f.cl', '30.00', 'x']]; }, /changed since it was rehearsed/],
    [state => { state.rows = [state.rows[0], ['2', 'c@d.cl', '99.00', 'x']]; }, /changed since it was rehearsed/],
    [state => { state.affected = () => 5; }, /would change 5 rows/],
    [state => { state.after = rows => rows.map(row => [row[0], row[1], 'EVIL', 'x']); }, /other values than in its rehearsal/],
  ];
  for (const [change, message] of cases) {
    const server = fakeServer();
    const { changes, approve } = subject({ server });
    const plan = await changes.preview({ profileId: 'm1', sql: UPDATE });
    change(server.state);
    const outcome = await approve(plan);
    assert.equal(outcome.status, 'aborted');
    assert.match(outcome.error, message);
    assert.ok(server.writes().at(-1) === 'ROLLBACK' && !server.writes().includes('COMMIT'));
  }
});

test('stored errors carry no values; reject, expiry, and the rules of now when applying', async () => {
  const server = fakeServer();
  const { changes, clock, profile, approve, audit } = subject({ server });
  const plan = await changes.preview({ profileId: 'm1', sql: UPDATE });
  const client = server.client;
  server.client = undefined;
  const failing = createMysqlChanges({
    resolveProfile: async () => profile, now: () => clock.now, store: { get: id => changes.get(id), save: value => value, list: () => changes.list() },
    createClient: () => ({ writeSession: async () => { throw Object.assign(new Error("MySQL request failed: Duplicate entry 'ana@example.cl'"), { kind: 'failed', mysqlCode: 'ER_DUP_ENTRY' }); } }),
  });
  const failed = await failing.apply(plan.id, { sqlHash: sha256(plan.sql) });
  assert.equal(failed.status, 'failed');
  assert.ok(!failed.error.includes('ana@example.cl'));
  server.client = client;

  const second = await changes.preview({ profileId: 'm1', sql: 'UPDATE shop.orders SET total = 1 WHERE id < 3' });
  profile.agentSchemas = ['app'];
  await assert.rejects(approve(second), { kind: 'schema_not_allowed' }, 'a narrower list covers pending plans');
  profile.agentSchemas = null;
  profile.policy = policyOf(2);
  await assert.rejects(approve(second), { kind: 'policy' });
  profile.policy = policyOf(3);
  assert.equal(changes.reject(second.id).status, 'rejected');
  assert.equal((await approve(second)).status, 'rejected');
  assert.ok(audit.some(entry => entry.action === 'MySQL change rejected'));

  const third = await changes.preview({ profileId: 'm1', sql: 'UPDATE shop.orders SET total = 2 WHERE id < 3' });
  clock.now += 25 * 60 * 60 * 1000;
  assert.equal(changes.get(third.id).status, 'expired');
});

test('at most a few pending changes per connection; the file keeps every pending one, readable only by this user', async () => {
  const { changes } = subject();
  for (let index = 0; index < MAX_PENDING; index++) await changes.preview({ profileId: 'm1', sql: `UPDATE shop.orders SET total = ${index} WHERE id < 3` });
  await assert.rejects(changes.preview({ profileId: 'm1', sql: UPDATE }), { kind: 'busy' });

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-changes-'));
  try {
    const file = path.join(directory, 'mysql-changes.json');
    const store = createFileStore(file);
    store.save({ id: 'keep', status: 'pending', createdAt: '2026-01-01' });
    for (let index = 0; index < 205; index++) store.save({ id: `done-${index}`, status: 'applied', createdAt: '2026-01-02' });
    const kept = store.list();
    assert.equal(kept.length, 200);
    assert.ok(kept.some(plan => plan.id === 'keep'), 'old pending plans are never pushed out by new ones');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

test('a deleted connection (#556): its pending plans are cancelled and audited, orphans stop being pending, and none can be applied', async () => {
  const { memoryUndoStore } = require('./undoStore');
  const undo = memoryUndoStore();
  const audit = [];
  let exists = true;
  const profile = { policy: policyOf(3), writer: { user: 'kua_rw', password: 'w' }, allowDdl: false, maskColumns: [], agentSchemas: null };
  const changes = createMysqlChanges({
    resolveProfile: async () => { if (!exists) throw Object.assign(new Error('Credential profile not found'), { kind: 'not_found' }); return profile; },
    createClient: fakeServer().client, undo, audit: { log: entry => audit.push(entry) }, now: () => 1_000_000,
  });
  const first = await changes.preview({ profileId: 'gone', sql: UPDATE });
  const other = await changes.preview({ profileId: 'kept', sql: UPDATE });
  undo.save(first.id, { kind: 'inverse', sql: 'x' });
  undo.save(other.id, { kind: 'inverse', sql: 'y' });

  assert.deepEqual(changes.forgetConnection('gone'), { cancelled: 1 });
  assert.deepEqual([changes.get(first.id).status, changes.get(first.id).cancelReason], ['cancelled', 'connection_deleted']);
  assert.equal(changes.get(other.id).status, 'pending');
  assert.equal(undo.load(first.id), null, 'its undo is dropped');
  assert.ok(undo.load(other.id), 'another connection keeps its undo');
  const logged = audit.find(entry => entry.action === 'MySQL change cancelled');
  assert.deepEqual([logged.resource, logged.details.reason, logged.level], ['gone', 'connection_deleted', 'warning']);
  assert.equal(changes.list({ status: 'pending' }).length, 1);
  // A cancelled plan is final: applying returns it unchanged.
  assert.equal((await changes.apply(first.id, { sqlHash: sha256(first.sql) })).status, 'cancelled');

  // A plan orphaned before this fix: cancelled once the list of connections no longer has it.
  assert.equal(changes.cancelOrphans(['kept']), 0);
  assert.equal(changes.cancelOrphans([]), 1);
  assert.equal(changes.get(other.id).status, 'cancelled');

  // And if the connection disappears between the list and the approval, applying cancels instead.
  exists = true;
  const late = await changes.preview({ profileId: 'kept', sql: UPDATE });
  exists = false;
  await assert.rejects(changes.apply(late.id, { sqlHash: sha256(late.sql) }), { kind: 'not_found', message: /was deleted/ });
  assert.equal(changes.get(late.id).status, 'cancelled');
});

test('PostgreSQL changes (#546) go through their own checks, with the same approval and undo', async () => {
  const calls = [];
  const table = { schema: 'shop', name: 'orders', primaryKey: ['id'], keyKind: 'primary', columns: [{ name: 'id' }, { name: 'total' }] };
  const parsed = { op: 'update', where: 'id = 1', sql: 'UPDATE shop.orders SET total = 0 WHERE id = 1' };
  let applyError = null;
  const postgres = {
    preparePostgresChange: async ({ sql }) => { calls.push(`prepare ${sql}`); return { parsed, table, triggers: [], cascades: [] }; },
    rehearsePostgresChange: async () => ({ affectedRows: 1, undo: true, fingerprint: { before: 'b', after: 'a' }, dryRun: { available: true, affectedRows: 1, before: null, after: null } }),
    countPostgresChange: async () => 1,
    applyPostgresChange: async ({ plan }) => {
      calls.push(`apply ${plan.fingerprint.before}`);
      if (applyError) throw applyError;
      return { rows: 1, inverse: [{ op: 'update', key: { id: '1' }, set: { total: '10' }, original: { total: '0' } }] };
    },
    currentTable: async () => table,
    applyPostgresUndo: async ({ edits }) => { calls.push(`undo ${edits.length}`); return { counts: { update: 1, insert: 0, delete: 0 } }; },
    undoStatements: () => 'UPDATE "shop"."orders" SET "total" = $1 WHERE "id" = $2;',
  };
  const profile = { engine: 'postgres', policy: policyOf(3), writer: { user: 'rw' }, agentSchemas: ['shop'] };
  const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient: () => ({}), postgres });

  const plan = await changes.preview({ profileId: 'pg', sql: parsed.sql });
  assert.deepEqual([plan.engine, plan.status, plan.kind, plan.expectedRows, plan.canApply], ['postgres', 'pending', 'update', 1, true]);
  await assert.rejects(changes.apply(plan.id, { sqlHash: sha256('other') }), { kind: 'invalid_query' });
  const applied = await changes.apply(plan.id, { sqlHash: sha256(plan.sql) });
  assert.equal(applied.status, 'applied');
  assert.deepEqual(applied.undo, { available: true, rows: 1 });
  assert.deepEqual(calls, [`prepare ${parsed.sql}`, `prepare ${parsed.sql}`, 'apply b'], 'checked again when approved');

  const undo = await changes.revert(plan.id);
  assert.equal(undo.revertOf, plan.id);
  assert.equal(changes.get(undo.id).sql, undefined, 'the undo statement is sealed, not in the plan file');
  const shown = changes.reveal(undo);
  assert.match(shown.sql, /UPDATE "shop"/);
  assert.equal((await changes.apply(undo.id, { sqlHash: sha256(shown.sql) })).status, 'applied');
  assert.equal(calls.at(-1), 'undo 1');

  applyError = Object.assign(new Error('The rows this change touches changed since it was rehearsed.'), { kind: 'row_changed' });
  const stale = await changes.preview({ profileId: 'pg', sql: parsed.sql });
  assert.equal((await changes.apply(stale.id, { sqlHash: sha256(stale.sql) })).status, 'aborted');

  profile.writer = null;
  const counted = await changes.preview({ profileId: 'pg', sql: parsed.sql });
  assert.deepEqual([counted.canApply, counted.dryRun.reason, counted.expectedRows], [false, 'no_writer', 1]);
  await assert.rejects(changes.apply(counted.id, { sqlHash: sha256(counted.sql) }), { kind: 'no_writer' });
});

/** A server whose settings SET PERSIST changes, and whose ANALYZE can fail in its answer. */
function settingsServer({ version = '8.4.13', engine = 'mysql', maintenance = 'OK' } = {}) {
  const values = { max_connections: '151' };
  const run = [];
  const query = async (sql, params = []) => {
    run.push(sql);
    if (sql.startsWith('SHOW GLOBAL VARIABLES')) return values[params[0]] === undefined ? [] : [{ Variable_name: params[0], Value: values[params[0]] }];
    const set = /^SET PERSIST (\w+) = (\S+)$/.exec(sql);
    if (set) { [, , values[set[1]]] = set; return { affectedRows: 0 }; }
    if (/^(ANALYZE|OPTIMIZE)/.test(sql)) return maintenance === 'OK' ? [{ Msg_type: 'status', Msg_text: 'OK' }] : [{ Msg_type: 'Error', Msg_text: "Duplicate entry 'SECRET'" }, { Msg_type: 'status', Msg_text: 'Operation failed' }];
    if (sql.includes('information_schema.TABLES')) return [{ engine: 'InnoDB', type: 'BASE TABLE', rowsEstimate: 40, dataBytes: 1, indexBytes: 0 }];
    return [];
  };
  const session = async fn => fn(query, { version, engine });
  return { values, run, client: () => ({ session, writeSession: session }) };
}

test('SET PERSIST: shows the value it replaces, aborts if it moved, and can be undone (#541)', async () => {
  const server = settingsServer();
  const { changes, approve, profile } = subject({ server });
  const plan = await changes.preview({ profileId: 'm1', sql: 'SET PERSIST max_connections = 300' });
  assert.deepEqual([plan.setting, plan.risk.level, plan.risk.reasons, plan.notes], [{ variable: 'max_connections', before: '151', value: '300' }, 'high', ['server_setting'], ['server_setting']]);
  assert.equal(server.values.max_connections, '151', 'a preview changes nothing');
  server.values.max_connections = '200';
  assert.equal((await approve(plan)).status, 'aborted');
  assert.equal(server.values.max_connections, '200');

  const again = await approve(await changes.preview({ profileId: 'm1', sql: 'SET PERSIST max_connections = 300' }));
  assert.deepEqual([again.status, again.undo.available, server.values.max_connections], ['applied', true, '300']);
  const undo = changes.reveal(await changes.revert(again.id));
  assert.equal(undo.sql, 'SET PERSIST max_connections = 200');
  assert.equal(undo.warnings, undefined);
  assert.equal((await approve(undo)).status, 'applied');
  assert.equal(server.values.max_connections, '200');

  await assert.rejects(changes.preview({ profileId: 'm1', sql: 'SET PERSIST max_connections = 200' }), /already 200/);
  profile.agentSchemas = ['shop'];
  await assert.rejects(changes.preview({ profileId: 'm1', sql: 'SET PERSIST max_connections = 400' }), { kind: 'schema_not_allowed' });
  await assert.rejects(subject({ server: settingsServer({ engine: 'mariadb', version: '11.4.2-MariaDB' }) }).changes.preview({ profileId: 'm1', sql: 'SET PERSIST max_connections = 300' }), /no SET PERSIST/);
  await assert.rejects(subject({ server, production: true }).changes.preview({ profileId: 'm1', sql: 'SET PERSIST max_connections = 300' }), { kind: 'policy' });
});

test('ANALYZE that fails in its answer is a failure, without its message (#541)', async () => {
  const good = subject({ server: settingsServer() });
  const plan = await good.changes.preview({ profileId: 'm1', sql: 'ANALYZE TABLE shop.orders' });
  assert.equal(plan.risk.level, 'low');
  assert.equal((await good.approve(plan)).status, 'applied');
  const bad = subject({ server: settingsServer({ maintenance: 'bad' }) });
  const failed = await bad.approve(await bad.changes.preview({ profileId: 'm1', sql: 'OPTIMIZE TABLE shop.orders' }));
  assert.equal(failed.status, 'failed');
  assert.ok(!JSON.stringify(failed).includes('SECRET'));
});

test('the person turns a suggestion into a request whatever the agent level; a forged plan does not pass (#541)', async () => {
  const store = memoryStore();
  const { changes, approve, profile } = subject({ level: 0, agentSchemas: ['hr'], server: settingsServer(), store });
  const plan = await changes.requestSuggestion({ profileId: 'm1', sql: 'ANALYZE TABLE shop.orders', reason: 'r' });
  assert.equal(plan.requestedBy, 'ui');
  assert.equal((await changes.requestSuggestion({ profileId: 'm1', sql: 'ANALYZE TABLE shop.orders' })).id, plan.id, 'asked twice, one request');
  store.save({ ...plan, id: 'forged', sql: 'DROP INDEX a ON shop.orders' });
  await assert.rejects(changes.apply('forged', { sqlHash: sha256('DROP INDEX a ON shop.orders') }), { kind: 'policy' });
  assert.equal((await approve(plan)).status, 'applied');
  await assert.rejects(changes.requestSuggestion({ profileId: 'm1', sql: 'DELETE FROM shop.orders WHERE id = 1' }), /no changes to rows/);
  profile.policy.production = true;
  await assert.rejects(changes.requestSuggestion({ profileId: 'm1', sql: 'ANALYZE TABLE shop.orders' }), { kind: 'invalid_request' });
  profile.writer = null;
  await assert.rejects(changes.requestSuggestion({ profileId: 'm1', sql: 'ANALYZE TABLE shop.orders' }), { kind: 'no_writer' });
});
