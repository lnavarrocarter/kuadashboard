'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_BYTES, isSensitiveColumn, lexerSafeSqlMode, maskFragments, parseReadStatement, shapeResult,
} = require('./readQuery');

const refused = (sql, pattern, options) => assert.throws(() => parseReadStatement(sql, options), error => {
  assert.equal(error.kind, 'invalid_query', sql);
  if (pattern) assert.match(error.message, pattern, sql);
  return true;
});

test('reads that agents may run', () => {
  assert.deepEqual(parseReadStatement('SELECT id, name FROM shop.customers WHERE id = 3'), {
    statement: 'select', sql: 'SELECT id, name FROM shop.customers WHERE id = 3\nLIMIT 101', limit: 100, schemas: ['shop'],
  });
  assert.equal(parseReadStatement('select 1;  -- done').sql, 'select 1\nLIMIT 101');
  assert.equal(parseReadStatement('WITH t AS (SELECT 1 AS a LIMIT 5) SELECT a FROM t', { limit: 10 }).sql, 'WITH t AS (SELECT 1 AS a LIMIT 5) SELECT a FROM t\nLIMIT 11');
  assert.equal(parseReadStatement('SELECT REPLACE(name, "a", \'b\'), INSERT(name, 1, 2, "x") FROM t').statement, 'select');
  assert.equal(parseReadStatement('SELECT `update`, `lock` FROM `delete`').statement, 'select');
  assert.equal(parseReadStatement("SELECT 'DROP TABLE x; SLEEP(5) INTO OUTFILE' AS text").statement, 'select');
  assert.equal(parseReadStatement('SHOW INDEX FROM shop.orders').statement, 'show');
  assert.equal(parseReadStatement('DESCRIBE shop.orders').statement, 'describe');
  assert.equal(parseReadStatement('EXPLAIN FORMAT=JSON SELECT * FROM t').sql, 'EXPLAIN FORMAT=JSON SELECT * FROM t');
  assert.equal(parseReadStatement('SELECT id FROM t ORDER BY id DESC').statement, 'select');
  assert.equal(parseReadStatement('((SELECT 1))').statement, 'select');
  assert.deepEqual(parseReadStatement('SELECT * FROM t', { mode: 'explain' }), { statement: 'explain', sql: 'SELECT * FROM t', limit: 100, schemas: [] });
});

test('the row limit is applied by the server and never raised', () => {
  assert.equal(parseReadStatement('SELECT a FROM t LIMIT 10').sql, 'SELECT a FROM t LIMIT 10');
  assert.equal(parseReadStatement('SELECT a FROM t LIMIT 5000').sql, 'SELECT a FROM t LIMIT 101');
  assert.equal(parseReadStatement('SELECT a FROM t LIMIT 20, 5000').sql, 'SELECT a FROM t LIMIT 20, 101');
  assert.equal(parseReadStatement('SELECT a FROM t LIMIT 5000 OFFSET 20').sql, 'SELECT a FROM t LIMIT 101 OFFSET 20');
  assert.equal(parseReadStatement('SELECT a FROM t', { limit: 9999 }).limit, 500);
  assert.equal(parseReadStatement('SELECT a FROM t', { limit: 'x' }).limit, 100);
  // The appended LIMIT never lands inside a trailing comment.
  assert.equal(parseReadStatement('SELECT a FROM t # note').sql, 'SELECT a FROM t\nLIMIT 101');
  assert.equal(parseReadStatement('(SELECT a FROM t) UNION (SELECT b FROM u LIMIT 3)').sql, '(SELECT a FROM t) UNION (SELECT b FROM u LIMIT 3)\nLIMIT 101');
  refused('SELECT a FROM t LIMIT @n', /LIMIT n/);
  refused('SELECT a FROM t LIMIT 1 + 1', /LIMIT n/);
});

test('evasion: other statements, several statements and executable comments are refused', () => {
  for (const sql of [
    'UPDATE t SET a = 1', 'DELETE FROM t', 'INSERT INTO t VALUES (1)', 'REPLACE INTO t VALUES (1)', 'DROP TABLE t',
    'SET @a = 1', 'CALL p()', 'DO SLEEP(1)', 'HANDLER t OPEN', 'TABLE t', 'VALUES ROW(1)', 'LOAD DATA INFILE "x" INTO TABLE t',
    'ANALYZE TABLE t', 'USE mysql', '(SHOW TABLES)', '((DELETE FROM t))',
  ]) refused(sql);
  refused('SELECT 1; DROP TABLE t', /One statement/);
  refused('SELECT 1;SELECT 2', /One statement/);
  refused("SELECT ';' ; SELECT 2", /One statement/);
  refused('SELECT /*!50000 SLEEP(5) */ 1', /Block comments/);
  refused('SELECT /*+ MAX_EXECUTION_TIME(100000000) */ * FROM t', /Block comments/);
  refused('SELECT /*M! SLEEP(5) */ 1', /Block comments/);
  refused('SELECT 1 /* plain */', /Block comments/);
  refused('SELECT 1\u0000; DROP TABLE t', /control character/);
  refused('', /required/);
  refused('  ;  ', /required/);
  refused(42, /required/);
  refused(`SELECT ${'1,'.repeat(20000)}1`, /longer than/);
});

test('evasion: files, locks, waits, sequences and writes hidden in a SELECT are refused', () => {
  for (const [sql, word] of [
    ['SELECT * FROM t INTO OUTFILE "/tmp/x"', 'INTO'],
    ['SELECT * INTO DUMPFILE "/tmp/x" FROM t', 'INTO'],
    ['SELECT a INTO @v FROM t', 'INTO'],
    ['SELECT LOAD_FILE("/etc/passwd")', 'LOAD_FILE'],
    ['SELECT load_file(0x2f6574632f706173737764)', 'LOAD_FILE'],
    ['SELECT SLEEP(10)', 'SLEEP'],
    ['SELECT sleep (10)', 'SLEEP'],
    ['SELECT BENCHMARK(1e9, MD5(1))', 'BENCHMARK'],
    ['SELECT GET_LOCK("x", 10)', 'GET_LOCK'],
    ['SELECT RELEASE_ALL_LOCKS()', 'RELEASE_ALL_LOCKS'],
    ['SELECT MASTER_POS_WAIT("f", 4)', 'MASTER_POS_WAIT'],
    ['SELECT * FROM t FOR UPDATE', 'UPDATE'],
    ['SELECT * FROM t FOR SHARE', 'FOR SHARE'],
    ['SELECT * FROM t LOCK IN SHARE MODE', 'LOCK'],
    ['SELECT NEXT VALUE FOR s', 'NEXT VALUE'],
    ['SELECT NEXTVAL(s)', 'NEXTVAL'],
    ['WITH x AS (SELECT 1) UPDATE t SET a = 1', 'UPDATE'],
    ['WITH x AS (SELECT 1) DELETE FROM t', 'DELETE'],
    ['SELECT * FROM t PROCEDURE ANALYSE()', 'PROCEDURE'],
    ['EXPLAIN ANALYZE SELECT * FROM t', 'ANALYZE'],
    ['EXPLAIN FOR CONNECTION 12', 'FOR CONNECTION'],
    ['EXPLAIN UPDATE t SET a = 1', 'UPDATE'],
    ['EXPLAIN INSERT INTO t VALUES (1)', 'INSERT'],
    ['SHOW CREATE USER root', 'CREATE'],
    ['SELECT sys_exec("id")', 'SYS_EXEC'],
  ]) refused(sql, new RegExp(`"${word}" is not allowed`));
});

test('evasion: quotes, escapes and comments are read the way MySQL reads them', () => {
  // An escaped quote keeps the string open: the danger is inside it, harmless.
  assert.equal(parseReadStatement("SELECT 'it\\'s; DROP TABLE t' AS a").statement, 'select');
  assert.equal(parseReadStatement("SELECT 'it''s; SLEEP(1)' AS a").statement, 'select');
  assert.equal(parseReadStatement('SELECT "a\\" ; SLEEP(1)" AS a').statement, 'select');
  // A backquote identifier takes no backslash escape: what follows it is code, and is checked.
  refused('SELECT `a\\` , SLEEP(1)', /SLEEP/);
  refused("SELECT 'a\\'", /not closed/);
  refused('SELECT `a', /not closed/);
  // "--" without a space is two minus signs, not a comment.
  refused('SELECT 1 --1\n; DROP TABLE t', /One statement/);
  assert.equal(parseReadStatement('SELECT 1 --1').statement, 'select');
  refused('SELECT 1 -- hidden\nUNION SELECT SLEEP(1)', /SLEEP/);
  refused('SELECT 1 # hidden\n INTO @x', /INTO/);
  // The session's sql_mode is made to match: no NO_BACKSLASH_ESCAPES, no ANSI_QUOTES.
  assert.equal(lexerSafeSqlMode('ANSI_QUOTES,STRICT_TRANS_TABLES,NO_BACKSLASH_ESCAPES,ONLY_FULL_GROUP_BY'), 'STRICT_TRANS_TABLES,ONLY_FULL_GROUP_BY');
  assert.equal(lexerSafeSqlMode(''), '');
});

test('explain_query takes only a SELECT and adds EXPLAIN itself', () => {
  refused('EXPLAIN SELECT 1', /KUA adds EXPLAIN/, { mode: 'explain' });
  refused('SHOW TABLES', /KUA adds EXPLAIN/, { mode: 'explain' });
  refused('SELECT SLEEP(1)', /SLEEP/, { mode: 'explain' });
  assert.equal(parseReadStatement('WITH a AS (SELECT 1) SELECT * FROM a;', { mode: 'explain' }).sql, 'WITH a AS (SELECT 1) SELECT * FROM a');
});

test('sensitive columns are masked by name, with the fragments a connection adds', () => {
  for (const name of ['email', 'user_email', 'EmailAddress', 'password_hash', 'api_key', 'apiKey', 'rut', 'cliente_rut', 'card_number', 'telefono', 'phone', 'birth_date', 'reset_token', 'iban'])
    assert.ok(isSensitiveColumn(name), name);
  for (const name of ['id', 'route', 'truth', 'total', 'created_at', 'status', 'name', 'country'])
    assert.ok(!isSensitiveColumn(name), name);
  assert.deepEqual(maskFragments(' Salario, nota_medica ,'), ['salario', 'notamedica']);
  assert.ok(isSensitiveColumn('nota_medica', maskFragments('nota_medica')));
});

test('results: masked columns, limited rows and bytes, values made safe to send', () => {
  const fields = [
    { name: 'id', orgName: 'id', orgTable: 'customers', db: 'shop' },
    { name: 'contact', orgName: 'email', orgTable: 'customers', db: 'shop' },
    { name: 'photo', orgName: 'photo', orgTable: 'customers', db: 'shop' },
    { name: 'notes', orgName: 'notes', orgTable: 'customers', db: 'shop' },
  ];
  const rows = [
    [1, 'a@b.cl', Buffer.from('xyz'), 'x'.repeat(3000)],
    [2, null, null, { tag: 1 }],
    [3, 'c@d.cl', null, 'ok'],
  ];
  const result = shapeResult({ rows, fields }, { limit: 2 });
  assert.deepEqual(result.masked, ['contact'], 'an alias does not hide the column it reads');
  assert.equal(result.truncated, 'rows');
  assert.equal(result.rowCount, 2);
  assert.equal(result.rows[0][1], '[masked]');
  assert.equal(result.rows[0][2], '[binary, 3 bytes]');
  assert.match(result.rows[0][3], /… \[3000 characters\]$/);
  assert.deepEqual(result.rows[1], [2, null, null, '{"tag":1}']);
  assert.deepEqual(result.columns[0], { name: 'id', table: 'customers', schema: 'shop', masked: false });

  const big = shapeResult({ rows: Array.from({ length: 500 }, (_, i) => [i, 'y'.repeat(1999)]), fields: [{ name: 'id' }, { name: 'text' }] }, { limit: 500 });
  assert.equal(big.truncated, 'bytes');
  assert.ok(JSON.stringify(big.rows).length <= MAX_BYTES);

  assert.throws(() => shapeResult({ rows, fields }, { allowedSchemas: ['crm'] }), { kind: 'schema_not_allowed', message: /shop/ });
  assert.equal(shapeResult({ rows: [], fields: [{ name: 'n' }] }, { allowedSchemas: ['crm'] }).rowCount, 0, 'an expression has no schema');
});

test('security review (#533): what got past the first version is refused now', () => {
  // MySQL ends a number before letters: 1.0FOR is 1.0 FOR, 1e1INTO is 1e1 INTO.
  refused('SELECT * FROM (SELECT id FROM shop.customers WHERE id > 1.0FOR SHARE) d', /"FOR SHARE" is not allowed/);
  refused('SELECT id FROM shop.customers WHERE id > 1.0LOCK IN SHARE MODE', /"LOCK" is not allowed/);
  refused('SELECT 1.5INTO @a', /"INTO" is not allowed/);
  refused('SELECT 1e1INTO @a', /"INTO" is not allowed/);
  assert.equal(parseReadStatement('SELECT 1.5, 2e3, 0x1F, 1e5 FROM shop.t').statement, 'select');
  // A quoted name before ( still calls the built-in function.
  for (const name of ['SLEEP', 'GET_LOCK', 'BENCHMARK', 'RELEASE_ALL_LOCKS', 'LOAD_FILE', 'MASTER_GTID_WAIT']) {
    refused(`SELECT \`${name.toLowerCase()}\`(1)`, new RegExp(`"${name}" is not allowed`));
  }
  assert.equal(parseReadStatement('SELECT `sleep` FROM shop.t').statement, 'select', 'a column named sleep is fine');
  // Other sessions' statements carry their values.
  refused('SHOW FULL PROCESSLIST', /PROCESSLIST/);
  refused('SELECT info FROM information_schema.PROCESSLIST', /PROCESSLIST/);
  refused('SHOW ENGINE INNODB STATUS', /SHOW ENGINE/);
  refused('SHOW EXPLAIN FOR 12', /SHOW EXPLAIN/);
  refused('SHOW PROFILE FOR QUERY 1', /PROFILE/);
  refused('SELECT trx_query FROM information_schema.INNODB_TRX', /INNODB_TRX/);
  refused('SELECT sql_text FROM performance_schema.events_statements_history', /performance_schema is not read/);
  refused('SELECT * FROM `sys`.`session`', /sys is not read/);
  refused('SELECT user, authentication_string FROM mysql.user', /mysql is not read/);
  // Schema qualifiers are reported so the route can hold them to the connection's list.
  assert.deepEqual(parseReadStatement('SELECT (SELECT email FROM crm.people LIMIT 1) AS x FROM `shop`.orders o WHERE o.id = @@session.x').schemas, ['crm', 'shop', 'o', 'session']);
  assert.throws(() => shapeResult({ rows: { affectedRows: 0 }, fields: [] }), /returned no rows/);
  assert.throws(() => shapeResult({ rows: [], fields: [{ name: 'x', db: 'performance_schema' }] }), /performance_schema is not read/);
});
