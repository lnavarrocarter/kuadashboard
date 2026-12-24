'use strict';
// Writes from the SQL editor (#560) against real servers, as edits.integration.test.js: MySQL and
// MariaDB from KUA_MYSQL_IT, PostgreSQL from KUA_POSTGRES_IT; skipped when neither is set.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { applyEdits } = require('./edits');
const { readRows, tableFromSchema } = require('./rows');
const { parseWriteStatement, runSqlWrite } = require('./sqlWrites');

const parse = value => String(value || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const MYSQL = parse(process.env.KUA_MYSQL_IT);
const POSTGRES = parse(process.env.KUA_POSTGRES_IT);
const LONG = 'ñ'.repeat(2500);

async function all(client, engine, table) {
  const page = await readRows(client.viewerSession, engine, table, { sort: { column: table.primaryKey[0], dir: 'asc' }, limit: 500 });
  return page.rows.map(row => Object.fromEntries(page.columns.map((column, index) => [column.name, row[index]])));
}

async function checkSqlWrites(client, engine, schema, reads) {
  const described = await reads.readSchema(client.session, schema);
  const customers = tableFromSchema(described, 'customers');
  const orders = tableFromSchema(described, 'orders');
  const run = (table, sql, mode = 'preview', expect = null) => runSqlWrite(client.writeSession, engine, { parsed: parseWriteStatement(engine, sql), table, schema, mode, expect });
  const start = await all(client, engine, customers);

  // The preview shows the rows before and after, and changes nothing.
  const preview = await run(customers, "UPDATE customers SET city = 'Curicó', balance = balance + 1 WHERE city IN ('Talca', 'Arica')");
  assert.equal(preview.rows, 2);
  assert.equal(preview.undo, true);
  assert.equal(preview.before.length, 2);
  assert.ok(preview.after.every(row => row.includes('Curicó')));
  assert.deepEqual(await all(client, engine, customers), start);

  // Apply holds to the count the person saw.
  await assert.rejects(run(customers, "UPDATE customers SET city = 'Curicó' WHERE city IN ('Talca', 'Arica')", 'apply', 1), { kind: 'row_changed' });
  assert.deepEqual(await all(client, engine, customers), start);
  const updated = await run(customers, "UPDATE customers SET city = 'Curicó', balance = balance + 1 WHERE city IN ('Talca', 'Arica')", 'apply', 2);
  assert.equal(updated.rows, 2);
  assert.equal((await all(client, engine, customers)).filter(row => row.city === 'Curicó').length, 2);
  await applyEdits(client.writeSession, engine, customers, updated.inverse);
  assert.deepEqual(await all(client, engine, customers), start);

  // A delete comes back whole, long text and JSON included.
  const deleted = await run(customers, 'DELETE FROM customers WHERE id = 2', 'apply', 1);
  assert.equal((await all(client, engine, customers)).length, start.length - 1);
  await applyEdits(client.writeSession, engine, customers, deleted.inverse);
  assert.deepEqual(await all(client, engine, customers), start);

  // An insert with a generated key, and one with keys in the values, are undone by their keys.
  const inserted = await run(customers, "INSERT INTO customers (email, city, joined, balance) VALUES ('nueva@example.com', 'Linares', '2026-12-24 10:00:00', 0)", 'apply', 1);
  assert.equal(inserted.rows, 1);
  assert.equal(inserted.inverse.length, 1);
  await applyEdits(client.writeSession, engine, customers, inserted.inverse);
  assert.deepEqual(await all(client, engine, customers), start);
  const keyed = await run(orders, 'INSERT INTO orders (id, customer_id) VALUES (10, 1), (11, 2)', 'apply', 2);
  assert.deepEqual(keyed.inverse.map(edit => edit.key.id), ['10', '11']);
  await applyEdits(client.writeSession, engine, orders, keyed.inverse);
  assert.equal((await all(client, engine, orders)).length, 1);

  // What KUA could not undo exactly is refused before anything runs.
  await assert.rejects(run(customers, 'UPDATE customers SET id = 99 WHERE id = 1'), { kind: 'invalid_request' });
  await assert.rejects(run(tableFromSchema(described, 'log'), "DELETE FROM log WHERE line = 'x'"), { kind: 'invalid_request' });
  // The server's own refusal reaches the person, and nothing is applied.
  await assert.rejects(run(customers, 'DELETE FROM customers WHERE id = 1', 'apply', 1), error => {
    assert.match(error.serverMessage || error.message, /orders_customer/);
    return true;
  });
  assert.deepEqual(await all(client, engine, customers), start);
}

for (const server of MYSQL) {
  test(`SQL editor writes against ${server.name} (#560)`, async () => {
    const mysql = require('mysql2/promise');
    const { createMysqlClient } = require('../mysql/client');
    const reads = require('../mysql/structure');
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_sqlw_${suffix}`;
    const writer = `kua_sqlw_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const root = await mysql.createConnection({ host: server.host, port: server.port, user: 'root', password: process.env.KUA_MYSQL_IT_ROOT_PASSWORD || '', ssl: { rejectUnauthorized: false }, charset: 'utf8mb4' });
    try {
      await root.query(`CREATE DATABASE ${schema} CHARACTER SET utf8mb4`);
      await root.query(`CREATE TABLE ${schema}.customers (id INT AUTO_INCREMENT PRIMARY KEY, email VARCHAR(255) NULL, city VARCHAR(40) NOT NULL, joined DATETIME NOT NULL, balance DECIMAL(10,2) NOT NULL, prefs JSON NULL, notes TEXT NULL)`);
      await root.query(`INSERT INTO ${schema}.customers (email, city, joined, balance, prefs, notes) VALUES ('ana@example.com', 'Talca', '2025-01-02 03:04:05', 1.25, '{"tier": "vip"}', NULL), (NULL, 'Arica', '2025-02-03 04:05:06', 0, '[1, 2]', ?)`, [LONG]);
      await root.query(`CREATE TABLE ${schema}.orders (id INT PRIMARY KEY, customer_id INT NOT NULL, CONSTRAINT orders_customer FOREIGN KEY (customer_id) REFERENCES ${schema}.customers (id))`);
      await root.query(`INSERT INTO ${schema}.orders VALUES (1, 1)`);
      await root.query(`CREATE TABLE ${schema}.log (line TEXT)`);
      await root.query(`CREATE USER '${writer}'@'%' IDENTIFIED BY '${password}'`);
      await root.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.* TO '${writer}'@'%'`);
      const client = createMysqlClient({ host: server.host, port: server.port, user: writer, password, tls: 'off', writer: { user: writer, password } }, {
        connect: options => mysql.createConnection({ ...options, ssl: { rejectUnauthorized: false } }),
      });
      await checkSqlWrites(client, 'mysql', schema, reads);
    } finally {
      await root.query(`DROP DATABASE IF EXISTS ${schema}`).catch(() => {});
      await root.query(`DROP USER IF EXISTS '${writer}'@'%'`).catch(() => {});
      await root.end();
    }
  });
}

for (const server of POSTGRES) {
  test(`SQL editor writes against ${server.name} (#560)`, async () => {
    const { Client } = require('pg');
    const { createPostgresClient } = require('../postgres/client');
    const reads = require('../postgres/structure');
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_sqlw_${suffix}`;
    const writer = `kua_sqlw_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const root = new Client({ host: server.host, port: server.port, user: 'postgres', password: process.env.KUA_POSTGRES_IT_PASSWORD || '', database: 'postgres' });
    await root.connect();
    try {
      await root.query(`CREATE SCHEMA ${schema}`);
      await root.query(`CREATE TABLE ${schema}.customers (id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text, city text NOT NULL, joined timestamptz NOT NULL, balance numeric(10,2) NOT NULL, prefs jsonb, notes text)`);
      await root.query(`INSERT INTO ${schema}.customers (email, city, joined, balance, prefs, notes) VALUES ('ana@example.com', 'Talca', '2025-01-02 03:04:05.123456+00', 1.25, '{"tier": "vip"}', NULL), (NULL, 'Arica', '2025-02-03 04:05:06+00', 0, '[1, 2]', $1)`, [LONG]);
      await root.query(`CREATE TABLE ${schema}.orders (id int PRIMARY KEY, customer_id int NOT NULL CONSTRAINT orders_customer REFERENCES ${schema}.customers (id))`);
      await root.query(`INSERT INTO ${schema}.orders VALUES (1, 1)`);
      await root.query(`CREATE TABLE ${schema}.log (line text)`);
      await root.query(`CREATE ROLE ${writer} LOGIN PASSWORD '${password}'`);
      await root.query(`GRANT USAGE ON SCHEMA ${schema} TO ${writer}`);
      await root.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${writer}`);
      const client = createPostgresClient({ host: server.host, port: server.port, user: writer, password, tls: 'off', database: 'postgres', writer: { user: writer, password } });
      await checkSqlWrites(client, 'postgres', schema, reads);
    } finally {
      await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await root.query(`DROP ROLE IF EXISTS ${writer}`).catch(() => {});
      await root.end();
    }
  });
}
