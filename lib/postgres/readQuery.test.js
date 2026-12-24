'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parsePostgresRead } = require('./readQuery');

test('the SQL editor reads SELECT, WITH, TABLE, VALUES, SHOW and EXPLAIN of a read (#560)', () => {
  for (const sql of [
    'SELECT * FROM customers',
    'select id, case when total > 10 then 1 else 0 end as big from orders',
    'WITH recent AS (SELECT * FROM orders WHERE created_at > now() - interval \'1 day\') SELECT count(*) FROM recent',
    'TABLE customers',
    'VALUES (1, \'a\'), (2, \'b\');',
    '(SELECT 1) UNION (SELECT 2)',
    'SELECT start, "end", "update" FROM events',
    'SHOW search_path',
    'EXPLAIN SELECT * FROM orders',
    'EXPLAIN (ANALYZE, BUFFERS) SELECT * FROM orders',
    'EXPLAIN ANALYZE VERBOSE WITH x AS (SELECT 1) SELECT * FROM x',
    "SELECT 'pg_sleep(10); DELETE FROM t' AS text, $$ DROP TABLE x $$ AS quoted, $q$ ; $q$",
    "SELECT E'it\\'s; INSERT' -- DELETE FROM t\nFROM t /* UPDATE /* nested */ ; */",
  ]) assert.doesNotThrow(() => parsePostgresRead(sql), sql);
  assert.deepEqual(parsePostgresRead('SELECT 1;  ').sql, 'SELECT 1');
  assert.equal(parsePostgresRead('SHOW work_mem').cursor, false);
  assert.equal(parsePostgresRead('WITH a AS (SELECT 1) SELECT * FROM a').statement, 'select');
});

test('writes, other statements and functions READ ONLY does not stop are refused', () => {
  const refused = [
    ['DELETE FROM orders', /only reads|SQL editor reads/],
    ['UPDATE orders SET total = 0', /SQL editor reads/],
    ['COMMIT', /SQL editor reads/],
    ['SET transaction_read_only = off', /SQL editor reads/],
    ['COPY orders TO \'/tmp/x\'', /SQL editor reads/],
    ['DO $$ BEGIN PERFORM 1; END $$', /SQL editor reads/],
    ['SELECT 1; DELETE FROM orders', /One statement/],
    ['WITH gone AS (DELETE FROM orders RETURNING *) SELECT * FROM gone', /"DELETE" is not allowed/],
    ['SELECT * INTO copy FROM orders', /"INTO" is not allowed/],
    ['SELECT * FROM orders FOR UPDATE', /"UPDATE" is not allowed/],
    ['SELECT * FROM orders FOR SHARE', /Row locks/],
    ['SELECT pg_terminate_backend(123)', /acts on the server/],
    ['SELECT pg_catalog.pg_sleep(30)', /pg_sleep/],
    ['SELECT "pg_sleep"(30)', /pg_sleep/],
    ['SELECT pg_advisory_lock(1)', /pg_advisory_lock/],
    ['SELECT pg_read_file(\'/etc/passwd\')', /pg_read_file/],
    ['SELECT * FROM dblink(\'host=x\', \'DELETE FROM t\') AS t(x int)', /dblink/],
    ['SELECT set_config(\'transaction_read_only\', \'off\', true)', /set_config/],
    ['SELECT nextval(\'orders_id_seq\')', /nextval/],
    ['SELECT U&"pg_sl\\0065ep"(1)', /Unicode-escaped/],
    ['SELECT $1', /Parameters/],
    ['EXPLAIN ANALYZE DELETE FROM orders', /"DELETE" is not allowed|EXPLAIN takes/],
    ["SELECT 'unclosed", /not closed/],
    ['SELECT 1 /* open', /not closed/],
    ['SELECT $a$ open', /not closed/],
    ['', /required/],
  ];
  for (const [sql, message] of refused) assert.throws(() => parsePostgresRead(sql), error => error.kind === 'invalid_query' && message.test(error.message), sql);
});
