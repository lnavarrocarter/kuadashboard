'use strict';
// SQLite level 3 (#549) on a real file: an agent proposes one INSERT, UPDATE or DELETE, rehearsed in
// the writer and rolled back; it is approved by hash, applied after a copy of the file, aborted when
// the rows changed, and undone. Without changes allowed on the connection, nothing can be applied.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createSqliteClient } = require('./client');
const { createMysqlChanges, memoryStore, sha256 } = require('../mysql/changes');
const { memoryUndoStore } = require('../mysql/undoStore');

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-sqlite-changes-'));
  const file = path.join(dir, 'shop.db');
  const db = new Database(file);
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT, plan TEXT);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER REFERENCES customers(id) ON DELETE CASCADE, total INTEGER);
    CREATE TABLE audit (n INTEGER);
    CREATE TRIGGER customers_audit AFTER UPDATE ON customers BEGIN INSERT INTO audit VALUES (NEW.id); END;
    INSERT INTO customers (email, plan) VALUES ('ana@example.com', 'free'), ('bea@example.com', 'free'), ('cai@example.com', 'pro');
    INSERT INTO orders (customer_id, total) VALUES (1, 10);`);
  db.close();
  const read = sql => { const handle = new Database(file, { readonly: true }); try { return handle.prepare(sql).raw().all(); } finally { handle.close(); } };
  return { dir, file, read };
}

const policy = { level: 3, id: 'request-writes', production: false, writeApproval: 'kua-ui' };

test('SQLite level 3: proposed, rehearsed and rolled back, approved by hash after a copy, aborted when rows change, undone', async () => {
  const { file, read } = fixture();
  const backups = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-sqlite-change-copies-'));
  const profile = { engine: 'sqlite', file, policy, writer: { user: 'KUA' }, maskColumns: [], agentSchemas: null };
  const undo = memoryUndoStore();
  const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient: p => createSqliteClient(p, { dataDirs: [], backups: { dir: backups } }), store: memoryStore(), undo });
  const approve = async plan => changes.apply(plan.id, { sqlHash: sha256(changes.reveal(changes.get(plan.id)).sql) });

  const plan = await changes.preview({ profileId: 's', sql: "UPDATE customers SET plan = 'pro' WHERE plan = 'free'", reason: 'upgrade', actor: 'mcp' });
  assert.equal(plan.engine, 'sqlite');
  assert.equal(plan.expectedRows, 2);
  assert.equal(plan.dryRun.available, true);
  assert.deepEqual(plan.dryRun.before.columns.find(column => column.name === 'email'), { name: 'email', masked: true }, 'the agent sees emails masked');
  assert.deepEqual(plan.triggers, [{ name: 'customers_audit', timing: 'AFTER' }]);
  assert.deepEqual(read('SELECT plan FROM customers ORDER BY id').flat(), ['free', 'free', 'pro'], 'the rehearsal rolled back');
  assert.deepEqual(read('SELECT count(*) FROM audit').flat(), [0], 'the trigger rolled back with it');

  const applied = await approve(plan);
  assert.equal(applied.status, 'applied', applied.error);
  assert.equal(applied.affectedRows, 2);
  assert.deepEqual(read('SELECT plan FROM customers ORDER BY id').flat(), ['pro', 'pro', 'pro']);
  const copies = fs.readdirSync(backups);
  assert.equal(copies.length, 1, 'KUA copied the file first');
  const copy = new Database(path.join(backups, copies[0]), { readonly: true });
  assert.deepEqual(copy.prepare('SELECT plan FROM customers ORDER BY id').pluck().all(), ['free', 'free', 'pro']);
  copy.close();

  // The undo is a new plan, approved like any other, after another copy.
  const reverted = await approve(await changes.revert(plan.id));
  assert.equal(reverted.status, 'applied', reverted.error);
  assert.deepEqual(read('SELECT plan FROM customers ORDER BY id').flat(), ['free', 'free', 'pro']);
  assert.equal(fs.readdirSync(backups).length, 2);

  // Rows written between the request and the approval: nothing is applied.
  const stale = await changes.preview({ profileId: 's', sql: "UPDATE customers SET plan = 'team' WHERE id = 3", reason: 'x', actor: 'mcp' });
  const db = new Database(file);
  db.prepare("UPDATE customers SET plan = 'gone' WHERE id = 3").run();
  db.close();
  const aborted = await approve(stale);
  assert.equal(aborted.status, 'aborted');
  assert.deepEqual(read('SELECT plan FROM customers WHERE id = 3').flat(), ['gone']);

  // An insert gives its key back, so it can be undone too.
  const insert = await approve(await changes.preview({ profileId: 's', sql: "INSERT INTO customers (email, plan) VALUES ('dan@example.com', 'free')", reason: 'x', actor: 'mcp' }));
  assert.equal(insert.status, 'applied', insert.error);
  assert.equal(insert.undo.available, true);
  await approve(await changes.revert(insert.id));
  assert.deepEqual(read('SELECT count(*) FROM customers').flat(), [3]);

  // A delete that cascades says so, and keeps no undo.
  const cascade = await changes.preview({ profileId: 's', sql: 'DELETE FROM customers WHERE id = 1', reason: 'x', actor: 'mcp' });
  assert.deepEqual(cascade.cascades, [{ schema: 'main', table: 'orders', constraint: 'fk0', action: 'CASCADE' }]);
  const deleted = await approve(cascade);
  assert.equal(deleted.status, 'applied', deleted.error);
  assert.equal(deleted.undo.available, false);
  assert.deepEqual(read('SELECT count(*) FROM orders').flat(), [0]);
});

test('SQLite level 3 refuses what an agent may not ask, and holds changes when the file does not allow them', async () => {
  const { file, read } = fixture();
  const profile = { engine: 'sqlite', file, policy, writer: null, maskColumns: [], agentSchemas: null };
  const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient: p => createSqliteClient(p, { dataDirs: [] }), store: memoryStore(), undo: memoryUndoStore() });
  for (const [sql, pattern] of [
    ["UPDATE customers SET plan = (SELECT 'x') WHERE id = 1", /subquery/],
    ["UPDATE other.customers SET plan = 'x' WHERE id = 1", /one schema, main/],
    ['CREATE TABLE x (id INTEGER)', /DDL is not available/],
    ["INSERT OR REPLACE INTO customers (id, email) VALUES (1, 'x')", /OR …/],
    ["ATTACH DATABASE '/tmp/x.db' AS x", /./],
  ]) await assert.rejects(changes.preview({ profileId: 's', sql, reason: 'x', actor: 'mcp' }), pattern, sql);
  // Without changes allowed, the request is counted by the reader and cannot be approved.
  const plan = await changes.preview({ profileId: 's', sql: "UPDATE customers SET plan = 'pro' WHERE plan = 'free'", reason: 'x', actor: 'mcp' });
  assert.deepEqual([plan.canApply, plan.expectedRows, plan.dryRun.reason], [false, 2, 'no_writer']);
  await assert.rejects(changes.apply(plan.id, { sqlHash: sha256(changes.reveal(changes.get(plan.id)).sql) }), { kind: 'no_writer' });
  assert.deepEqual(read('SELECT plan FROM customers ORDER BY id').flat(), ['free', 'free', 'pro']);
});
