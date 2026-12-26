'use strict';
/**
 * The database tools for agents end to end with real engines (#552): MCP tools → the Databases
 * routes → the engine's own client, with no fakes in between. SQLite always runs (a file);
 * PostgreSQL runs when KUA_POSTGRES_IT names a server as name=host:port, with the postgres
 * password in KUA_POSTGRES_IT_PASSWORD, as CI does.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');
const { createDatabaseClient, createMysqlRouter, profileFromKeys } = require('../../routes/mysql');
const { createMysqlChanges } = require('../mysql/changes');

/** An MCP client over the real routes, for connections given by their keys. */
async function serve(connections) {
  const app = express();
  app.use(express.json());
  app.get('/api/plugins/providers', (_req, res) => res.json({ providers: [{ id: 'mysql', active: true }] }));
  const audit = [];
  const resolveProfile = async id => ({ id, ...profileFromKeys(connections[id]) });
  app.use('/api/cloud/mysql', createMysqlRouter({
    resolveProfile,
    changes: createMysqlChanges({ resolveProfile, createClient: createDatabaseClient }),
    listConnections: async () => Object.keys(connections).map(id => ({ id, name: id, engine: connections[id].DB_ENGINE, policy: profileFromKeys(connections[id]).policy })),
    audit: { log: entry => audit.push(entry) },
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
  return { call, audit, close: () => new Promise(resolve => server.close(resolve)) };
}

/** What every engine must do: structure at 1, masked rows at 2 (and not at 1), health, advisor. */
async function exercise(subject, { reader, structure, schema, sql, rowsHaveEmail }) {
  const listed = await subject.call('list_database_connections');
  assert.ok(JSON.stringify(listed).includes(reader), 'the connection is listed');
  const described = await subject.call('describe_database', { connection: structure, ...(schema ? { schema } : {}) });
  assert.ok(!described.error, described.error);
  assert.match(JSON.stringify(described), /customers/);
  assert.match((await subject.call('run_read_query', { connection: structure, sql })).error, /level 2/i, 'level 1 reads no rows');
  const read = await subject.call('run_read_query', { connection: reader, sql, limit: 5 });
  assert.ok(!read.error, read.error);
  assert.equal(read.rows.length, 2);
  if (rowsHaveEmail) assert.ok(read.rows.every(row => row.includes('[masked]')), 'the email column is masked');
  assert.ok(!JSON.stringify(read).includes('@example.com'));
  assert.ok(!(await subject.call('database_health', { connection: reader })).error);
  const advice = await subject.call('database_advisor', { connection: reader });
  assert.ok(!advice.error, advice.error);
  assert.ok(Array.isArray(advice.findings));
  assert.match((await subject.call('preview_database_change', { connection: reader, sql: 'DELETE FROM customers WHERE id = 1', reason: 'test' })).error, /level 3/i, 'level 2 proposes no change');
  assert.ok(subject.audit.some(entry => JSON.stringify(entry).includes('rows read')), 'reads are audited');
}

test('SQLite through the MCP tools: structure, masked rows, health and advisor, each at its level', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-mcp-sqlite-'));
  const file = path.join(dir, 'shop.db');
  const Database = require('better-sqlite3');
  const db = new Database(file);
  db.exec("CREATE TABLE customers (id INTEGER PRIMARY KEY, email TEXT, plan TEXT); INSERT INTO customers VALUES (1, 'ana@example.com', 'pro'), (2, 'bea@example.com', 'free');");
  db.close();
  const keys = level => ({ DB_ENGINE: 'sqlite', DB_SQLITE_PATH: file, MYSQL_AI_LEVEL: String(level) });
  const subject = await serve({ reader: keys(2), structure: keys(1) });
  try {
    await exercise(subject, { reader: 'reader', structure: 'structure', sql: 'SELECT id, email, plan FROM customers ORDER BY id', rowsHaveEmail: true });
  } finally {
    await subject.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const SERVER = String(process.env.KUA_POSTGRES_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
})[0];

test('PostgreSQL through the MCP tools: structure, masked rows, health and advisor, each at its level', { skip: !SERVER && 'set KUA_POSTGRES_IT to run' }, async () => {
  const { Client } = require('pg');
  const suffix = crypto.randomBytes(3).toString('hex');
  const schema = `kua_mcp_${suffix}`;
  const reader = `kua_mcp_ro_${suffix}`;
  const password = `pw-${crypto.randomBytes(6).toString('hex')}`;
  const root = new Client({ host: SERVER.host, port: SERVER.port, user: 'postgres', password: process.env.KUA_POSTGRES_IT_PASSWORD || '', database: 'postgres' });
  await root.connect();
  try {
    for (const sql of [
      `CREATE SCHEMA ${schema}`,
      `CREATE TABLE ${schema}.customers (id int PRIMARY KEY, email text, plan text)`,
      `INSERT INTO ${schema}.customers VALUES (1, 'ana@example.com', 'pro'), (2, 'bea@example.com', 'free')`,
      `CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`,
      `GRANT USAGE ON SCHEMA ${schema} TO ${reader}`,
      `GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${reader}`,
    ]) await root.query(sql);
    const keys = level => ({ DB_ENGINE: 'postgres', MYSQL_HOST: SERVER.host, MYSQL_PORT: String(SERVER.port), MYSQL_USER: reader, MYSQL_PASSWORD: password, MYSQL_DATABASE: 'postgres', MYSQL_TLS: 'off', MYSQL_AI_LEVEL: String(level) });
    const subject = await serve({ reader: keys(2), structure: keys(1) });
    try {
      await exercise(subject, { reader: 'reader', structure: 'structure', schema, sql: `SELECT id, email, plan FROM ${schema}.customers ORDER BY id`, rowsHaveEmail: true });
    } finally { await subject.close(); }
  } finally {
    await root.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await root.query(`DROP ROLE IF EXISTS ${reader}`).catch(() => {});
    await root.end();
  }
});
