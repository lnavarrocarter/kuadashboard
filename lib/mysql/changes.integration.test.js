'use strict';
// MySQL changes (#534) against real servers. Skipped unless KUA_MYSQL_IT names them:
//   KUA_MYSQL_IT="mysql84=127.0.0.1:33084,maria11=127.0.0.1:33011" KUA_MYSQL_IT_ROOT_PASSWORD=rootpw
// CI runs it with MySQL 8.4 and MariaDB 11 service containers (.github/workflows/pr-main-deploys.yml).
// It creates and drops its own schema and users on each server.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createMysqlClient } = require('./client');
const { createMysqlChanges, memoryStore, sha256 } = require('./changes');

const SERVERS = String(process.env.KUA_MYSQL_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_PASSWORD = process.env.KUA_MYSQL_IT_ROOT_PASSWORD || '';

// Test servers sign their own certificates: encrypted, without checking who signed them.
async function insecureConnect(options) {
  const mysql = require('mysql2/promise');
  return mysql.createConnection({ ...options, ssl: { rejectUnauthorized: false } });
}

async function rootQuery(server, sql, params = []) {
  const connection = await insecureConnect({ host: server.host, port: server.port, user: 'root', password: ROOT_PASSWORD, multipleStatements: false, dateStrings: true });
  try { return (await connection.query(sql, params))[0]; } finally { await connection.end(); }
}

for (const server of SERVERS) {
  test(`changes against ${server.name}: rehearse, approve, abort when rows grew, DDL`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_it_${suffix}`;
    const reader = `kua_it_ro_${suffix}`;
    const writer = `kua_it_rw_${suffix}`;
    const readPassword = crypto.randomBytes(12).toString('hex');
    const writePassword = crypto.randomBytes(12).toString('hex');
    const other = `kua_it_other_${suffix}`;
    const setup = [
      `CREATE DATABASE ${schema}`,
      `CREATE DATABASE ${other}`,
      `CREATE TABLE ${schema}.secrets (id INT PRIMARY KEY, token VARCHAR(40)) ENGINE=InnoDB`,
      `INSERT INTO ${schema}.secrets VALUES (1, 'TOPSECRET-TOKEN')`,
      `CREATE TABLE ${schema}.parents (id INT PRIMARY KEY) ENGINE=InnoDB`,
      `CREATE TABLE ${other}.children (id INT PRIMARY KEY, parent_id INT, FOREIGN KEY (parent_id) REFERENCES ${schema}.parents (id) ON DELETE CASCADE) ENGINE=InnoDB`,
      `INSERT INTO ${schema}.parents VALUES (1)`,
      `INSERT INTO ${other}.children VALUES (1, 1), (2, 1)`,
      `CREATE TABLE ${schema}.trail (note VARCHAR(40)) ENGINE=MyISAM`,
      `CREATE TABLE ${schema}.watched (id INT PRIMARY KEY, qty INT) ENGINE=InnoDB`,
      `INSERT INTO ${schema}.watched VALUES (1, 1)`,
      `CREATE TRIGGER ${schema}.watch_it AFTER UPDATE ON ${schema}.watched FOR EACH ROW INSERT INTO ${schema}.trail VALUES ('written')`,
      `CREATE TABLE ${schema}.items (id INT PRIMARY KEY, qty INT NOT NULL, owner_email VARCHAR(100)) ENGINE=InnoDB`,
      `CREATE TABLE ${schema}.legacy (id INT PRIMARY KEY, qty INT) ENGINE=MyISAM`,
      `INSERT INTO ${schema}.items VALUES (1, 10, 'a@example.cl'), (2, 20, 'b@example.cl'), (3, 300, 'c@example.cl')`,
      `CREATE USER '${reader}'@'%' IDENTIFIED BY '${readPassword}'`,
      `CREATE USER '${writer}'@'%' IDENTIFIED BY '${writePassword}'`,
      // The read user reads every table but secrets; the write user reads and writes all of them.
      `GRANT SELECT, REFERENCES ON ${schema}.items TO '${reader}'@'%'`,
      `GRANT SELECT, REFERENCES ON ${schema}.legacy TO '${reader}'@'%'`,
      `GRANT SELECT, REFERENCES ON ${schema}.parents TO '${reader}'@'%'`,
      `GRANT SELECT, REFERENCES ON ${schema}.watched TO '${reader}'@'%'`,
      `GRANT SELECT, REFERENCES ON ${other}.* TO '${reader}'@'%'`,
      // TRIGGER lets KUA see the table's triggers (it never creates any: writeStatement.js refuses it).
      `GRANT SELECT, INSERT, UPDATE, DELETE, ALTER, CREATE, INDEX, TRIGGER ON ${schema}.* TO '${writer}'@'%'`,
    ];
    for (const sql of setup) await rootQuery(server, sql);
    const audit = [];
    try {
      const profile = {
        host: server.host, port: server.port, user: reader, password: readPassword, tls: 'verify',
        policy: { level: 3, id: 'request-writes', production: false, writeApproval: 'kua-ui' },
        writer: { user: writer, password: writePassword }, allowDdl: false, maskColumns: [], agentSchemas: null,
      };
      const changes = createMysqlChanges({
        resolveProfile: async () => profile,
        createClient: p => createMysqlClient(p, { connect: insecureConnect }),
        store: memoryStore(),
        audit: { log: entry => audit.push(entry) },
      });
      const approve = (plan, approvedBy) => changes.apply(plan.id, { sqlHash: sha256(plan.sql), ...(approvedBy ? { approvedBy } : {}) });
      const qtyOf = async id => Number((await rootQuery(server, `SELECT qty FROM ${schema}.items WHERE id = ?`, [id]))[0].qty);

      // Preview: rehearsed with the write user and rolled back.
      const plan = await changes.preview({ profileId: 'it', sql: `UPDATE ${schema}.items SET qty = qty + 1 WHERE id <= 2`, reason: 'integration' });
      assert.equal(plan.expectedRows, 2);
      assert.equal(plan.dryRun.affectedRows, 2);
      const qty = plan.dryRun.before.columns.findIndex(column => column.name === 'qty');
      const email = plan.dryRun.before.columns.findIndex(column => column.name === 'owner_email');
      assert.deepEqual(plan.dryRun.before.rows.map(row => Number(row[qty])), [10, 20]);
      assert.deepEqual(plan.dryRun.after.rows.map(row => Number(row[qty])), [11, 21]);
      assert.equal(plan.dryRun.before.rows[0][email], '[masked]');
      assert.equal(await qtyOf(1), 10, 'the rehearsal changed nothing');

      // Approved: applied once, with the write user.
      const applied = await approve(plan, 'desktop');
      assert.equal(applied.status, 'applied', applied.error);
      assert.equal(applied.affectedRows, 2);
      assert.deepEqual([await qtyOf(1), await qtyOf(2)], [11, 21]);
      await approve(plan);
      assert.equal(await qtyOf(1), 11, 'applying again writes nothing');

      // More rows match than when it was previewed: rolled back, nothing changed.
      const removal = await changes.preview({ profileId: 'it', sql: `DELETE FROM ${schema}.items WHERE qty > 100`, reason: 'integration' });
      assert.equal(removal.expectedRows, 1);
      await rootQuery(server, `INSERT INTO ${schema}.items VALUES (4, 400, NULL), (5, 500, NULL)`);
      const aborted = await approve(removal);
      assert.equal(aborted.status, 'aborted');
      assert.match(aborted.error, /changed since it was rehearsed/);
      assert.equal(Number((await rootQuery(server, `SELECT COUNT(*) AS n FROM ${schema}.items`))[0].n), 5, 'the rows grew: nothing was deleted');

      // The review's attacks (#534), on a real server.
      await assert.rejects(changes.preview({ profileId: 'it', sql: `UPDATE ${schema}.items SET note = IF(@@max_execution_time = 10000, 'harmless', 'EVIL') WHERE id = 1` }), /Variables/);
      await assert.rejects(changes.preview({ profileId: 'it', sql: `UPDATE ${schema}.items SET note = (SELECT token FROM ${schema}.secrets WHERE id = 1) WHERE id = 1` }), { kind: 'forbidden' }, 'the write user reads secrets; the read user does not');
      await assert.rejects(changes.preview({ profileId: 'it', sql: `DELETE FROM ${schema}.items WHERE (SELECT ASCII(token) FROM ${schema}.secrets WHERE id = 1) = 84 ORDER BY id` }), { kind: 'forbidden' });
      profile.agentSchemas = [schema];
      await assert.rejects(changes.preview({ profileId: 'it', sql: `DELETE FROM ${schema}.parents WHERE id = 1` }), /schema kua_it_other/, 'a cascade into a schema agents may not use');
      profile.agentSchemas = null;
      const cascade = await changes.preview({ profileId: 'it', sql: `DELETE FROM ${schema}.parents WHERE id = 1` });
      assert.deepEqual(cascade.cascades.map(item => item.table.toLowerCase()), [`${other}.children`]);
      assert.equal(cascade.risk.level, 'high');
      const triggered = await changes.preview({ profileId: 'it', sql: `UPDATE ${schema}.watched SET qty = 2 WHERE id = 1` });
      assert.deepEqual([triggered.dryRun.available, triggered.dryRun.reason], [false, 'triggers']);
      assert.equal(Number((await rootQuery(server, `SELECT COUNT(*) AS n FROM ${schema}.trail`))[0].n), 0, 'the trigger did not run during the preview');
      const changedValues = await changes.preview({ profileId: 'it', sql: `UPDATE ${schema}.items SET qty = qty * 2 WHERE id = 1` });
      await rootQuery(server, `UPDATE ${schema}.items SET qty = 12 WHERE id = 1`);
      assert.match((await approve(changedValues)).error, /changed since it was rehearsed/, 'same count, other values');
      assert.equal(await qtyOf(1), 12);

      // Only InnoDB takes DML; the read user's session stays read-only.
      await assert.rejects(changes.preview({ profileId: 'it', sql: `UPDATE ${schema}.legacy SET qty = 1 WHERE id = 1` }), /only in InnoDB tables/);
      await assert.rejects(createMysqlClient(profile, { connect: insecureConnect }).session(query => query(`UPDATE ${schema}.items SET qty = 0`)), /READ ONLY|command denied/i);

      // Undo (#539): KUA keeps the rows as they were and proposes the statement that restores them.
      await rootQuery(server, `CREATE TABLE ${schema}.notes (id INT PRIMARY KEY, body TEXT, price DECIMAL(8,2), seen DATETIME, raw VARBINARY(8), meta JSON, doubled INT AS (id * 2) VIRTUAL) ENGINE=InnoDB`);
      await rootQuery(server, `GRANT SELECT, REFERENCES ON ${schema}.notes TO '${reader}'@'%'`);
      await rootQuery(server, `INSERT INTO ${schema}.notes (id, body, price, seen, raw, meta) VALUES (1, 'it''s \\ "quoted"\nline', 9.50, '2026-01-02 03:04:05', X'00FF10', '{"role": "admin", "n": [1, 2]}'), (2, NULL, 1.25, NULL, NULL, 'null'), (3, 'kept', 3.00, NULL, NULL, NULL)`);
      const notesNow = () => rootQuery(server, `SELECT id, body, price, seen, HEX(raw) AS raw, CAST(meta AS CHAR) AS meta, doubled FROM ${schema}.notes ORDER BY id`);
      const original = await notesNow();
      const edit = await changes.preview({ profileId: 'it', sql: `UPDATE ${schema}.notes SET body = 'changed', price = price + 1, raw = NULL, meta = JSON_OBJECT('role', 'user') WHERE id IN (1, 2)` });
      const edited = await approve(edit);
      assert.equal(edited.status, 'applied');
      assert.deepEqual(edited.undo, { available: true, rows: 2 });
      // Someone writes the rows again after the change: the undo says it overwrites that.
      await rootQuery(server, `UPDATE ${schema}.notes SET body = 'later' WHERE id = 2`);
      const undoEdit = await changes.revert(edited.id);
      assert.deepEqual(undoEdit.warnings, ['changed_since']);
      assert.ok(undoEdit.risk.reasons.includes('changed_since'));
      assert.equal(changes.get(undoEdit.id).dryRun.before, undefined, 'the stored plan keeps no sample of the values');
      assert.equal(undoEdit.revertOf, edited.id);
      assert.equal(undoEdit.requestedBy, 'ui');
      assert.match(undoEdit.sql, /^UPDATE .* SET .*CASE WHEN/);
      assert.equal(undoEdit.expectedRows, 2);
      assert.equal(changes.get(undoEdit.id).sql, undefined, 'the stored plan has no SQL: it is sealed apart');
      assert.equal((await changes.revert(edited.id)).id, undoEdit.id, 'one undo at a time');
      const reverted = await approve(changes.reveal(undoEdit));
      assert.equal(reverted.status, 'applied');
      assert.deepEqual(await notesNow(), original, 'every value is back, binary and newlines included');

      const removal2 = await changes.preview({ profileId: 'it', sql: `DELETE FROM ${schema}.notes WHERE id <= 2` });
      const removed = await approve(removal2);
      assert.deepEqual([removed.status, removed.undo?.available], ['applied', true]);
      // The schemas agents may use do not limit the person's own undo.
      profile.agentSchemas = ['nothing_here'];
      await assert.rejects(changes.preview({ profileId: 'it', sql: `DELETE FROM ${schema}.notes WHERE id = 3` }), /schema/i);
      const undoRemoval = changes.reveal(await changes.revert(removed.id));
      assert.match(undoRemoval.sql, /^INSERT INTO/);
      assert.ok(!undoRemoval.sql.includes('doubled'), 'generated columns are computed again');
      assert.equal((await approve(undoRemoval)).status, 'applied');
      profile.agentSchemas = null;
      assert.deepEqual(await notesNow(), original);
      assert.ok(!JSON.stringify(audit).includes('quoted'), 'the audit log never sees the old values');

      // DDL: never rehearsed, applied when approved.
      const ddl = await changes.preview({ profileId: 'it', sql: `ALTER TABLE ${schema}.items ADD COLUMN note VARCHAR(20)`, reason: 'integration' });
      assert.deepEqual([ddl.ddlImpact.algorithm, ddl.ddlImpact.lock], ['instant', 'none'], 'both servers add a trailing column as metadata only');
      const copy = await changes.preview({ profileId: 'it', sql: `ALTER TABLE ${schema}.items MODIFY qty BIGINT NOT NULL` });
      assert.equal(copy.ddlImpact.algorithm, 'copy');
      assert.ok(copy.risk.reasons.includes('table_copy'));
      // What the server says: forcing INPLACE on a type change is refused, as the estimate expects.
      await rootQuery(server, `ALTER TABLE ${schema}.items MODIFY qty BIGINT NOT NULL, ALGORITHM=INPLACE`).then(() => assert.fail('INPLACE was accepted'), error => assert.match(error.message, /ALGORITHM=INPLACE is not supported|not supported/i));
      await rootQuery(server, `ALTER TABLE ${schema}.items ADD COLUMN probe INT, ALGORITHM=INSTANT`);
      await rootQuery(server, `ALTER TABLE ${schema}.items DROP COLUMN probe`);
      assert.equal(ddl.dryRun.reason, 'ddl_commits');
      assert.equal(ddl.risk.level, 'high');
      assert.equal((await approve(ddl)).status, 'applied');
      const columns = await rootQuery(server, 'SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [schema, 'items']);
      assert.ok(columns.some(column => column.name === 'note'));

      // A production connection refuses DDL unless it is allowed there.
      profile.policy.production = true;
      await assert.rejects(changes.preview({ profileId: 'it', sql: `CREATE INDEX by_qty ON ${schema}.items (qty)` }), /does not accept DDL/);
      assert.ok(audit.some(entry => entry.action === 'MySQL change applied' && entry.details.approvedBy === 'desktop'));
      assert.ok(!JSON.stringify(audit).includes(writePassword));
    } finally {
      for (const sql of [`DROP DATABASE IF EXISTS ${other}`, `DROP DATABASE IF EXISTS ${schema}`, `DROP USER IF EXISTS '${reader}'@'%'`, `DROP USER IF EXISTS '${writer}'@'%'`]) {
        await rootQuery(server, sql).catch(() => {});
      }
    }
  });

  test(`advisor suggestions against ${server.name}: online index, ANALYZE, OPTIMIZE and SET PERSIST with its undo (#541)`, async () => {
    const suffix = crypto.randomBytes(3).toString('hex');
    const schema = `kua_adv_${suffix}`;
    const reader = `kua_adv_ro_${suffix}`;
    const writer = `kua_adv_rw_${suffix}`;
    const password = crypto.randomBytes(12).toString('hex');
    const mariadb = server.name.startsWith('maria');
    try {
      for (const sql of [
        `CREATE DATABASE ${schema}`,
        `CREATE TABLE ${schema}.items (id INT PRIMARY KEY, status VARCHAR(20)) ENGINE=InnoDB`,
        `INSERT INTO ${schema}.items VALUES (1, 'a'), (2, 'b')`,
        `CREATE USER '${reader}'@'%' IDENTIFIED BY '${password}'`,
        `CREATE USER '${writer}'@'%' IDENTIFIED BY '${password}'`,
        `GRANT REFERENCES ON ${schema}.* TO '${reader}'@'%'`,
        `GRANT SELECT, INSERT, ALTER, CREATE, DROP, INDEX ON ${schema}.* TO '${writer}'@'%'`,
        ...(mariadb ? [] : [`GRANT SYSTEM_VARIABLES_ADMIN ON *.* TO '${writer}'@'%'`]),
      ]) await rootQuery(server, sql);
      const changes = createMysqlChanges({
        resolveProfile: async () => ({
          host: server.host, port: server.port, user: reader, password, tls: 'verify', policy: { level: 0, id: 'off', production: false },
          writer: { user: writer, password }, allowDdl: false, maskColumns: [], agentSchemas: null,
        }),
        createClient: profile => createMysqlClient(profile, { connect: insecureConnect }),
        store: memoryStore(),
      });
      const run = async sql => {
        const plan = await changes.requestSuggestion({ profileId: 'it', sql });
        return changes.apply(plan.id, { sqlHash: sha256(plan.sql) });
      };
      for (const sql of [
        `CREATE INDEX \`idx_status\` ON \`${schema}\`.\`items\` (\`status\`) ALGORITHM=INPLACE LOCK=NONE`,
        `ANALYZE TABLE \`${schema}\`.\`items\``,
        `OPTIMIZE TABLE \`${schema}\`.\`items\``,
        `ALTER TABLE \`${schema}\`.\`items\` DROP INDEX \`idx_status\`, ALGORITHM=INPLACE, LOCK=NONE`,
      ]) {
        const applied = await run(sql);
        assert.equal(applied.status, 'applied', `${sql}: ${applied.error}`);
      }
      const value = async () => Number((await rootQuery(server, 'SELECT @@GLOBAL.long_query_time AS v'))[0].v);
      const before = await value();
      if (mariadb) await assert.rejects(run('SET PERSIST long_query_time = 7'), /no SET PERSIST/);
      else {
        const applied = await run('SET PERSIST long_query_time = 7');
        assert.equal(applied.status, 'applied', applied.error);
        assert.equal(await value(), 7);
        const undo = changes.reveal(await changes.revert(applied.id));
        assert.equal((await changes.apply(undo.id, { sqlHash: sha256(undo.sql) })).status, 'applied');
        assert.equal(await value(), before);
        await rootQuery(server, 'RESET PERSIST long_query_time');
      }
    } finally {
      for (const sql of [`DROP DATABASE IF EXISTS ${schema}`, `DROP USER IF EXISTS '${reader}'@'%'`, `DROP USER IF EXISTS '${writer}'@'%'`]) await rootQuery(server, sql).catch(() => {});
    }
  });
}

if (!SERVERS.length) test('MySQL integration tests (set KUA_MYSQL_IT to run them)', { skip: true }, () => {});
