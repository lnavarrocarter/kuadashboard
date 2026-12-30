'use strict';
// SQL Server (#627) against real servers: structure, health, the editor's reads, an agent's reads,
// the data viewer's edits and their undo, an agent's change approved and undone, the advisor and a
// workload sample, all with least-privilege users. Skipped unless KUA_MSSQL_IT names the servers as
// name=host:port, with the sa password in KUA_MSSQL_IT_PASSWORD.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const mssql = require('mssql');
const { createMssqlClient } = require('./client');
const { readOverview, readSchema, readHealth } = require('./structure');
const { runAgentRead } = require('./agentRead');
const { evaluateMssqlAdvisor, readMssqlAdvisorFacts } = require('./advisor');
const { readMssqlWorkloadSample } = require('./workload');
const { runConsoleQuery } = require('../databases/console');
const { readRows, tableFromSchema } = require('../databases/rows');
const { applyEdits } = require('../databases/edits');
const { createMysqlChanges, sha256 } = require('../mysql/changes');

const SERVERS = String(process.env.KUA_MSSQL_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const SA_PASSWORD = process.env.KUA_MSSQL_IT_PASSWORD || '';

async function asSa(server, statements, database = 'master') {
  const pool = new mssql.ConnectionPool({ server: server.host, port: server.port, user: 'sa', password: SA_PASSWORD, database, options: { encrypt: false, trustServerCertificate: true } });
  await pool.connect();
  try {
    for (const sql of statements) await pool.request().batch(sql);
  } finally { await pool.close(); }
}

for (const server of SERVERS) {
  test(`SQL Server against ${server.name}, with least-privilege users`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const database = `kua_it_${suffix}`;
    const reader = `kua_ro_${suffix}`;
    const writer = `kua_rw_${suffix}`;
    const password = `Kua-${crypto.randomBytes(9).toString('hex')}!a1`;
    try {
      await asSa(server, [
        `CREATE DATABASE [${database}]`,
        `CREATE LOGIN [${reader}] WITH PASSWORD = '${password}', CHECK_POLICY = OFF`,
        `CREATE LOGIN [${writer}] WITH PASSWORD = '${password}', CHECK_POLICY = OFF`,
        `GRANT VIEW SERVER STATE TO [${reader}]`,
      ]);
      await asSa(server, [
        'CREATE SCHEMA sales',
        'CREATE SCHEMA hr',
        `CREATE TABLE sales.customers (id int IDENTITY PRIMARY KEY, email nvarchar(200) NOT NULL UNIQUE, city nvarchar(80) NULL)`,
        `CREATE TABLE sales.orders (id int PRIMARY KEY, customer_id int NOT NULL REFERENCES sales.customers(id) ON DELETE CASCADE,
           total decimal(10,2) NOT NULL, at datetime2(3) NOT NULL DEFAULT SYSUTCDATETIME(), doubled AS total * 2 PERSISTED)`,
        'CREATE INDEX IX_orders_customer ON sales.orders (customer_id) INCLUDE (total)',
        'CREATE TABLE hr.salaries (id int PRIMARY KEY, amount int)',
        // An audit trigger that writes rows of its own: counts and new keys must not see them.
        'CREATE TABLE sales.audit (id int IDENTITY PRIMARY KEY, what nvarchar(20))',
        `CREATE TRIGGER sales.orders_audit ON sales.orders AFTER INSERT, UPDATE, DELETE AS
           INSERT INTO sales.audit (what) SELECT 'row' FROM (SELECT id FROM inserted UNION ALL SELECT id FROM deleted) x`,
        `CREATE TRIGGER sales.customers_audit ON sales.customers AFTER INSERT, UPDATE, DELETE AS
           INSERT INTO sales.audit (what) SELECT 'customer' FROM (SELECT id FROM inserted UNION ALL SELECT id FROM deleted) x`,
        `INSERT INTO sales.customers (email, city) VALUES (N'a@x.cl', N'Antofagasta'), (N'b@x.cl', NULL)`,
        `INSERT INTO sales.orders (id, customer_id, total) VALUES (1, 1, 150), (2, 2, 20), (3, 1, 7.5)`,
        'INSERT INTO hr.salaries VALUES (1, 1000)',
        // Types JavaScript cannot hold, a rowversion, a NULL binary and an identity outside the key.
        `CREATE TABLE sales.exact (id int PRIMARY KEY, n int IDENTITY, name nvarchar(20), at datetime2(7), off_at datetimeoffset(7), t time(7), amount decimal(28,8), paid money, bin varbinary(10), v rowversion)`,
        `INSERT INTO sales.exact (id, name, at, off_at, t, amount, paid) VALUES (1, N'a', '2026-01-02T03:04:05.1234567', '2026-01-02T03:04:05.1234567-03:00', '03:04:05.1234567', 12345678901234567890.12345678, 922337203685477.5807)`,
        'CREATE TABLE dbo.outside (id int PRIMARY KEY, who nvarchar(20))',
        "INSERT INTO dbo.outside VALUES (1, N'Ana')",
        `CREATE USER [${reader}] FOR LOGIN [${reader}]`,
        `CREATE USER [${writer}] FOR LOGIN [${writer}]`,
        `GRANT SELECT ON SCHEMA::sales TO [${reader}]`,
        `GRANT VIEW DEFINITION, VIEW DATABASE STATE, SHOWPLAN TO [${reader}]`,
        `GRANT SELECT, INSERT, UPDATE, DELETE ON SCHEMA::sales TO [${writer}]`,
        // SET IDENTITY_INSERT, to put a deleted row back with its own id.
        `GRANT ALTER ON sales.customers TO [${writer}]`,
        `GRANT ALTER ON sales.exact TO [${writer}]`,
        `GRANT SELECT ON dbo.outside TO [${reader}]`,
      ], database);

      const profile = {
        engine: 'mssql', host: server.host, port: server.port, user: reader, password, database, tls: 'off', mssql: { auth: 'sql' },
        writer: { user: writer, password }, policy: { level: 3, production: false }, agentSchemas: ['sales'], maskColumns: [],
      };
      const client = createMssqlClient(profile);

      // Structure and health.
      const overview = await readOverview(client.session);
      assert.ok(overview.schemas.items.some(item => item.name === 'sales'));
      const described = await readSchema(client.session, 'sales');
      const orders = tableFromSchema(described, 'orders');
      assert.deepEqual(orders.primaryKey, ['id']);
      assert.equal(orders.columns.find(column => column.name === 'doubled').extra, 'generated stored');
      assert.ok(described.foreignKeys.items.some(fk => fk.table === 'orders' && fk.onDelete === 'CASCADE'));
      const health = await readHealth(client.session);
      assert.equal(health.status.available, true);

      // The person's editor: reads, a plan, a catalog procedure; writes refused.
      const read = await runConsoleQuery(client.session, 'mssql', { sql: 'SELECT id, total FROM sales.orders ORDER BY id', limit: 2 });
      assert.deepEqual([read.rowCount, read.truncated], [2, 'rows']);
      const plan = await runConsoleQuery(client.session, 'mssql', { sql: 'EXPLAIN SELECT * FROM sales.orders WHERE customer_id = 1', limit: 50 });
      assert.ok(plan.rows.some(row => /Index Seek|Index Scan|Clustered/.test(String(row[0]))));
      const help = await runConsoleQuery(client.session, 'mssql', { sql: "EXEC sp_help 'sales.orders'", limit: 50 });
      assert.equal(help.statement, 'exec');
      await assert.rejects(runConsoleQuery(client.session, 'mssql', { sql: 'DELETE FROM sales.orders', limit: 5 }), /reads/);

      // An agent's reads: masked, inside its schemas, never another database.
      const agent = await runAgentRead(client.session, profile, { sql: 'SELECT c.email AS contact, o.total FROM sales.orders o JOIN sales.customers c ON c.id = o.customer_id', limit: 10 });
      assert.deepEqual(agent.answer.masked, ['contact']);
      await assert.rejects(runAgentRead(client.session, { ...profile, agentSchemas: ['sales', 'hr'] }, { sql: 'SELECT * FROM hr.salaries' }), error => error.kind === 'forbidden' || /permission|SELECT/i.test(error.message));
      await assert.rejects(runAgentRead(client.session, profile, { sql: 'SELECT * FROM master.sys.databases' }), /database master/);
      const explained = await runAgentRead(client.session, profile, { sql: 'SELECT * FROM sales.orders WHERE id = 1', mode: 'explain' });
      assert.ok(explained.answer.plan.length > 0);

      // A table left without its schema is not a way around the list, even through an aggregate.
      const onlySales = { ...profile, agentSchemas: ['sales'] };
      for (const sql of ["SELECT STRING_AGG(who, ';') AS a FROM outside", 'SELECT COUNT(*) AS a FROM outside', "SELECT (SELECT MAX(who) FROM outside) AS a FROM sales.orders"]) {
        await assert.rejects(runAgentRead(client.session, onlySales, { sql }), error => error.kind === 'schema_not_allowed', sql);
      }
      await assert.rejects(runAgentRead(client.session, onlySales, { sql: 'SELECT MAX(name) AS a FROM sysobjects' }), /system object/);
      await assert.rejects(runAgentRead(client.session, onlySales, { sql: 'SELECT MAX(name) AS a FROM master..spt_values' }), /between dots/);
      const cte = await runAgentRead(client.session, onlySales, { sql: 'WITH totals AS (SELECT total FROM sales.orders) SELECT COUNT(*) AS n FROM totals' });
      assert.deepEqual(cte.answer.rows, [[3]]);

      // verify-ca with a CA that did not sign the server's certificate: refused.
      await assert.rejects(createMssqlClient({ ...profile, tls: 'verify-ca', ca: require('node:tls').rootCertificates[0] }).testConnection(), error => error.kind === 'tls');

      // The data viewer: a page, an edit and its undo, a deleted identity row put back.
      const page = await readRows(client.viewerSession, 'mssql', orders, { sort: { column: 'total', dir: 'desc' } });
      assert.deepEqual(page.rows.map(row => row[0]), [1, 2, 3]);
      const edited = await applyEdits(client.writeSession, 'mssql', orders, [{ op: 'update', key: { id: '2' }, set: { total: '21' }, original: { total: '20.00' } }]);
      await applyEdits(client.writeSession, 'mssql', orders, edited.inverse);
      const customers = tableFromSchema(described, 'customers');
      const added = await applyEdits(client.writeSession, 'mssql', customers, [{ op: 'insert', values: { email: 'c@x.cl' } }]);
      const removed = await applyEdits(client.writeSession, 'mssql', customers, added.inverse);
      const putBack = await applyEdits(client.writeSession, 'mssql', customers, removed.inverse);
      assert.equal(putBack.inverse[0].key.id, added.inverse[0].key.id);
      // The SQL editor on a table with a trigger: its own count, and the keys of an insert.
      const { parseWriteStatement, runSqlWrite } = require('../databases/sqlWrites');
      const update = await runSqlWrite(client.writeSession, 'mssql', { parsed: parseWriteStatement('mssql', 'UPDATE sales.orders SET total = total WHERE customer_id = 1'), table: orders, mode: 'preview' });
      assert.equal(update.rows, 2);
      const insert = await runSqlWrite(client.writeSession, 'mssql', { parsed: parseWriteStatement('mssql', "INSERT INTO sales.customers (email) VALUES (N'd@x.cl'), (N'e@x.cl')"), table: customers, mode: 'preview' });
      assert.deepEqual([insert.rows, insert.undo, insert.after.length], [2, true, 2]);
      // The undo of an update and of a delete gives back the row digit by digit.
      const exact = tableFromSchema(described, 'exact');
      const asText = async () => JSON.stringify(await client.session(query => query(`SELECT name, CONVERT(varchar(50), at, 121) a, CONVERT(varchar(50), off_at, 121) b, CONVERT(varchar(50), t, 121) c,
        CONVERT(varchar(50), amount) d, CONVERT(varchar(50), paid, 2) e, bin, n FROM sales.exact`)));
      const original = await asText();
      for (const sql of ["UPDATE sales.exact SET name = N'b' WHERE id = 1", 'UPDATE sales.exact SET at = NULL, off_at = NULL, t = NULL, amount = 0, paid = 0, bin = 0x01', 'DELETE FROM sales.exact WHERE id = 1']) {
        const done = await runSqlWrite(client.writeSession, 'mssql', { parsed: parseWriteStatement('mssql', sql), table: exact, mode: 'apply' });
        assert.notEqual(await asText(), original);
        await applyEdits(client.writeSession, 'mssql', exact, done.inverse);
        assert.equal(await asText(), original, sql);
      }
      const gone = await applyEdits(client.writeSession, 'mssql', exact, [{ op: 'delete', key: { id: '1' } }]);
      await applyEdits(client.writeSession, 'mssql', exact, gone.inverse);
      assert.equal(await asText(), original);
      // A row changed since it was read rolls everything back.
      await assert.rejects(applyEdits(client.writeSession, 'mssql', orders, [{ op: 'update', key: { id: '1' }, set: { total: '1' }, original: { total: '999.00' } }]), error => error.kind === 'row_changed');

      // An agent's change: rehearsed, approved, applied and undone.
      const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient: createMssqlClient });
      const pending = await changes.preview({ profileId: 'it', sql: 'UPDATE sales.orders SET total = 99 WHERE id = 3', reason: 'integration' });
      assert.deepEqual([pending.status, pending.expectedRows], ['pending', 1]);
      const applied = await changes.apply(pending.id, { sqlHash: sha256(pending.sql) });
      assert.equal(applied.status, 'applied', applied.error);
      const undo = await changes.revert(pending.id);
      const undone = await changes.apply(undo.id, { sqlHash: sha256(undo.sql) });
      assert.equal(undone.status, 'applied', undone.error);
      const cascade = await changes.preview({ profileId: 'it', sql: 'DELETE FROM sales.customers WHERE id = 2' });
      assert.equal(cascade.cascades[0].action, 'CASCADE');
      await assert.rejects(changes.preview({ profileId: 'it', sql: 'UPDATE hr.salaries SET amount = 0 WHERE id = 1' }), error => error.kind === 'schema_not_allowed');
      const [total] = await client.session(query => query('SELECT total FROM sales.orders WHERE id = 3'));
      assert.equal(Number(total.total), 7.5);

      // The advisor and a workload sample, with VIEW SERVER STATE and VIEW DATABASE STATE.
      const facts = await readMssqlAdvisorFacts(client.session);
      const report = evaluateMssqlAdvisor({ facts, schemas: ['sales'] });
      assert.ok(Array.isArray(report.findings));
      assert.equal(facts.indexes.available, true);
      const sample = await readMssqlWorkloadSample(client.session);
      assert.ok(Number(sample.status.questions) > 0);
      assert.ok(sample.tables.some(item => item.schema === 'sales' && item.name === 'orders'));
      assert.ok(sample.digests.every(digest => !/'a@x\.cl'/.test(digest.text)));
    } finally {
      await asSa(server, [
        `IF DB_ID('${database}') IS NOT NULL BEGIN ALTER DATABASE [${database}] SET SINGLE_USER WITH ROLLBACK IMMEDIATE; DROP DATABASE [${database}] END`,
        `IF SUSER_ID('${reader}') IS NOT NULL DROP LOGIN [${reader}]`,
        `IF SUSER_ID('${writer}') IS NOT NULL DROP LOGIN [${writer}]`,
      ]).catch(() => {});
    }
  });
}
