'use strict';
// PostgreSQL structure and health (#546) against real servers. Skipped unless KUA_POSTGRES_IT names
// them as name=host:port (comma-separated), with the postgres superuser's password in
// KUA_POSTGRES_IT_PASSWORD. It creates and drops its own schema and role on each server.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { Client } = require('pg');
const { createPostgresClient } = require('./client');
const { readHealth, readOverview, readSchema } = require('./structure');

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
  test(`PostgreSQL structure and health against ${server.name}, without row values`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_it_${suffix}`;
    const reader = `kua_it_ro_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const secret = `secret-${crypto.randomBytes(6).toString('hex')}@example.com`;
    try {
      await asRoot(server, [
        `CREATE SCHEMA ${schema}`,
        `CREATE TABLE ${schema}.customers (id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY, email text NOT NULL UNIQUE, city text)`,
        `CREATE TABLE ${schema}.orders (id bigserial PRIMARY KEY, customer_id int NOT NULL REFERENCES ${schema}.customers (id) ON DELETE CASCADE, status text, created_at timestamptz DEFAULT now())`,
        `CREATE INDEX orders_open ON ${schema}.orders (created_at) WHERE status = 'open'`,
        `CREATE INDEX customers_lower_email ON ${schema}.customers (lower(email))`,
        `INSERT INTO ${schema}.customers (email, city) VALUES ('${secret}', 'Talca')`,
        `CREATE ROLE ${reader} LOGIN PASSWORD '${password}'`,
        `GRANT pg_monitor TO ${reader}`,
        `GRANT USAGE ON SCHEMA ${schema} TO ${reader}`,
      ]);
      const client = createPostgresClient({ host: server.host, port: server.port, user: reader, password, tls: 'off', database: 'postgres' });
      const { version, engine } = await client.testConnection();
      assert.equal(engine, 'postgres');
      assert.match(version, /^\d+/);

      const overview = await readOverview(client.session);
      assert.ok(overview.schemas.items.some(item => item.name === schema));
      const tables = overview.tables.items.filter(table => table.schema === schema).map(table => table.name).sort();
      assert.deepEqual(tables, ['customers', 'orders']);

      const described = await readSchema(client.session, schema);
      const email = described.columns.items.find(column => column.table === 'customers' && column.name === 'email');
      assert.deepEqual([email.type, email.key, email.nullable], ['text', 'UNI', false]);
      assert.equal(described.columns.items.find(column => column.table === 'customers' && column.name === 'id').extra, 'identity always');
      const partial = described.indexes.items.find(index => index.name === 'orders_open');
      assert.deepEqual(partial.columns, ['created_at']);
      assert.match(partial.where, /status/);
      assert.deepEqual(described.indexes.items.find(index => index.name === 'customers_lower_email').columns, ['lower(email)']);
      const fk = described.foreignKeys.items.find(item => item.table === 'orders');
      assert.deepEqual([fk.columns, fk.references.table, fk.references.columns, fk.onDelete], [['customer_id'], 'customers', ['id'], 'CASCADE']);

      // A row lock: the waiter waits on the holder's transaction id, and KUA still names the table.
      const root = { host: server.host, port: server.port, user: 'postgres', password: ROOT_PASSWORD, database: 'postgres' };
      const holder = new Client(root);
      const waiter = new Client(root);
      await holder.connect();
      await waiter.connect();
      let health;
      try {
        await holder.query('BEGIN');
        await holder.query(`UPDATE ${schema}.customers SET city = city`);
        const waiting = waiter.query(`UPDATE ${schema}.customers SET city = city`);
        await new Promise(resolve => setTimeout(resolve, 1000));
        health = await readHealth(client.session);
        await holder.query('ROLLBACK');
        await waiting;
      } finally {
        await holder.end();
        await waiter.end();
      }
      assert.equal(health.status.available, true);
      assert.ok(health.status.maxConnections > 0);
      assert.equal(health.processes.available, true);
      const wait = health.lockWaits.items.find(item => item.table === 'customers');
      assert.ok(wait, JSON.stringify(health.lockWaits));
      assert.deepEqual([wait.schema, wait.lockMode], [schema, 'ShareLock (transactionid)']);

      // The reader cannot select the rows, and nothing KUA answered carries a row value.
      await assert.rejects(client.session(query => query(`SELECT email FROM ${schema}.customers`)), { kind: 'forbidden' });
      assert.ok(!JSON.stringify([overview, described, health]).includes(secret));
      await assert.rejects(readSchema(client.session, 'pg_catalog'), { kind: 'invalid_schema' });
    } finally {
      await asRoot(server, [`DROP SCHEMA IF EXISTS ${schema} CASCADE`, `DROP ROLE IF EXISTS ${reader}`]).catch(() => {});
    }
  });
}
