'use strict';
// What an agent reads at level 2 from PostgreSQL (#546), against real servers. Skipped unless
// KUA_POSTGRES_IT names them as name=host:port, with the postgres password in KUA_POSTGRES_IT_PASSWORD.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Client } = require('pg');
const { createPostgresClient } = require('./client');
const { runAgentRead } = require('./agentRead');

const SERVERS = String(process.env.KUA_POSTGRES_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_PASSWORD = process.env.KUA_POSTGRES_IT_PASSWORD || '';

async function asRoot(server, statements) {
  const client = new Client({ host: server.host, port: server.port, user: 'postgres', password: ROOT_PASSWORD, database: 'postgres' });
  await client.connect();
  try { for (const sql of statements) await client.query(sql); } finally { await client.end(); }
}

for (const server of SERVERS) {
  test(`an agent reads PostgreSQL rows at level 2 against ${server.name}: limits, masks and schemas`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const shop = `kua_ag_${suffix}`;
    const other = `kua_ag_other_${suffix}`;
    const reader = `kua_ag_ro_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const secret = `secret-${crypto.randomBytes(6).toString('hex')}@example.com`;
    try {
      await asRoot(server, [
        `CREATE SCHEMA ${shop}`, `CREATE SCHEMA ${other}`,
        `CREATE TABLE ${shop}.customers (id int PRIMARY KEY, email text, city text)`,
        `INSERT INTO ${shop}.customers SELECT n, CASE WHEN n = 1 THEN '${secret}' ELSE 'x' || n || '@example.com' END, 'Talca' FROM generate_series(1, 5) n`,
        `CREATE TABLE ${other}.payroll (id int, salary int)`, `INSERT INTO ${other}.payroll VALUES (1, 100)`,
        `CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`,
        `GRANT USAGE ON SCHEMA ${shop}, ${other} TO ${reader}`,
        `GRANT SELECT ON ALL TABLES IN SCHEMA ${shop} TO ${reader}`,
        `GRANT SELECT ON ALL TABLES IN SCHEMA ${other} TO ${reader}`,
      ]);
      const client = createPostgresClient({ host: server.host, port: server.port, user: reader, password, tls: 'off', database: 'postgres' });
      const profile = { agentSchemas: [shop], maskColumns: [] };
      const read = (sql, extra = {}) => runAgentRead(client.session, profile, { sql, ...extra });

      const { answer } = await read(`SELECT id, email AS contact, city FROM ${shop}.customers ORDER BY id`, { limit: 2 });
      assert.deepEqual(answer.rows, [['1', '[masked]', 'Talca'], ['2', '[masked]', 'Talca']]);
      assert.deepEqual([answer.rowCount, answer.truncated, answer.masked], [2, 'rows', ['contact']]);
      assert.ok(!JSON.stringify(answer).includes(secret));

      const unqualified = await read('SELECT count(*) AS n FROM customers');
      assert.deepEqual(unqualified.answer.rows, [['5']], 'unqualified names resolve in the allowed schema');
      await assert.rejects(read('SELECT * FROM payroll'), /does not exist/, 'and only there');
      await assert.rejects(read(`SELECT * FROM ${other}.payroll`), { kind: 'schema_not_allowed' });
      await assert.rejects(read(`SELECT salary FROM "${other}"."payroll"`), { kind: 'schema_not_allowed' });
      await assert.rejects(read('SELECT pid, query FROM pg_stat_activity'), /pg_catalog is not read by agents/);
      await assert.rejects(read('SELECT pg_terminate_backend(pg_backend_pid())'), { kind: 'invalid_query' });
      await assert.rejects(read(`WITH gone AS (DELETE FROM ${shop}.customers RETURNING id) SELECT * FROM gone`), { kind: 'invalid_query' });

      const plan = await read(`SELECT * FROM ${shop}.customers WHERE id = 1`, { mode: 'explain' });
      assert.ok(plan.answer.plan.some(line => /Scan/.test(line)), plan.answer.plan.join('\n'));

      const everywhere = await runAgentRead(client.session, { agentSchemas: null, maskColumns: ['salary'] }, { sql: `SELECT salary FROM ${other}.payroll` });
      assert.deepEqual(everywhere.answer.rows, [['[masked]']], 'without a schema list any schema the user can read, masked by the connection list');
    } finally {
      await asRoot(server, [`DROP SCHEMA IF EXISTS ${shop} CASCADE`, `DROP SCHEMA IF EXISTS ${other} CASCADE`, `DROP ROLE IF EXISTS ${reader}`]);
    }
  });
}
