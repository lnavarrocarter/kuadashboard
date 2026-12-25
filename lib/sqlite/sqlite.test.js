'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { checkFile, createSqliteClient } = require('./client');
const { readHealth, readOverview, readSchema } = require('./structure');
const { evaluateSqliteAdvisor, readSqliteAdvisorFacts } = require('./advisor');
const { parseSqliteRead, runConsoleQuery } = require('../databases/console');
const { readRows, tableFromSchema } = require('../databases/rows');

function shop() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-sqlite-test-'));
  const file = path.join(dir, 'shop.db');
  const db = new Database(file);
  db.exec(`CREATE TABLE customers (id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT NOT NULL UNIQUE, city TEXT, big INTEGER, photo BLOB);
    CREATE INDEX customers_city ON customers (city);
    CREATE INDEX customers_city_email ON customers (city, email);
    CREATE TABLE orders (id INTEGER PRIMARY KEY, customer_id INTEGER NOT NULL REFERENCES customers, total REAL);
    CREATE TABLE notes (body TEXT);
    CREATE VIEW cities AS SELECT DISTINCT city FROM customers;
    INSERT INTO customers (email, city, big, photo) VALUES ('ana@example.com', 'Santiago', 9007199254740993, x'00ff'), ('bo@example.com', 'Valparaíso 50%', 1, NULL);
    INSERT INTO orders (customer_id, total) VALUES (1, 10.5);`);
  db.close();
  return { dir, file };
}

test('the file is checked before it is opened: absolute, SQLite, never KUA\'s own data', () => {
  const { dir, file } = shop();
  assert.equal(checkFile(file, { dataDirs: [] }).name, 'shop.db');
  assert.throws(() => checkFile('shop.db', { dataDirs: [] }), /absolute path/);
  assert.throws(() => checkFile(path.join(dir, 'missing.db'), { dataDirs: [] }), error => error.kind === 'not_found');
  assert.throws(() => checkFile(dir, { dataDirs: [] }), /not a file/);
  fs.writeFileSync(path.join(dir, 'notes.txt'), 'not a database at all');
  assert.throws(() => checkFile(path.join(dir, 'notes.txt'), { dataDirs: [] }), /not a SQLite database/);
  // KUA's folder, and a link that leads into it, are refused.
  assert.throws(() => checkFile(file, { dataDirs: [dir] }), error => error.kind === 'forbidden');
  assert.throws(() => checkFile(path.join(dir, 'missing.db'), { dataDirs: [dir] }), error => error.kind === 'forbidden');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-sqlite-link-'));
  fs.symlinkSync(file, path.join(outside, 'link.db'));
  assert.throws(() => checkFile(path.join(outside, 'link.db'), { dataDirs: [dir] }), error => error.kind === 'forbidden');
});

test('reads run in a read-only reader: nothing changes the file, and a slow statement ends with its process', async () => {
  const { file } = shop();
  const client = createSqliteClient({ file }, { dataDirs: [] });
  const rows = await client.session(query => query('SELECT big, photo FROM customers ORDER BY id'));
  // Integers past 2^53 arrive as text, blobs as Buffers.
  assert.equal(rows[0].big, '9007199254740993');
  assert.deepEqual(rows[0].photo, Buffer.from([0, 255]));
  for (const sql of ['DELETE FROM customers', "ATTACH DATABASE ':memory:' AS other", 'PRAGMA query_only = OFF', 'WITH x AS (SELECT 1) DELETE FROM orders RETURNING id']) {
    await assert.rejects(client.session(query => query(sql, [], { guard: true })), error => error.kind === 'invalid_query', sql);
  }
  // Even KUA's own statements cannot write: the file is opened read-only.
  await assert.rejects(client.session(query => query("INSERT INTO notes VALUES ('x') RETURNING body")), error => error.kind === 'forbidden');
  const slow = createSqliteClient({ file }, { dataDirs: [], timeoutMs: 300 });
  const started = Date.now();
  await assert.rejects(slow.session(query => query('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c')), error => error.kind === 'timeout');
  assert.ok(Date.now() - started < 3000);
  // max stops after that many rows.
  assert.equal((await client.session(query => query('WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM c', [], { max: 5 }))).length, 5);
});

test('a file another program is writing is read as of its last commit, and nothing breaks the program writing it', async () => {
  const { dir, file } = shop();
  const writer = new Database(file);
  writer.pragma('journal_mode = WAL');
  writer.exec("BEGIN IMMEDIATE; INSERT INTO notes VALUES ('not committed yet');");
  const client = createSqliteClient({ file }, { dataDirs: [] });
  assert.deepEqual(await client.session(query => query('SELECT count(*) AS n FROM notes')), [{ n: 0 }]);
  writer.exec('COMMIT');
  assert.deepEqual(await client.session(query => query('SELECT count(*) AS n FROM notes')), [{ n: 1 }]);
  writer.close();

  // A rollback-journal file inside another program's exclusive transaction: KUA reads the last
  // commit or answers busy, never the uncommitted row, and the program commits afterwards.
  const lockedFile = path.join(dir, 'locked.db');
  const locked = new Database(lockedFile);
  locked.exec("CREATE TABLE t (x); BEGIN EXCLUSIVE; INSERT INTO t VALUES (1);");
  const during = await createSqliteClient({ file: lockedFile }, { dataDirs: [] }).session(query => query('SELECT count(*) AS n FROM t')).catch(error => error.kind);
  assert.ok(during === 'busy' || during[0].n === 0, JSON.stringify(during));
  locked.exec('COMMIT');
  assert.deepEqual(await createSqliteClient({ file: lockedFile }, { dataDirs: [] }).session(query => query('SELECT count(*) AS n FROM t')), [{ n: 1 }]);
  locked.close();
});

test('structure: one schema, keys, indexes, foreign keys to the implicit key, views; health from the file\'s pages', async () => {
  const { file } = shop();
  const { session } = createSqliteClient({ file }, { dataDirs: [] });
  const overview = await readOverview(session);
  assert.equal(overview.server.engine, 'sqlite');
  assert.equal(overview.file.name, 'shop.db');
  assert.deepEqual(overview.schemas.items.map(schema => schema.name), ['main']);
  assert.deepEqual(overview.tables.items.map(table => `${table.name}:${table.type}`), ['cities:view', 'customers:table', 'notes:table', 'orders:table']);
  // No ANALYZE yet: no estimate, and KUA does not count rows.
  assert.equal(overview.tables.items.find(table => table.name === 'customers').estimatedRows, null);
  await assert.rejects(readSchema(session, 'temp'), error => error.kind === 'invalid_schema');

  const schema = await readSchema(session, 'main');
  const column = name => schema.columns.items.find(item => `${item.table}.${item.name}` === name);
  assert.deepEqual([column('customers.id').key, column('customers.id').extra, column('customers.id').nullable], ['PRI', 'autoincrement', false]);
  assert.equal(column('customers.email').key, 'UNI');
  assert.equal(column('customers.city').key, 'MUL');
  assert.equal(column('orders.id').extra, 'rowid');
  const keyOf = table => tableFromSchema(schema, table);
  assert.deepEqual(keyOf('customers').primaryKey, ['id']);
  assert.deepEqual(keyOf('notes').primaryKey, []);
  assert.deepEqual(schema.foreignKeys.items, [{ name: 'fk_orders_0', table: 'orders', columns: ['customer_id'], references: { schema: 'main', table: 'customers', columns: ['id'] }, onUpdate: 'NO ACTION', onDelete: 'NO ACTION' }]);

  const health = await readHealth(session);
  assert.equal(health.status.journalMode, 'delete');
  assert.equal(health.status.pageSize * health.status.pages, health.status.fileBytes);
  assert.equal(health.processes.reason, 'not_supported');
});

test('the person\'s viewer and SQL editor read SQLite rows; LIKE filters escape % and _', async () => {
  const { file } = shop();
  const client = createSqliteClient({ file }, { dataDirs: [] });
  const table = tableFromSchema(await readSchema(client.session, 'main'), 'customers');
  const page = await readRows(client.session, 'sqlite', table, { filters: [{ column: 'city', op: 'contains', value: '50%' }] });
  assert.deepEqual(page.rows.map(row => row[1]), ['bo@example.com']);
  assert.equal(page.columns.find(item => item.name === 'id').auto, true);
  assert.equal(page.rows[0][4], null);

  assert.deepEqual(parseSqliteRead('-- comment\n  select 1;'), { sql: 'select 1', statement: 'SELECT' });
  assert.throws(() => parseSqliteRead('PRAGMA table_info(customers)'), error => error.kind === 'invalid_query');
  assert.throws(() => parseSqliteRead('DELETE FROM customers'), error => error.kind === 'invalid_query');
  const answer = await runConsoleQuery(client.session, 'sqlite', { sql: 'SELECT id, email FROM customers ORDER BY id', limit: 1 });
  assert.equal(answer.statement, 'SELECT');
  assert.deepEqual(answer.rows, [[1, 'ana@example.com']]);
  assert.equal(answer.truncated, 'rows');
  // A statement that reads nothing, or changes rows behind a WITH, never runs.
  await assert.rejects(runConsoleQuery(client.session, 'sqlite', { sql: 'WITH x AS (SELECT 1) DELETE FROM orders' }), error => error.kind === 'invalid_query');
  await assert.rejects(runConsoleQuery(client.session, 'sqlite', { sql: 'SELECT 1', schema: 'other' }), error => error.kind === 'invalid_request');
});

test('advisor: foreign keys without an index, redundant indexes, tables without a key, and the file\'s free pages', async () => {
  const { file } = shop();
  const facts = await readSqliteAdvisorFacts(createSqliteClient({ file }, { dataDirs: [] }).session);
  const report = evaluateSqliteAdvisor({ facts });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual(byId.sqlite_fk_without_index.items, [{ table: 'orders', columns: 'customer_id', references: 'customers(id)' }]);
  assert.deepEqual(byId.sqlite_fk_without_index.suggestions, ['CREATE INDEX "orders_customer_id" ON "orders" ("customer_id")']);
  assert.deepEqual(byId.sqlite_redundant_index.items, [{ table: 'customers', index: 'customers_city', coveredBy: 'customers_city_email' }]);
  assert.deepEqual(byId.sqlite_no_primary_key.items.map(item => item.table), ['notes']);
  assert.ok(report.passed.includes('sqlite_free_pages') && report.passed.includes('sqlite_big_wal'));

  const freeFacts = { ...facts, health: { ...facts.health, status: { ...facts.health.status, fileBytes: 100 * 1024 * 1024, freeBytes: 40 * 1024 * 1024, freePages: 10240 } } };
  const free = evaluateSqliteAdvisor({ facts: freeFacts }).findings.find(item => item.id === 'sqlite_free_pages');
  assert.deepEqual([free.params.share, free.suggestions], [40, ['VACUUM']]);
});

test('the writer (#549): only with changes allowed, rolls back what it did not commit, refuses other statements, keeps five copies', async () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const Database = require('better-sqlite3');
  const { createSqliteClient: create, nextBackup: next, BACKUPS_KEPT: KEPT } = require('./client');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-sqlite-writer-'));
  const backups = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-sqlite-copies-'));
  const file = path.join(dir, 'w.db');
  const db = new Database(file);
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, n INTEGER); INSERT INTO t (n) VALUES (1);');
  db.close();
  const value = () => { const read = new Database(file, { readonly: true }); try { return read.prepare('SELECT n FROM t').pluck().get(); } finally { read.close(); } };
  await assert.rejects(create({ file }).writeSession(async () => {}), { kind: 'no_writer' });
  const client = create({ file, writer: { user: 'KUA' } }, { dataDirs: [], backups: { dir: backups } });
  // No COMMIT: the change is gone when the session ends.
  await client.writeSession(async query => {
    await query('BEGIN IMMEDIATE');
    assert.equal((await query('UPDATE t SET n = 5', [], { withCount: true })).count, 1);
  });
  assert.equal(value(), 1);
  // Only a transaction's statements, reads and one write: no PRAGMA, ATTACH or DDL.
  for (const sql of ['PRAGMA journal_mode = WAL', "ATTACH DATABASE ':memory:' AS x", 'DROP TABLE t', 'VACUUM']) {
    await assert.rejects(client.writeSession(query => query(sql)), { kind: 'invalid_query' }, sql);
  }
  // With backup: a copy of the file before anything runs, then the committed change.
  const server = await client.writeSession(async (query, info) => { await query('BEGIN IMMEDIATE'); await query('UPDATE t SET n = 7'); await query('COMMIT'); return info; }, { backup: true });
  assert.equal(value(), 7);
  const copy = new Database(server.backup, { readonly: true });
  assert.equal(copy.prepare('SELECT n FROM t').pluck().get(), 1);
  copy.close();
  // Copies past the limit go, oldest first.
  for (let n = 0; n < KEPT + 2; n += 1) fs.writeFileSync(next({ path: file, name: 'w.db' }, { dir: backups, now: new Date(Date.UTC(2026, 0, 1, 0, 0, n)) }), '');
  assert.equal(fs.readdirSync(backups).length, KEPT);
});
