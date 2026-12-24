'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runConsoleQuery } = require('./console');

function fake(answer) {
  const log = [];
  const session = fn => fn(async (sql, params = [], options = {}) => {
    log.push({ sql, params, options });
    if (sql.startsWith('FETCH') || !/^(SELECT set_config|DECLARE|USE)/.test(sql)) return answer;
    return [];
  });
  return { session, log };
}

test('PostgreSQL: a SELECT is read through a cursor in the chosen schema, up to limit + 1 rows (#560)', async () => {
  const rows = Array.from({ length: 4 }, (_, index) => [String(index), 'x']);
  const { session, log } = fake({ rows, fields: [{ name: 'id' }, { name: 'email' }] });
  let clock = 1000;
  const answer = await runConsoleQuery(session, 'postgres', { sql: 'SELECT id, email FROM customers;', schema: 'sh"op', limit: 3 }, { now: () => (clock += 5) });
  assert.deepEqual(log.map(entry => entry.sql), [
    'SELECT set_config($1, $2, true)',
    'DECLARE kua_console NO SCROLL CURSOR FOR SELECT id, email FROM customers',
    'FETCH FORWARD 4 FROM kua_console',
  ]);
  assert.deepEqual(log[0].params, ['search_path', '"sh""op", public']);
  assert.equal(answer.rowCount, 3);
  assert.equal(answer.truncated, 'rows');
  assert.equal(answer.elapsedMs, 5);
  // The person sees every column: nothing is masked here.
  assert.deepEqual(answer.masked, []);
  assert.deepEqual(answer.rows[0], ['0', 'x']);
});

test('PostgreSQL SHOW runs as is; a refused statement never reaches the server', async () => {
  const { session, log } = fake({ rows: [['16MB']], fields: [{ name: 'work_mem' }] });
  const answer = await runConsoleQuery(session, 'postgres', { sql: 'SHOW work_mem' });
  assert.equal(answer.statement, 'show');
  assert.deepEqual(log.map(entry => entry.sql), ['SHOW work_mem']);
  await assert.rejects(runConsoleQuery(session, 'postgres', { sql: 'SELECT pg_sleep(5)' }), { kind: 'invalid_query' });
  assert.equal(log.length, 1);
});

test('MySQL: USE the schema, a LIMIT the server applies, and the person may read system schemas', async () => {
  const { session, log } = fake({ rows: [[1, 'SELECT 1']], fields: [{ name: 'ID', db: 'information_schema' }, { name: 'INFO' }] });
  const answer = await runConsoleQuery(session, 'mysql', { sql: 'SELECT ID, INFO FROM information_schema.PROCESSLIST', schema: 'ti`enda', limit: 50 });
  assert.equal(log[0].sql, 'USE `ti``enda`');
  assert.equal(log[1].sql, 'SELECT ID, INFO FROM information_schema.PROCESSLIST\nLIMIT 51');
  assert.equal(answer.rowCount, 1);
  await assert.rejects(runConsoleQuery(session, 'mysql', { sql: 'DELETE FROM orders' }), { kind: 'invalid_query', message: /SQL editor reads/ });
  await assert.rejects(runConsoleQuery(session, 'mysql', { sql: 'SELECT SLEEP(5)' }), { kind: 'invalid_query', message: /SQL editor only reads/ });
});
