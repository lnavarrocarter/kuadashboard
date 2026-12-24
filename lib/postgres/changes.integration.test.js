'use strict';
// Changes an agent requests on PostgreSQL at level 3 (#546), against real servers: checked,
// rehearsed with the write user, applied only on approval, and undone. Skipped unless
// KUA_POSTGRES_IT names them as name=host:port, with the postgres password in KUA_POSTGRES_IT_PASSWORD.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Client } = require('pg');
const { createPostgresClient } = require('./client');
const { createMysqlChanges } = require('../mysql/changes');
const { memoryUndoStore } = require('../mysql/undoStore');

const SERVERS = String(process.env.KUA_POSTGRES_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_PASSWORD = process.env.KUA_POSTGRES_IT_PASSWORD || '';
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');

async function asRoot(server, statements) {
  const client = new Client({ host: server.host, port: server.port, user: 'postgres', password: ROOT_PASSWORD, database: 'postgres' });
  await client.connect();
  try {
    const results = [];
    for (const sql of statements) results.push((await client.query(sql)).rows);
    return results;
  } finally { await client.end(); }
}

for (const server of SERVERS) {
  test(`an agent's PostgreSQL change on ${server.name} is rehearsed, applied only when approved, and undone`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const shop = `kua_ch_${suffix}`;
    const other = `kua_ch_other_${suffix}`;
    const reader = `kua_ch_ro_${suffix}`;
    const writer = `kua_ch_rw_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const secret = `secret-${crypto.randomBytes(6).toString('hex')}@example.com`;
    try {
      await asRoot(server, [
        `CREATE SCHEMA ${shop}`, `CREATE SCHEMA ${other}`,
        `CREATE TABLE ${shop}.customers (id int PRIMARY KEY, email text, city text)`,
        `INSERT INTO ${shop}.customers SELECT n, CASE WHEN n = 1 THEN '${secret}' ELSE 'x' || n || '@example.com' END, 'Talca' FROM generate_series(1, 5) n`,
        `CREATE TABLE ${shop}.notes (id serial PRIMARY KEY, body text)`,
        `CREATE TABLE ${shop}.logs (line text)`,
        `CREATE TABLE ${other}.payroll (id int PRIMARY KEY, customer int REFERENCES ${shop}.customers(id) ON DELETE CASCADE)`,
        `CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`,
        `CREATE ROLE ${writer} LOGIN PASSWORD '${password}'`,
        `GRANT USAGE ON SCHEMA ${shop}, ${other} TO ${reader}, ${writer}`,
        `GRANT SELECT ON ALL TABLES IN SCHEMA ${shop} TO ${reader}`,
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${shop}, ${other} TO ${writer}`,
        `GRANT USAGE ON ALL SEQUENCES IN SCHEMA ${shop} TO ${writer}`,
      ]);
      const profile = {
        engine: 'postgres', host: server.host, port: server.port, user: reader, password, tls: 'off', database: 'postgres',
        writer: { user: writer, password }, agentSchemas: [shop], maskColumns: [],
        policy: { level: 3, production: false },
      };
      const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient: createPostgresClient, undo: memoryUndoStore() });
      const request = sql => changes.preview({ profileId: 'pg', sql, reason: 'test' });
      const approve = plan => changes.apply(plan.id, { sqlHash: sha256(changes.reveal(plan).sql) });
      const cities = async () => (await asRoot(server, [`SELECT id, city FROM ${shop}.customers ORDER BY id`]))[0].map(row => `${row.id}:${row.city}`);

      // Rehearsed, masked, and nothing changed until approved.
      const plan = await request(`UPDATE ${shop}.customers SET city = 'Curicó' WHERE id <= 2`);
      assert.equal(plan.status, 'pending');
      assert.equal(plan.engine, 'postgres');
      assert.equal(plan.expectedRows, 2);
      assert.equal(plan.dryRun.available, true);
      assert.ok(!JSON.stringify(plan).includes(secret), 'the rehearsal masks sensitive columns');
      assert.deepEqual(plan.dryRun.after.rows.map(row => row[2]), ['Curicó', 'Curicó']);
      assert.deepEqual(await cities(), ['1:Talca', '2:Talca', '3:Talca', '4:Talca', '5:Talca']);

      const applied = await approve(plan);
      assert.equal(applied.status, 'applied', applied.error);
      assert.equal(applied.affectedRows, 2);
      assert.deepEqual(applied.undo, { available: true, rows: 2 });
      assert.deepEqual((await cities()).slice(0, 3), ['1:Curicó', '2:Curicó', '3:Talca']);

      // The undo is a new plan, approved in the desktop app like any other.
      const undo = await changes.revert(plan.id);
      assert.equal(undo.status, 'pending');
      assert.equal(undo.revertOf, plan.id);
      assert.match(changes.reveal(undo).sql, /UPDATE/);
      const undone = await approve(undo);
      assert.equal(undone.status, 'applied', undone.error);
      assert.deepEqual((await cities()).slice(0, 3), ['1:Talca', '2:Talca', '3:Talca']);

      // Rows that changed between the rehearsal and the approval abort it.
      const stale = await request(`UPDATE ${shop}.customers SET city = 'Linares' WHERE id = 3`);
      await asRoot(server, [`UPDATE ${shop}.customers SET email = 'changed@example.com' WHERE id = 3`]);
      const aborted = await approve(stale);
      assert.equal(aborted.status, 'aborted');
      assert.equal((await cities())[2], '3:Talca');

      // An INSERT through a sequence: its undo deletes the new row.
      const insert = await approve(await request(`INSERT INTO ${shop}.notes (body) VALUES ('hello')`));
      assert.equal(insert.status, 'applied', insert.error);
      assert.equal(insert.undo.available, true);
      const removed = await approve(await changes.revert(insert.id));
      assert.equal(removed.status, 'applied', removed.error);
      assert.deepEqual((await asRoot(server, [`SELECT count(*)::int AS n FROM ${shop}.notes`]))[0][0].n, 0);

      // What an agent may not do.
      await assert.rejects(request(`UPDATE customers SET city = 'x' WHERE id = 1`), /Name the table with its schema/);
      await assert.rejects(request(`DELETE FROM ${other}.payroll WHERE id = 1`), { kind: 'schema_not_allowed' });
      await assert.rejects(request(`DELETE FROM ${shop}.customers WHERE id = 1`), { kind: 'schema_not_allowed' }, 'a cascade into another schema');
      await assert.rejects(request(`UPDATE ${shop}.customers SET city = (SELECT city FROM ${other}.payroll LIMIT 1) WHERE id = 1`), { kind: 'invalid_query' });
      await assert.rejects(request(`UPDATE ${shop}.logs SET line = 'x'`), /no primary or unique key/);
      await assert.rejects(request(`DROP TABLE ${shop}.customers`), /DDL is not available/);
      await assert.rejects(request(`UPDATE pg_catalog.pg_class SET relname = 'x' WHERE oid = 1`), { kind: 'invalid_query' });
      await asRoot(server, [`REVOKE SELECT ON ${shop}.notes FROM ${reader}`]);
      await assert.rejects(request(`DELETE FROM ${shop}.notes WHERE body = 'x'`), { kind: 'forbidden' }, 'a change reads only what the read user can');

      // An agent level below 3 cannot approve what was requested before.
      const later = await request(`UPDATE ${shop}.customers SET city = 'Molina' WHERE id = 4`);
      profile.policy = { level: 2, production: false };
      await assert.rejects(approve(later), { kind: 'policy' });
      assert.equal((await cities())[3], '4:Talca');
    } finally {
      await asRoot(server, [`DROP SCHEMA IF EXISTS ${shop} CASCADE`, `DROP SCHEMA IF EXISTS ${other} CASCADE`, `DROP ROLE IF EXISTS ${reader}`, `DROP ROLE IF EXISTS ${writer}`]);
    }
  });
}
