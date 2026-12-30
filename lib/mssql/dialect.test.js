'use strict';
// SQL Server in the shared SQL layers (#627): the data viewer's pages and edits, the SQL editor's
// writes, an agent's reads and the connection keys.

const test = require('node:test');
const assert = require('node:assert/strict');
const { readRows } = require('../databases/rows');
const { previewEdits } = require('../databases/edits');
const { parseWriteStatement, runSqlWrite } = require('../databases/sqlWrites');
const { parseAgentRead, runAgentRead } = require('./agentRead');
const { exactColumns } = require('./client');
const { unqualifiedOf } = require('./readQuery');
const { profileFromKeys } = require('../../routes/mysql');

const table = {
  schema: 'sales', name: 'orders', keyKind: 'primary', primaryKey: ['id'],
  columns: [{ name: 'id', type: 'int', extra: 'identity' }, { name: 'note', type: 'nvarchar(100)' }, { name: 'doc', type: 'xml' }, { name: 'twice', type: 'int', extra: 'generated stored' }],
};

test('viewer pages use OFFSET … FETCH with an ORDER BY, [names] and @p parameters', async () => {
  let sent;
  const session = fn => fn(async (sql, params) => { sent = { sql, params }; return { rows: [], fields: [] }; });
  await readRows(session, 'mssql', table, { limit: 50, offset: 100, filters: [{ column: 'note', op: 'contains', value: '50%' }] });
  assert.match(sent.sql, /^SELECT \[id\], \[note\], \[doc\], \[twice\] FROM \[sales\]\.\[orders\] WHERE CAST\(\[note\] AS nvarchar\(max\)\) LIKE @p1 ESCAPE '\\'/);
  assert.match(sent.sql, /ORDER BY \[id\] ASC OFFSET 100 ROWS FETCH NEXT 51 ROWS ONLY$/);
  assert.deepEqual(sent.params, ['%50\\%%']);
});

test('viewer edits: NULL-safe comparisons, no xml comparison, keys by OUTPUT … INTO, IDENTITY_INSERT to put a row back', () => {
  const { statements } = previewEdits('mssql', table, [
    { op: 'update', key: { id: '1' }, set: { note: 'b' }, original: { note: 'a', doc: '<x/>' } },
    { op: 'insert', values: { note: 'n' } },
    { op: 'insert', values: { id: '9', note: 'back' } },
  ]);
  assert.equal(statements[0].sql, 'UPDATE [sales].[orders] SET [note] = @p1 WHERE [id] = @p2 AND ([note] = @p3 OR ([note] IS NULL AND @p3 IS NULL))');
  assert.equal(statements[1].sql, [
    'DECLARE @kua_keys TABLE ([id] sql_variant)',
    'INSERT INTO [sales].[orders] ([note]) OUTPUT INSERTED.[id] INTO @kua_keys VALUES (@p1)',
    'DECLARE @kua_n bigint = @@ROWCOUNT', 'SELECT @kua_n AS kua_count', 'SELECT * FROM @kua_keys',
  ].join(';\n'));
  assert.match(statements[2].sql, /^DECLARE @kua_keys TABLE \(\[id\] sql_variant\);\nSET IDENTITY_INSERT \[sales\]\.\[orders\] ON;\nINSERT INTO \[sales\]\.\[orders\] \(\[id\], \[note\]\) OUTPUT INSERTED\.\[id\] INTO @kua_keys VALUES \(@p1, @p2\);\nDECLARE @kua_n bigint = @@ROWCOUNT;\nSET IDENTITY_INSERT \[sales\]\.\[orders\] OFF;/);
});

test('editor writes: one table, no TOP, OUTPUT, hints, joins, MERGE, procedures, variables or three-part names', () => {
  const parsed = parseWriteStatement('mssql', "UPDATE [sales].[orders] SET note = N'x' WHERE id = 1");
  assert.deepEqual([parsed.op, parsed.schema, parsed.table, parsed.columns, parsed.where], ['update', 'sales', 'orders', ['note'], 'id = 1']);
  const refuse = (sql, pattern) => assert.throws(() => parseWriteStatement('mssql', sql), pattern, sql);
  refuse('UPDATE TOP (1) sales.orders SET note = 1', /TOP/);
  refuse('DELETE FROM sales.orders OUTPUT DELETED.id WHERE id = 1', /OUTPUT/);
  refuse('UPDATE sales.orders WITH (TABLOCK) SET note = 1', /hints|WITH/);
  refuse('DELETE FROM sales.orders FROM sales.orders o JOIN sales.x ON 1 = 1', /one table|joins/);
  refuse('MERGE sales.orders AS t USING x ON 1 = 1 WHEN MATCHED THEN DELETE', /INSERT, UPDATE or DELETE/);
  refuse("UPDATE sales.orders SET note = 1 WHERE id = 1; EXEC xp_cmdshell 'x'", /One statement/);
  refuse('UPDATE sales.orders SET note = @v WHERE id = 1', /Variables/);
  refuse('UPDATE shop.sales.orders SET note = 1 WHERE id = 1', /schema\.table/);
  refuse('DELETE FROM sales.orders WHERE id IN (SELECT TOP 1 id FROM sales.orders ORDER BY id)', /TOP/);
});

test('editor writes lock the rows with UPDLOCK, HOLDLOCK and read an insert\'s keys with OUTPUT', async () => {
  const sent = [];
  const writeSession = fn => fn(async sql => {
    sent.push(sql);
    if (/^SELECT TOP/.test(sql)) return [{ id: 1, note: 'a', doc: null, twice: 2 }];
    if (/^SELECT \[id\]/.test(sql)) return [{ id: 1, note: 'b', doc: null, twice: 2 }];
    return { rows: /OUTPUT/.test(sql) ? [{ id: 7 }] : [], count: 1 };
  });
  await runSqlWrite(writeSession, 'mssql', { parsed: parseWriteStatement('mssql', "UPDATE sales.orders SET note = 'b' WHERE id = 1"), table, mode: 'preview' });
  assert.equal(sent[0], 'SELECT TOP (501) [id], [note], [doc], [twice] FROM [sales].[orders] WITH (UPDLOCK, HOLDLOCK) WHERE id = 1');
  sent.length = 0;
  await runSqlWrite(writeSession, 'mssql', { parsed: parseWriteStatement('mssql', "INSERT INTO sales.orders (note) VALUES ('n')"), table, mode: 'preview' });
  assert.match(sent[0], /^DECLARE @kua_keys TABLE \(\[id\] sql_variant\);\nINSERT INTO sales\.orders \(note\) OUTPUT INSERTED\.\[id\] INTO @kua_keys VALUES \('n'\);\nDECLARE @kua_n bigint = @@ROWCOUNT;/);
});

test('agent reads: no catalog procedures, no EXPLAIN keyword, no other database', () => {
  assert.deepEqual(parseAgentRead('SELECT id FROM sales.orders o JOIN hr.people p ON 1 = 1').schemas, ['sales', 'hr']);
  assert.throws(() => parseAgentRead("EXEC sp_help 'x'"), /catalog procedures are for the person/);
  assert.throws(() => parseAgentRead('EXPLAIN SELECT 1', { mode: 'explain' }), /without EXPLAIN/);
  assert.throws(() => parseAgentRead('SELECT * FROM other.dbo.t'), /database other/);
  assert.throws(() => parseAgentRead('DELETE FROM dbo.t'), /preview_database_change/);
});

test('connection keys: sign-in, instance and tenant are checked', () => {
  const base = { DB_ENGINE: 'mssql', MYSQL_HOST: 'db', MYSQL_USER: 'kua', MYSQL_PASSWORD: 'pw' };
  assert.deepEqual(profileFromKeys(base).mssql, { auth: 'sql' });
  assert.deepEqual(profileFromKeys({ ...base, DB_MSSQL_AUTH: 'ntlm', DB_MSSQL_DOMAIN: 'CORP', DB_MSSQL_INSTANCE: 'SQLEXPRESS' }).mssql, { auth: 'ntlm', instance: 'SQLEXPRESS', domain: 'CORP' });
  assert.throws(() => profileFromKeys({ ...base, DB_MSSQL_AUTH: 'kerberos' }), /DB_MSSQL_AUTH/);
  assert.throws(() => profileFromKeys({ ...base, DB_MSSQL_AUTH: 'ntlm' }), /DB_MSSQL_DOMAIN/);
  assert.throws(() => profileFromKeys({ ...base, DB_MSSQL_INSTANCE: 'a b' }), /DB_MSSQL_INSTANCE/);
  assert.equal(profileFromKeys(base).engine, 'mssql');
});

test('an undo is written from exact text, puts back only what changed, and never a rowversion', async () => {
  const wide = {
    schema: 'dbo', name: 'p', keyKind: 'primary', primaryKey: ['id'],
    columns: [{ name: 'id', type: 'int' }, { name: 'name', type: 'nvarchar(20)' }, { name: 'at', type: 'datetime2(7)' }, { name: 'off', type: 'datetimeoffset(7)' }, { name: 'amt', type: 'decimal(28,8)' }, { name: 'paid', type: 'money' }, { name: 'v', type: 'timestamp', extra: 'generated rowversion' }],
  };
  assert.equal(exactColumns(wide.columns.slice(1, 6), 't'), 't.[name], CONVERT(varchar(50), t.[at], 121) AS [at], CONVERT(varchar(50), t.[off], 121) AS [off], CONVERT(varchar(50), t.[amt]) AS [amt], CONVERT(varchar(50), t.[paid], 2) AS [paid]'.replaceAll('t.[', '[t].['));
  const row = { id: 1, name: 'a', at: '2026-01-02 03:04:05.1234567', off: '2026-01-02 03:04:05.1234567 -03:00', amt: '12345678901234567890.12345678', paid: '1.0000', v: Buffer.from([1]) };
  const writeSession = fn => fn(async sql => (/^SELECT TOP/.test(sql) ? [row] : /^SELECT/.test(sql) ? [{ ...row, name: 'b', v: Buffer.from([2]) }] : { rows: [], count: 1 }));
  const updated = await runSqlWrite(writeSession, 'mssql', { parsed: parseWriteStatement('mssql', "UPDATE dbo.p SET name = 'b' WHERE id = 1"), table: wide, mode: 'apply' });
  assert.deepEqual(updated.inverse[0].set, { name: 'a' });
  const deleted = await runSqlWrite(writeSession, 'mssql', { parsed: parseWriteStatement('mssql', 'DELETE FROM dbo.p WHERE id = 1'), table: wide, mode: 'apply' });
  assert.equal(deleted.inverse[0].values.amt, row.amt);
  assert.equal(deleted.inverse[0].values.off, row.off);
  assert.ok(!('v' in deleted.inverse[0].values));
});

test('a NULL is written as NULL, which a binary column takes', () => {
  const { statements } = previewEdits('mssql', table, [{ op: 'insert', values: { note: null, doc: '<x/>' } }]);
  assert.match(statements[0].sql, /VALUES \(NULL, @p1\)/);
  assert.deepEqual(statements[0].params, ['<x/>']);
});

test('agent reads: tables without a schema are found wherever SQL Server takes a table name', () => {
  const tables = sql => unqualifiedOf(sql).tables;
  assert.deepEqual(tables("SELECT STRING_AGG(who, ';') FROM salaries"), ['salaries']);
  assert.deepEqual(tables('SELECT a, b FROM sales.o o, [salaries] s JOIN x ON o.a = s.b, y WHERE c IN (1, d)'), ['salaries', 'x', 'y']);
  assert.deepEqual(tables('SELECT 1 FROM (a CROSS JOIN sales.o) CROSS APPLY f(b, c) ORDER BY d, e'), ['a', 'f']);
  assert.deepEqual(tables("SELECT 1 FROM sales.o FOR SYSTEM_TIME AS OF '2026-01-01', salaries"), ['salaries']);
  assert.deepEqual(tables('SELECT (SELECT MAX(who) FROM salaries), status FROM sales.o GROUP BY status, z'), ['salaries']);
  assert.throws(() => parseAgentRead('SELECT MAX(email) FROM otherdb..users'), /between dots/);
  assert.throws(() => parseAgentRead('SELECT MAX(email) FROM .users'), /between dots/);
  assert.throws(() => parseAgentRead("SELECT COUNT(*) FROM CONTAINSTABLE(salaries, who, 'a')"), /names a table/);
});

test('an agent cannot aggregate a table outside its schemas, nor a system view, by leaving the schema out', async () => {
  const run = (sql, schemaOf) => runAgentRead(fn => fn(async (text, params) => {
    if (/sys\.schemas/.test(text)) return [{ name: 'sales' }, { name: 'dbo' }, { name: 'sys' }];
    if (/OBJECT_ID/.test(text)) return params.map(name => ({ name, schema: schemaOf[name] || null }));
    if (/describe_first/.test(text)) return [{ name: 'a' }];
    return /^(SELECT|WITH)/.test(text) ? { rows: [['x']], fields: [{ name: 'a' }] } : [];
  }, { version: '16' }), { agentSchemas: ['sales'] }, { sql });
  await assert.rejects(run('SELECT COUNT(*) AS a FROM salaries', { salaries: 'dbo' }), error => error.kind === 'schema_not_allowed');
  await assert.rejects(run('SELECT MAX(name) AS a FROM sysobjects', { sysobjects: 'sys' }), /system object/);
  assert.equal((await run('WITH c AS (SELECT 1 AS n FROM sales.o) SELECT COUNT(*) AS a FROM c', {})).answer.rowCount, 1);
});
