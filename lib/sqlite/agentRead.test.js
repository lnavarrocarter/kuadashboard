'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Database = require('better-sqlite3');
const { createSqliteClient } = require('./client');
const { sqliteAgentExplain, sqliteAgentRead } = require('./agentRead');

function app() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-sqlite-agent-'));
  const file = path.join(dir, 'app.db');
  const db = new Database(file);
  db.exec(`CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, password_hash TEXT, city TEXT);
    CREATE INDEX users_city ON users (city);
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 300)
    INSERT INTO users (name, password_hash, city) SELECT 'user' || i, 'hash-' || i, 'C' || (i % 5) FROM n;`);
  db.close();
  return { dir, file, session: createSqliteClient({ file }, { dataDirs: [] }).session };
}

test('an agent reads rows of a SQLite file with a limit, masked columns (aliases too) and the plan', async () => {
  const { dir, file, session } = app();
  try {
    const page = await sqliteAgentRead(session, { sql: 'SELECT id, name, password_hash, password_hash AS h FROM users ORDER BY id', limit: 5 }, { mask: [] });
    assert.equal(page.rowCount, 5);
    assert.equal(page.truncated, 'rows');
    assert.deepEqual(page.rows[0], [1, 'user1', '[masked]', '[masked]']);
    assert.deepEqual(page.masked, ['password_hash', 'h']);
    const extra = await sqliteAgentRead(session, { sql: 'SELECT city FROM users LIMIT 1' }, { mask: ['city'] });
    assert.deepEqual(extra.rows, [['[masked]']]);
    const plan = await sqliteAgentExplain(session, { sql: "SELECT * FROM users WHERE city = 'C1'" });
    assert.ok(plan.plan.some(step => /users_city/.test(step.detail)));
    // The file never changes: writes, ATTACH and several statements are refused by the reader.
    const before = fs.readFileSync(file);
    for (const sql of ["UPDATE users SET name = 'x'", 'DELETE FROM users', `ATTACH '${path.join(dir, 'other.db')}' AS o`, 'CREATE TABLE t (a)', 'PRAGMA user_version = 3', 'SELECT 1; DELETE FROM users']) {
      await assert.rejects(sqliteAgentRead(session, { sql }), error => error.kind === 'invalid_query', sql);
    }
    await assert.rejects(sqliteAgentRead(session, { sql: 'EXPLAIN SELECT 1' }), /explain_query/);
    assert.ok(fs.readFileSync(file).equals(before));
    assert.ok(!fs.existsSync(path.join(dir, 'other.db')));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
