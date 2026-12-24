'use strict';
// The data viewer's reader (#557) against real servers: MySQL and MariaDB from KUA_MYSQL_IT (see
// lib/mysql/changes.integration.test.js) and PostgreSQL from KUA_POSTGRES_IT (see
// lib/postgres/structure.integration.test.js). Skipped when neither is set. Each test creates and
// drops its own schema and read user.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { readRows, tableFromSchema } = require('./rows');

const parse = value => String(value || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const MYSQL = parse(process.env.KUA_MYSQL_IT);
const POSTGRES = parse(process.env.KUA_POSTGRES_IT);

// Rows with what a viewer must keep exact: a NULL, a quote, an underscore, a long text, binary.
const ROWS = Array.from({ length: 250 }, (_, index) => [index + 1, index % 50 === 0 ? null : `user_${index + 1}@example.com`, index % 3 === 0 ? 'Talca' : "O'Higgins"]);
const LONG = 'x'.repeat(3000);

async function checkPages(client, engine, schema, reads) {
  const described = await reads.readSchema(client.session, schema);
  const customers = tableFromSchema(described, 'customers');
  assert.deepEqual(customers.primaryKey, ['id']);

  // Every row exactly once over the pages, in key order.
  const seen = [];
  for (let offset = 0; ; offset += 100) {
    const page = await readRows(client.session, engine, customers, { limit: 100, offset });
    seen.push(...page.rows.map(row => Number(row[0])));
    if (!page.hasMore) break;
  }
  assert.deepEqual(seen, ROWS.map(row => row[0]));

  const quoted = await readRows(client.session, engine, customers, { filters: [{ column: 'city', op: 'eq', value: "O'Higgins" }], sort: { column: 'id', dir: 'desc' }, limit: 50 });
  assert.equal(Number(quoted.rows[0][0]), Math.max(...ROWS.filter(row => row[2] === "O'Higgins").map(row => row[0])));
  assert.ok(quoted.rows.every(row => row[2] === "O'Higgins"));
  // Wildcards are literal: unescaped, "r%1" and "s_r" would match most rows.
  for (const value of ['r%1', 's_r']) {
    const literal = await readRows(client.session, engine, customers, { filters: [{ column: 'email', op: 'contains', value }] });
    assert.equal(literal.rows.length, 0, value);
  }
  const underscore = await readRows(client.session, engine, customers, { filters: [{ column: 'email', op: 'startsWith', value: 'user_2' }], limit: 200 });
  assert.equal(underscore.rows.length, ROWS.filter(row => row[1]?.startsWith('user_2')).length);
  const nulls = await readRows(client.session, engine, customers, { filters: [{ column: 'email', op: 'isNull' }] });
  assert.deepEqual(nulls.rows.map(row => Number(row[0])), [1, 51, 101, 151, 201]);

  const notes = await readRows(client.session, engine, tableFromSchema(described, 'notes'), {});
  assert.equal(notes.rows[0][1].length, 2000);
  assert.deepEqual(notes.truncatedCells, [[0, 1, 3000]]);
  assert.equal(notes.rows[0][2], '0x00ff10');
  // A hostile name is refused before any SQL is sent.
  await assert.rejects(readRows(client.session, engine, customers, { sort: { column: 'id; DROP TABLE customers' } }), { kind: 'invalid_request' });
}

for (const server of MYSQL) {
  test(`data viewer rows against ${server.name} (#557)`, async () => {
    const mysql = require('mysql2/promise');
    const { createMysqlClient } = require('../mysql/client');
    const reads = require('../mysql/structure');
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_rows_${suffix}`;
    const reader = `kua_rows_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const root = await mysql.createConnection({ host: server.host, port: server.port, user: 'root', password: process.env.KUA_MYSQL_IT_ROOT_PASSWORD || '', ssl: { rejectUnauthorized: false }, multipleStatements: false });
    try {
      await root.query(`CREATE DATABASE ${schema}`);
      await root.query(`CREATE TABLE ${schema}.customers (id INT PRIMARY KEY, email VARCHAR(255) NULL, city VARCHAR(40) NOT NULL)`);
      await root.query(`INSERT INTO ${schema}.customers VALUES ?`, [ROWS]);
      await root.query(`CREATE TABLE ${schema}.notes (id INT PRIMARY KEY, body TEXT, raw VARBINARY(8))`);
      await root.query(`INSERT INTO ${schema}.notes VALUES (1, ?, UNHEX('00FF10'))`, [LONG]);
      await root.query(`CREATE USER '${reader}'@'%' IDENTIFIED BY '${password}'`);
      await root.query(`GRANT SELECT ON ${schema}.* TO '${reader}'@'%'`);
      const client = createMysqlClient({ host: server.host, port: server.port, user: reader, password, tls: 'off' }, {
        connect: options => mysql.createConnection({ ...options, ssl: { rejectUnauthorized: false } }),
      });
      await checkPages(client, 'mysql', schema, reads);
    } finally {
      await root.query(`DROP DATABASE IF EXISTS ${schema}`).catch(() => {});
      await root.query(`DROP USER IF EXISTS '${reader}'@'%'`).catch(() => {});
      await root.end();
    }
  });
}

for (const server of POSTGRES) {
  test(`data viewer rows against ${server.name} (#557)`, async () => {
    const { Client } = require('pg');
    const { createPostgresClient } = require('../postgres/client');
    const reads = require('../postgres/structure');
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_rows_${suffix}`;
    const reader = `kua_rows_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const root = new Client({ host: server.host, port: server.port, user: 'postgres', password: process.env.KUA_POSTGRES_IT_PASSWORD || '', database: 'postgres' });
    await root.connect();
    try {
      await root.query(`CREATE SCHEMA ${schema}`);
      await root.query(`CREATE TABLE ${schema}.customers (id int PRIMARY KEY, email text, city text NOT NULL)`);
      for (const row of ROWS) await root.query(`INSERT INTO ${schema}.customers VALUES ($1, $2, $3)`, row);
      await root.query(`CREATE TABLE ${schema}.notes (id int PRIMARY KEY, body text, raw bytea)`);
      await root.query(`INSERT INTO ${schema}.notes VALUES (1, $1, '\\x00ff10')`, [LONG]);
      await root.query(`CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`);
      await root.query(`GRANT USAGE ON SCHEMA ${schema} TO ${reader}`);
      await root.query(`GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${reader}`);
      const client = createPostgresClient({ host: server.host, port: server.port, user: reader, password, tls: 'off', database: 'postgres' });
      await checkPages(client, 'postgres', schema, reads);
    } finally {
      await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await root.query(`DROP ROLE IF EXISTS ${reader}`).catch(() => {});
      await root.end();
    }
  });
}
