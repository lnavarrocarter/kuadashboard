'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseWriteStatement } = require('./writeStatement');

const refused = (sql, pattern) => assert.throws(() => parseWriteStatement(sql), error => {
  assert.equal(error.kind, 'invalid_query', sql);
  if (pattern) assert.match(error.message, pattern, sql);
  return true;
});

test('DML of one table: its table, WHERE, ORDER BY and LIMIT', () => {
  assert.deepEqual(parseWriteStatement('UPDATE shop.orders SET total = total * 1.1 WHERE customer_id = 3 AND (status = "x" OR id IN (SELECT id FROM shop.late)) ORDER BY id LIMIT 10;'), {
    sql: 'UPDATE shop.orders SET total = total * 1.1 WHERE customer_id = 3 AND (status = "x" OR id IN (SELECT id FROM shop.late)) ORDER BY id LIMIT 10',
    schemas: ['shop'], kind: 'update', table: { schema: 'shop', name: 'orders' },
    where: 'customer_id = 3 AND (status = "x" OR id IN (SELECT id FROM shop.late))', orderBy: 'id', limit: 10,
    mirror: ['SELECT (total * 1.1) FROM shop.orders WHERE customer_id = 3 AND (status = "x" OR id IN (SELECT id FROM shop.late)) LIMIT 0'],
  });
  const removal = parseWriteStatement('DELETE LOW_PRIORITY FROM `shop`.`old orders` WHERE created_at < "2020-01-01"');
  assert.deepEqual([removal.kind, removal.table, removal.where, removal.limit], ['delete', { schema: 'shop', name: 'old orders' }, 'created_at < "2020-01-01"', null]);
  assert.equal(parseWriteStatement('UPDATE shop.t SET a = 1').where, '', 'no WHERE is allowed, and judged high risk later');
  assert.equal(parseWriteStatement('INSERT INTO shop.t (a, b) VALUES (1, 2), (3, 4) ON DUPLICATE KEY UPDATE b = VALUES(b)').kind, 'insert');
  assert.equal(parseWriteStatement('INSERT IGNORE shop.t SET a = 1').kind, 'insert');
  assert.equal(parseWriteStatement('REPLACE INTO shop.t SELECT * FROM shop.u').kind, 'replace');
});

test('DDL that KUA runs, and what it leaves to a person', () => {
  assert.deepEqual(parseWriteStatement('ALTER TABLE shop.orders ADD COLUMN note VARCHAR(50), DROP COLUMN old').ddl, 'alter table');
  assert.equal(parseWriteStatement('CREATE TABLE IF NOT EXISTS shop.audit (id INT PRIMARY KEY)').ddl, 'create table');
  assert.deepEqual(parseWriteStatement('CREATE UNIQUE INDEX by_email ON shop.customers (email)').table, { schema: 'shop', name: 'customers' });
  assert.equal(parseWriteStatement('DROP INDEX by_email ON shop.customers').ddl, 'drop index');
  for (const sql of ['DROP TABLE shop.t', 'DROP DATABASE shop', 'TRUNCATE TABLE shop.t', 'RENAME TABLE shop.a TO shop.b', 'CREATE USER x', 'SELECT 1', 'SET GLOBAL read_only = 0', 'CREATE VIEW shop.v AS SELECT 1', 'CREATE TRIGGER shop.x AFTER UPDATE ON shop.t FOR EACH ROW SET @a = 1'])
    refused(sql, /for a person to run|not allowed/);
  // What drops, moves or copies data, or keeps it elsewhere.
  for (const sql of ['ALTER TABLE shop.t DISCARD TABLESPACE', 'ALTER TABLE shop.t DROP PARTITION p0', 'ALTER TABLE shop.t RENAME TO shop.gone',
    'CREATE TABLE shop.copy AS SELECT * FROM shop.users', 'CREATE TABLE shop.copy SELECT * FROM shop.users', 'ALTER TABLE shop.t ENGINE = BLACKHOLE',
    "CREATE TABLE shop.f (id INT) ENGINE=FEDERATED CONNECTION='mysql://u@h/db/t'", "CREATE TABLE shop.d (id INT) DATA DIRECTORY = '/tmp'", 'ALTER TABLE shop.t REMOVE PARTITIONING'])
    refused(sql, /for a person to run|only InnoDB/);
  assert.equal(parseWriteStatement('CREATE TABLE shop.e (id INT, at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP) ENGINE = InnoDB').ddl, 'create table', 'DDL defaults may use the time');
});

test('DML gives the same result when approved as in its rehearsal', () => {
  refused("UPDATE shop.t SET note = IF(@@max_execution_time = 10000, 'harmless', 'EVIL') WHERE id = 1", /Variables/);
  refused('UPDATE shop.t SET a = @x WHERE id = 1', /Variables/);
  refused('UPDATE shop.t SET a = 1 WHERE id = 1 AND @x := 5', /Variables/);
  for (const sql of ['UPDATE shop.t SET at = NOW() WHERE id = 1', 'DELETE FROM shop.t WHERE RAND() < 0.5', 'UPDATE shop.t SET a = CONNECTION_ID()',
    'UPDATE shop.t SET a = 1 WHERE id = IF(CURRENT_USER() = "x", 1, 2)', 'INSERT INTO shop.t (a) VALUES (UUID())', 'UPDATE shop.t SET at = CURRENT_TIMESTAMP'])
    refused(sql, /can give another value/);
  refused('UPDATE shop.t SET qty = qty WHERE id = 1 AND shop.f_side() = 1', /Stored functions/);
  refused('UPDATE shop.t SET qty = qty WHERE id = 1 AND `shop`.`f_side`() = 1', /Stored functions/);
  refused('UPDATE shop.t SET a = 1 WHERE id = 1 AND SETVAL(shop.seq, 900000) > 0', /SETVAL/);
  refused('UPDATE shop.t SET a = 1 WHERE id = 1 AND NEXT VALUE FOR shop.seq > 0', /NEXT VALUE/);
  assert.equal(parseWriteStatement('UPDATE shop.t SET `user` = 1, x = t.version WHERE id = 1').kind, 'update', 'columns named like functions, quoted or qualified');
  assert.equal(parseWriteStatement('INSERT INTO shop.t (a, b) VALUES (1, 2)').mirror.length, 0, 'literals read nothing');
});

test('what a person reads is what runs', () => {
  refused(`UPDATE shop.users SET bio = '${'x'.repeat(4000)}', is_admin = 1 WHERE id = 7`, /longer than 4000/);
  refused("UPDATE shop.t SET note = 'x\u202E' WHERE id = 1", /invisible/);
  refused('UPDATE shop.t SET note = 1 WHERE id = 1\u200B', /invisible/);
});

test('every schema a statement names is known, also one that starts with a digit', () => {
  assert.deepEqual(parseWriteStatement('UPDATE `9prod`.users SET role = 1 WHERE id = 1').schemas, ['9prod']);
  assert.deepEqual(parseWriteStatement('UPDATE shop.t SET a = (SELECT pw FROM `2026_hr`.salaries LIMIT 1) WHERE id = 1.5').schemas.sort(), ['2026_hr', 'shop']);
});

test('mirror: what the statement reads, for the read user', () => {
  assert.deepEqual(parseWriteStatement("UPDATE shop.t SET note = CONCAT(a, (SELECT token FROM shop.secrets WHERE id = 1)), b = DEFAULT WHERE id = 3").mirror,
    ["SELECT (CONCAT(a, (SELECT token FROM shop.secrets WHERE id = 1))), (NULL) FROM shop.t WHERE id = 3 LIMIT 0"]);
  assert.deepEqual(parseWriteStatement('DELETE FROM shop.t WHERE id IN (SELECT id FROM shop.u)').mirror, ['SELECT 1 FROM shop.t WHERE id IN (SELECT id FROM shop.u) LIMIT 0']);
  assert.deepEqual(parseWriteStatement('INSERT INTO shop.t (a, b) SELECT x, y FROM shop.u WHERE z = 1').mirror, ['SELECT 1 FROM (SELECT x, y FROM shop.u WHERE z = 1) AS kua_source LIMIT 0']);
  assert.deepEqual(parseWriteStatement('INSERT INTO shop.t (a, b) VALUES (1, (SELECT y FROM shop.u LIMIT 1)), (2, DEFAULT) ON DUPLICATE KEY UPDATE b = (SELECT 3 FROM shop.v)').mirror,
    ['SELECT (1), ((SELECT y FROM shop.u LIMIT 1)), (2), (NULL) FROM shop.t LIMIT 0', 'SELECT ((SELECT 3 FROM shop.v)) FROM shop.t LIMIT 0']);
  assert.deepEqual(parseWriteStatement('INSERT INTO shop.t SET a = (SELECT 1 FROM shop.u)').mirror, ['SELECT ((SELECT 1 FROM shop.u)) FROM shop.t LIMIT 0']);
});

test('every table with its schema, one table per UPDATE and DELETE', () => {
  refused('UPDATE orders SET a = 1', /with its schema/);
  refused('DELETE FROM orders WHERE id = 1', /with its schema/);
  refused('INSERT INTO t VALUES (1)', /with its schema/);
  refused('UPDATE shop.a, shop.b SET a.x = b.x', /one table per UPDATE/);
  refused('UPDATE shop.a JOIN shop.b ON a.id = b.id SET a.x = 1', /one table per UPDATE/);
  refused('DELETE shop.a FROM shop.a JOIN shop.b', /one table/);
  refused('DELETE FROM shop.a USING shop.a JOIN shop.b', /no USING/);
  refused('UPDATE shop.t SET a = 1 LIMIT 5 OFFSET 2', /LIMIT n/);
});

test('evasion: files, waits, locks, system schemas, several statements and comments', () => {
  refused('UPDATE shop.t SET a = 1; DROP TABLE shop.t', /One statement/);
  refused('UPDATE shop.t SET a = SLEEP(5)', /"SLEEP" is not allowed/);
  refused('UPDATE shop.t SET a = `sleep`(5)', /"SLEEP" is not allowed/);
  refused('UPDATE shop.t SET a = LOAD_FILE("/etc/passwd")', /LOAD_FILE/);
  refused('INSERT INTO shop.t SELECT * FROM shop.u INTO OUTFILE "/tmp/x"', /OUTFILE/);
  refused('UPDATE shop.t SET a = 1 WHERE id > 1.0LOCK IN SHARE MODE', /"LOCK"/);
  refused('UPDATE mysql.user SET authentication_string = ""', /schema mysql/);
  refused('INSERT INTO shop.t SELECT * FROM performance_schema.threads', /performance_schema/);
  refused('UPDATE /*!50000 shop.t */ SET a = 1', /Block comments/);
  refused('DELETE FROM shop.t WHERE id = 1 RETURNING *', /RETURNING/);
  refused('GRANT ALL ON *.* TO x', /"GRANT"/);
  refused('', /required/);
});

test('maintenance and server settings (#541): one table, a short list of settings, within a range', () => {
  const analyze = parseWriteStatement('ANALYZE TABLE `shop`.`orders`;');
  assert.deepEqual([analyze.kind, analyze.ddl, analyze.table], ['ddl', 'analyze table', { schema: 'shop', name: 'orders' }]);
  assert.equal(parseWriteStatement('OPTIMIZE TABLE shop.orders').ddl, 'optimize table');
  for (const sql of ['ANALYZE TABLE shop.a, shop.b', 'ANALYZE LOCAL TABLE shop.a', 'OPTIMIZE TABLE orders', 'ANALYZE TABLE mysql.user', 'ANALYZE TABLE shop.a UPDATE HISTOGRAM ON x', 'ANALYZE UPDATE shop.a SET x = 1']) refused(sql, /./);
  const setting = parseWriteStatement(' set persist Max_Connections = 300 ');
  assert.deepEqual([setting.kind, setting.ddl, setting.setting], ['ddl', 'set persist', { variable: 'max_connections', value: '300' }]);
  assert.equal(parseWriteStatement('SET PERSIST long_query_time = 0.5').setting.value, '0.5');
  for (const sql of ['SET GLOBAL max_connections = 300', 'SET max_connections = 300', 'SET PERSIST_ONLY max_connections = 300', 'SET PERSIST max_connections = 1', 'SET PERSIST max_connections = 300, slow_query_log = OFF',
    'SET PERSIST general_log = ON', "SET PERSIST slow_query_log_file = '/tmp/x'", 'SET PERSIST sync_binlog = 0', 'SET PERSIST innodb_flush_log_at_trx_commit = 0', 'SET PERSIST max_connections = (SELECT 300)', 'SET PERSIST max_connections = 1e5', 'SET PASSWORD = 1']) refused(sql, /./);
  assert.equal(parseWriteStatement('SET PERSIST sync_binlog = 0', { generated: true }).setting.value, '0', 'an undo puts back what was there');
});

test('LOCK is an option of online DDL and nothing else', () => {
  assert.equal(parseWriteStatement('CREATE INDEX i ON shop.t (a) ALGORITHM=INPLACE LOCK=NONE').ddl, 'create index');
  assert.equal(parseWriteStatement('ALTER TABLE shop.t DROP INDEX i, ALGORITHM=INPLACE, LOCK NONE').ddl, 'alter table');
  refused('INSERT INTO shop.t SELECT a FROM shop.u LOCK IN SHARE MODE', /"LOCK"/);
  refused('UPDATE shop.t SET a = 1 WHERE LOCK = NONE', /"LOCK"/);
  refused('LOCK TABLES shop.t WRITE', /"LOCK"/);
});
