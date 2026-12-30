'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseMssqlRead, qualifiersOf, runMssqlRead, tokenize } = require('./readQuery');

const refused = (sql, pattern) => assert.throws(() => parseMssqlRead(sql), error => error.kind === 'invalid_query' && pattern.test(error.message), sql);

test('the T-SQL tokenizer keeps strings, N strings, [names] and comments apart from words', () => {
  const sql = "SELECT [select], N'it''s', \"x\" /* a /* nested */ c */ -- tail\nFROM t";
  const tokens = tokenize(sql).filter(token => token.type !== 'punct');
  assert.deepEqual(tokens.map(token => [token.type, token.type === 'string' ? sql.slice(token.start, token.end) : token.value]), [
    ['word', 'SELECT'], ['identifier', 'select'], ['string', "N'it''s'"], ['identifier', 'x'], ['word', 'FROM'], ['word', 't'],
  ]);
});

test('reads: SELECT, WITH … SELECT, EXPLAIN SELECT and catalog procedures with literal arguments', () => {
  assert.equal(parseMssqlRead('SELECT TOP 5 * FROM dbo.orders ORDER BY id').statement, 'select');
  assert.equal(parseMssqlRead('WITH x AS (SELECT 1 AS n) SELECT n FROM x;').statement, 'select');
  const explain = parseMssqlRead('EXPLAIN SELECT * FROM dbo.orders');
  assert.deepEqual([explain.statement, explain.sql], ['explain', 'SELECT * FROM dbo.orders']);
  const exec = parseMssqlRead("EXEC sp_help 'dbo.orders'");
  assert.deepEqual([exec.statement, exec.procedure], ['exec', 'sp_help']);
  assert.equal(parseMssqlRead('SELECT @@VERSION AS v').statement, 'select');
  assert.equal(parseMssqlRead('SELECT [insert], [drop] FROM dbo.words').statement, 'select');
  assert.equal(parseMssqlRead('SELECT id FROM dbo.t ORDER BY id OFFSET 0 ROWS FETCH NEXT 10 ROWS ONLY').statement, 'select');
});

test('writes, other statements, procedures, locks, variables and temp tables are refused', () => {
  refused('DELETE FROM dbo.orders', /reads/);
  refused('SELECT * INTO dbo.copy FROM dbo.orders', /INTO/);
  refused('SELECT * FROM dbo.orders WITH (UPDLOCK)', /UPDLOCK/);
  refused('SELECT * FROM dbo.orders WITH (XLOCK, ROWLOCK)', /XLOCK/);
  refused("EXEC xp_cmdshell 'dir'", /catalog procedures/);
  refused("EXEC sp_configure 'show advanced options', 1", /catalog procedures/);
  refused("SELECT * FROM OPENROWSET('SQLNCLI', 'x', 'SELECT 1')", /OPENROWSET/);
  refused("SELECT * FROM OPENQUERY(srv, 'SELECT 1')", /OPENQUERY/);
  refused('SELECT 1; DROP TABLE dbo.orders', /One statement/);
  refused("WAITFOR DELAY '00:00:05'", /reads/);
  refused('SELECT NEXT VALUE FOR dbo.seq', /sequence/);
  refused('SELECT * FROM #temp', /temporary|#/);
  refused('SELECT @x', /variable|@/);
  refused('WITH x AS (SELECT 1 AS n) DELETE FROM x', /DELETE/);
  refused('SET ROWCOUNT 0', /reads/);
  refused('USE master', /reads/);
});

test('qualifiersOf names the schemas and databases a statement reads', () => {
  assert.deepEqual(qualifiersOf('SELECT * FROM sales.orders o JOIN [hr].[people] p ON 1 = 1'), [{ name: 'sales', database: false }, { name: 'hr', database: false }]);
  assert.deepEqual(qualifiersOf('SELECT * FROM other.dbo.t'), [{ name: 'other', database: true }, { name: 'dbo', database: false }]);
  assert.deepEqual(qualifiersOf('SELECT o.id FROM orders o'), [{ name: 'o', database: false }]);
});

test('runMssqlRead limits rows with SET ROWCOUNT and resets it; EXPLAIN turns SHOWPLAN_TEXT on and off', async () => {
  const sent = [];
  const query = async (sql, params, options) => { sent.push([sql, options || {}]); return { rows: [[1]], fields: [{ name: 'n' }] }; };
  await runMssqlRead(query, parseMssqlRead('SELECT 1 AS n'), 10);
  assert.deepEqual(sent.map(([sql]) => sql), ['SET ROWCOUNT 11', 'SELECT 1 AS n', 'SET ROWCOUNT 0']);
  sent.length = 0;
  const { plan } = await runMssqlRead(query, parseMssqlRead('EXPLAIN SELECT 1 AS n'), 10);
  assert.equal(plan, true);
  assert.deepEqual(sent.map(([sql]) => sql), ['SET SHOWPLAN_TEXT ON', 'SELECT 1 AS n', 'SET SHOWPLAN_TEXT OFF']);
  assert.equal(sent[1][1].lastResult, true);
});

test('words SQL Server separates without a plain space do not hide a statement', () => {
  const refuse = (sql, pattern) => assert.throws(() => parseMssqlRead(sql), pattern, JSON.stringify(sql));
  // "1COMMIT" is the number 1 and COMMIT: it would end the transaction KUA rolls back.
  refuse('SELECT 1COMMIT SELECT 1DELETE FROM dbo.t', /space after a number/);
  for (const sql of ['SELECT 1.COMMIT', 'SELECT 0xCOMMIT', 'SELECT 1eCOMMIT', 'SELECT .5COMMIT', 'SELECT 1INTO dbo.x FROM dbo.t']) refuse(sql, /space after a number/);
  for (const space of ['\u00a0', '\u0085', '\u2003', '\u200b', '\u2028', '\u3000']) refuse(`SELECT 1 AS a${space}COMMIT`, /special space/);
  refuse('SELECT 1 --x\rCOMMIT', /"COMMIT" is not allowed/);
  for (const sql of ['SELECT 1.5, .5, 1e10, 1.5E-3, 0xFF, 1. FROM dbo.t', 'SELECT añо, 名前 FROM dbo.t', "SELECT N'a\u00a0b', [a\u00a0b] FROM dbo.t"]) assert.equal(parseMssqlRead(sql).statement, 'select');
});

test('sp_spaceused never takes @updateusage, by name or by position', () => {
  for (const sql of ["EXEC sp_spaceused @updateusage = N'TRUE'", "EXEC sp_spaceused NULL, 'true'", "EXEC sp_spaceused 'dbo.t', @UpdateUsage = 'true'"]) assert.throws(() => parseMssqlRead(sql), /changes the catalog/, sql);
  for (const sql of ['EXEC sp_spaceused', "EXEC sp_spaceused 'dbo.t'", "EXEC sp_spaceused @objname = 'dbo.t', @mode = 'ALL'"]) assert.equal(parseMssqlRead(sql).procedure, 'sp_spaceused');
});
