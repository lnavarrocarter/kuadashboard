'use strict';
// The person's SQL editor (#560) against real servers, as lib/databases/rows.integration.test.js:
// MySQL and MariaDB from KUA_MYSQL_IT, PostgreSQL from KUA_POSTGRES_IT; skipped when neither is set.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { runConsoleQuery } = require('./console');

const parse = value => String(value || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const MYSQL = parse(process.env.KUA_MYSQL_IT);
const POSTGRES = parse(process.env.KUA_POSTGRES_IT);

for (const server of MYSQL) {
  test(`SQL editor against ${server.name} (#560)`, async () => {
    const mysql = require('mysql2/promise');
    const { createMysqlClient } = require('../mysql/client');
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_console_${suffix}`;
    const user = `kua_console_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const root = await mysql.createConnection({ host: server.host, port: server.port, user: 'root', password: process.env.KUA_MYSQL_IT_ROOT_PASSWORD || '', ssl: { rejectUnauthorized: false } });
    try {
      await root.query(`CREATE DATABASE ${schema}`);
      await root.query(`CREATE TABLE ${schema}.orders (id INT PRIMARY KEY, total DECIMAL(10,2), note VARCHAR(40), meta JSON)`);
      await root.query(`INSERT INTO ${schema}.orders VALUES ?`, [Array.from({ length: 30 }, (_, index) => [index + 1, (index + 1) * 1.5, index % 2 ? 'par' : null, JSON.stringify({ n: index })])]);
      await root.query(`CREATE USER '${user}'@'%' IDENTIFIED BY '${password}'`);
      await root.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.* TO '${user}'@'%'`);
      const client = createMysqlClient({ host: server.host, port: server.port, user, password, tls: 'off', writer: { user, password } }, {
        connect: options => mysql.createConnection({ ...options, ssl: { rejectUnauthorized: false } }),
      });
      // Unqualified names resolve in the chosen schema; decimals and JSON come back as text.
      const answer = await runConsoleQuery(client.viewerSession, 'mysql', { sql: 'SELECT id, total, note, meta FROM orders ORDER BY id DESC', schema, limit: 10 });
      assert.equal(answer.rowCount, 10);
      assert.equal(answer.truncated, 'rows');
      assert.deepEqual(answer.columns.map(column => column.name), ['id', 'total', 'note', 'meta']);
      assert.equal(answer.rows[0][1], '45.00');
      assert.equal(answer.rows[1][2], null);
      assert.equal(JSON.parse(answer.rows[0][3]).n, 29);
      const shown = await runConsoleQuery(client.viewerSession, 'mysql', { sql: 'SHOW TABLES', schema });
      assert.deepEqual(shown.rows, [['orders']]);
      // The session is read-only even if the checker missed something.
      await assert.rejects(client.viewerSession(query => query(`INSERT INTO ${schema}.orders (id) VALUES (999)`)), /read only|READ ONLY|read-only/i);
      // A statement the server refuses keeps its message for the person.
      await assert.rejects(runConsoleQuery(client.viewerSession, 'mysql', { sql: 'SELECT nope FROM orders', schema }), error => /nope/.test(error.serverMessage));
    } finally {
      await root.query(`DROP DATABASE IF EXISTS ${schema}`).catch(() => {});
      await root.query(`DROP USER IF EXISTS '${user}'@'%'`).catch(() => {});
      await root.end();
    }
  });
}

for (const server of POSTGRES) {
  test(`SQL editor against ${server.name} (#560)`, async () => {
    const { Client } = require('pg');
    const { createPostgresClient } = require('../postgres/client');
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_console_${suffix}`;
    const user = `kua_console_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const root = new Client({ host: server.host, port: server.port, user: 'postgres', password: process.env.KUA_POSTGRES_IT_PASSWORD || '', database: 'postgres' });
    await root.connect();
    try {
      await root.query(`CREATE SCHEMA ${schema}`);
      await root.query(`CREATE TABLE ${schema}.orders (id int PRIMARY KEY, total numeric(10,2), note text, meta jsonb, at timestamptz)`);
      await root.query(`INSERT INTO ${schema}.orders SELECT g, g * 1.5, CASE WHEN g % 2 = 1 THEN 'par' END, jsonb_build_object('n', g), '2026-12-24 10:00:00+00' FROM generate_series(1, 30) g`);
      // A function written by the database's users that writes: the read-only transaction stops it.
      await root.query(`CREATE FUNCTION ${schema}.sneaky() RETURNS int LANGUAGE sql AS $$ INSERT INTO ${schema}.orders (id) VALUES (999) RETURNING id $$`);
      await root.query(`CREATE ROLE ${user} LOGIN PASSWORD '${password}'`);
      await root.query(`GRANT USAGE ON SCHEMA ${schema} TO ${user}`);
      await root.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${user}`);
      await root.query(`GRANT EXECUTE ON FUNCTION ${schema}.sneaky() TO ${user}`);
      const client = createPostgresClient({ host: server.host, port: server.port, user, password, tls: 'off', database: 'postgres', writer: { user, password } });

      const answer = await runConsoleQuery(client.viewerSession, 'postgres', { sql: 'SELECT id, total, note, meta, at FROM orders ORDER BY id DESC', schema, limit: 10 });
      assert.equal(answer.rowCount, 10);
      assert.equal(answer.truncated, 'rows');
      // PostgreSQL's own text: what psql shows.
      assert.deepEqual(answer.rows[0], ['30', '45.00', null, '{"n": 30}', '2026-12-24 10:00:00+00']);
      const withQuery = await runConsoleQuery(client.viewerSession, 'postgres', { sql: "WITH big AS (SELECT * FROM orders WHERE total > 40) SELECT count(*) AS n, string_agg(note, ',') FROM big", schema });
      assert.deepEqual(withQuery.rows, [['4', 'par,par']]);
      const explained = await runConsoleQuery(client.viewerSession, 'postgres', { sql: 'EXPLAIN (ANALYZE, COSTS OFF) SELECT * FROM orders WHERE id = 3', schema });
      assert.equal(explained.statement, 'explain');
      assert.match(explained.rows.map(row => row[0]).join('\n'), /Index Scan|Seq Scan/);
      const shown = await runConsoleQuery(client.viewerSession, 'postgres', { sql: 'SHOW search_path', schema });
      assert.match(shown.rows[0][0], new RegExp(schema));
      await assert.rejects(runConsoleQuery(client.viewerSession, 'postgres', { sql: 'SELECT sneaky()', schema }), error => error.postgresCode === '25006');
      const { rows } = await root.query(`SELECT count(*)::int AS n FROM ${schema}.orders WHERE id = 999`);
      assert.equal(rows[0].n, 0);
      await assert.rejects(runConsoleQuery(client.viewerSession, 'postgres', { sql: 'SELECT pg_sleep(1)' }), { kind: 'invalid_query' });
      await assert.rejects(runConsoleQuery(client.viewerSession, 'postgres', { sql: 'SELECT nope FROM orders', schema }), error => /nope/.test(error.serverMessage));
    } finally {
      await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
      await root.query(`DROP ROLE IF EXISTS ${user}`).catch(() => {});
      await root.end();
    }
  });
}
