'use strict';
// The data viewer's edits (#557) against real servers, as lib/databases/rows.integration.test.js:
// MySQL and MariaDB from KUA_MYSQL_IT, PostgreSQL from KUA_POSTGRES_IT; skipped when neither is set.
// Each test creates and drops its own schema and write user.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { applyEdits } = require('./edits');
const { readRows, readCell, tableFromSchema } = require('./rows');

const parse = value => String(value || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const MYSQL = parse(process.env.KUA_MYSQL_IT);
const POSTGRES = parse(process.env.KUA_POSTGRES_IT);

const LONG = 'ñ'.repeat(2500);

async function row(client, engine, table, id) {
  const page = await readRows(client.viewerSession, engine, table, { filters: [{ column: 'id', op: 'eq', value: String(id) }] });
  return page.rows[0] ? Object.fromEntries(page.columns.map((column, index) => [column.name, page.rows[0][index]])) : null;
}

async function checkEdits(client, engine, schema, reads) {
  const described = await reads.readSchema(client.session, schema);
  const table = tableFromSchema(described, 'customers');
  const before = await row(client, engine, table, 1);

  // An update checks what the person saw, exact for text, dates, decimals and JSON.
  const seen = { email: before.email, joined: before.joined, balance: before.balance, prefs: before.prefs };
  const done = await applyEdits(client.writeSession, engine, table, [
    { op: 'update', key: { id: '1' }, set: { city: "O'Higgins", balance: '10.50' }, original: seen },
    { op: 'insert', values: { email: 'nueva@example.com', city: 'Talca', joined: '2026-12-24 10:00:00', balance: '0.00' } },
  ]);
  assert.deepEqual(done.counts, { update: 1, insert: 1, delete: 0 });
  const after = await row(client, engine, table, 1);
  assert.equal(after.city, "O'Higgins");
  assert.equal(after.balance, '10.50');

  // The same edit again is stale: nothing is applied, the insert of a second row included.
  await assert.rejects(applyEdits(client.writeSession, engine, table, [
    { op: 'insert', values: { email: 'otra@example.com', city: 'Talca', joined: '2026-12-24 10:00:00', balance: '0.00' } },
    { op: 'update', key: { id: '1' }, set: { city: 'Curicó' }, original: { ...seen, city: before.city } },
  ]), { kind: 'row_changed', index: 1 });
  const stray = await readRows(client.viewerSession, engine, table, { filters: [{ column: 'email', op: 'eq', value: 'otra@example.com' }] });
  assert.equal(stray.rows.length, 0);

  // A long value is read whole before editing; a cut value is never written back.
  const cell = await readCell(client.viewerSession, engine, table, { key: { id: '2' }, column: 'notes' });
  assert.equal(cell.value, LONG);

  // Undo puts back the first row exactly and drops the new one.
  const undone = await applyEdits(client.writeSession, engine, table, done.inverse);
  assert.deepEqual(undone.counts, { update: 1, insert: 0, delete: 1 });
  assert.deepEqual(await row(client, engine, table, 1), before);
  const left = await readRows(client.viewerSession, engine, table, { filters: [{ column: 'email', op: 'eq', value: 'nueva@example.com' }] });
  assert.equal(left.rows.length, 0);

  // A deleted row comes back whole with its own key, the long text and the JSON included.
  const whole = await row(client, engine, table, 2);
  const deleted = await applyEdits(client.writeSession, engine, table, [{ op: 'delete', key: { id: '2' }, original: { email: whole.email } }]);
  assert.equal(await row(client, engine, table, 2), null);
  await applyEdits(client.writeSession, engine, table, deleted.inverse);
  assert.deepEqual(await row(client, engine, table, 2), whole);
  assert.equal((await readCell(client.viewerSession, engine, table, { key: { id: '2' }, column: 'notes' })).value, LONG);

  // A foreign key refuses the delete of a referenced row, and says which constraint.
  await assert.rejects(applyEdits(client.writeSession, engine, table, [{ op: 'delete', key: { id: '1' } }]), error => {
    assert.match(error.message, /orders_customer/);
    return true;
  });
}

for (const server of MYSQL) {
  test(`data viewer edits against ${server.name} (#557)`, async () => {
    const mysql = require('mysql2/promise');
    const { createMysqlClient } = require('../mysql/client');
    const reads = require('../mysql/structure');
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_edits_${suffix}`;
    const writer = `kua_edits_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const root = await mysql.createConnection({ host: server.host, port: server.port, user: 'root', password: process.env.KUA_MYSQL_IT_ROOT_PASSWORD || '', ssl: { rejectUnauthorized: false }, charset: 'utf8mb4' });
    try {
      await root.query(`CREATE DATABASE ${schema} CHARACTER SET utf8mb4`);
      await root.query(`CREATE TABLE ${schema}.customers (id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(255) NULL, city VARCHAR(40) NOT NULL, joined DATETIME NOT NULL, balance DECIMAL(10,2) NOT NULL, prefs JSON NULL, notes TEXT NULL)`);
      await root.query(`INSERT INTO ${schema}.customers (email, city, joined, balance, prefs, notes) VALUES ('ana@example.com', 'Talca', '2025-01-02 03:04:05', 1.25, '{"tier": "vip"}', NULL), (NULL, 'Arica', '2025-02-03 04:05:06', 0, '[1, 2]', ?)`, [LONG]);
      await root.query(`CREATE TABLE ${schema}.orders (id INT PRIMARY KEY, customer_id INT NOT NULL, CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES ${schema}.customers (id))`);
      await root.query(`INSERT INTO ${schema}.orders VALUES (1, 1)`);
      await root.query(`CREATE USER '${writer}'@'%' IDENTIFIED BY '${password}'`);
      await root.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.* TO '${writer}'@'%'`);
      const client = createMysqlClient({ host: server.host, port: server.port, user: writer, password, tls: 'off', writer: { user: writer, password } }, {
        connect: options => mysql.createConnection({ ...options, ssl: { rejectUnauthorized: false } }),
      });
      await checkEdits(client, 'mysql', schema, reads);
    } finally {
      await root.query(`DROP DATABASE IF EXISTS ${schema}`).catch(() => {});
      await root.query(`DROP USER IF EXISTS '${writer}'@'%'`).catch(() => {});
      await root.end();
    }
  });
}

for (const server of POSTGRES) {
  test(`data viewer edits against ${server.name} (#557)`, async () => {
    const { Client } = require('pg');
    const { createPostgresClient } = require('../postgres/client');
    const reads = require('../postgres/structure');
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_edits_${suffix}`;
    const writer = `kua_edits_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const root = new Client({ host: server.host, port: server.port, user: 'postgres', password: process.env.KUA_POSTGRES_IT_PASSWORD || '', database: 'postgres' });
    await root.connect();
    try {
      await root.query(`CREATE SCHEMA ${schema}`);
      await root.query(`CREATE TABLE ${schema}.customers (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text, city text NOT NULL, joined timestamptz NOT NULL, balance numeric(10,2) NOT NULL, prefs jsonb, notes text)`);
      await root.query(`INSERT INTO ${schema}.customers (email, city, joined, balance, prefs, notes) VALUES ('ana@example.com', 'Talca', '2025-01-02 03:04:05.123456+00', 1.25, '{"tier": "vip"}', NULL), (NULL, 'Arica', '2025-02-03 04:05:06+00', 0, '[1, 2]', $1)`, [LONG]);
      await root.query(`CREATE TABLE ${schema}.orders (id int PRIMARY KEY, customer_id int NOT NULL CONSTRAINT orders_customer REFERENCES ${schema}.customers (id))`);
      await root.query(`INSERT INTO ${schema}.orders VALUES (1, 1)`);
      await root.query(`CREATE ROLE ${writer} LOGIN PASSWORD '${password}'`);
      await root.query(`GRANT USAGE ON SCHEMA ${schema} TO ${writer}`);
      await root.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${writer}`);
      const client = createPostgresClient({ host: server.host, port: server.port, user: writer, password, tls: 'off', database: 'postgres', writer: { user: writer, password } });
      await checkEdits(client, 'postgres', schema, reads);
    } finally {
      await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await root.query(`DROP ROLE IF EXISTS ${writer}`).catch(() => {});
      await root.end();
    }
  });
}
