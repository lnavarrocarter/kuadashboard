'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { parseAgentRead, qualifiersOf, runAgentRead } = require('./agentRead');

test('qualifiers: names before a dot, folded as PostgreSQL folds them, never inside strings or comments', () => {
  assert.deepEqual(qualifiersOf(`SELECT c.email, 'secret.t' FROM Shop.customers c JOIN "Other".t ON true -- hidden.x\n`).sort(), ['Other', 'c', 'shop']);
  assert.deepEqual(qualifiersOf('SELECT 1 FROM db.private.t'), ['db', 'private']);
});

test('agent reads use the editor guard, worded for an agent; explain takes only a select', () => {
  assert.throws(() => parseAgentRead('DELETE FROM t'), /preview_database_change/);
  assert.throws(() => parseAgentRead('SELECT pg_terminate_backend(42)'), /pg_terminate_backend.*agent read/);
  assert.throws(() => parseAgentRead('WITH gone AS (DELETE FROM t RETURNING *) SELECT * FROM gone'), /DELETE/);
  assert.throws(() => parseAgentRead('SHOW work_mem', { mode: 'explain' }), /explain_query takes a SELECT/);
  assert.equal(parseAgentRead('SELECT 1; ').statement, 'select');
});

function fakeSession(handler) {
  const log = [];
  const session = async fn => fn(async (sql, params = [], options = {}) => { log.push([sql, params, options]); return handler(sql, params, options); }, { version: '17.2', engine: 'postgres' });
  return { session, log };
}

test('schemas: outside the list or system ones are refused before anything runs; the search_path keeps only the list', async () => {
  const namespaces = [{ name: 'shop' }, { name: 'private' }, { name: 'pg_catalog' }, { name: 'information_schema' }];
  const { session, log } = fakeSession(sql => {
    if (sql.includes('pg_namespace') && !sql.includes('pg_class')) return namespaces;
    if (sql.startsWith('FETCH')) return { rows: [['1', 'a@b.cl']], fields: [{ name: 'id', tableID: 10, columnID: 1 }, { name: 'e', tableID: 10, columnID: 2 }] };
    if (sql.includes('pg_class')) return [{ oid: '10', schema: 'shop', table: 'customers', position: 1, name: 'id' }, { oid: '10', schema: 'shop', table: 'customers', position: 2, name: 'email' }];
    return [];
  });
  const profile = { agentSchemas: ['shop'], maskColumns: [] };
  await assert.rejects(runAgentRead(session, profile, { sql: 'SELECT * FROM private.t' }), { kind: 'schema_not_allowed' });
  await assert.rejects(runAgentRead(session, profile, { sql: 'SELECT * FROM pg_catalog.pg_authid' }), /pg_catalog is not read by agents/);
  assert.equal(log.filter(([sql]) => sql.startsWith('DECLARE')).length, 0, 'nothing ran');

  const { answer } = await runAgentRead(session, profile, { sql: 'SELECT id, email AS e FROM customers', limit: 5 });
  assert.deepEqual(answer.rows, [['1', '[masked]']], 'masked by the column it comes from, whatever its alias');
  assert.deepEqual(answer.columns.map(column => [column.name, column.schema, column.table]), [['id', 'shop', 'customers'], ['e', 'shop', 'customers']]);
  const path = log.find(([sql]) => sql.includes('set_config'));
  assert.deepEqual(path[1], ['search_path', '"shop"']);
  assert.match(log.find(([sql]) => sql.startsWith('FETCH'))[0], /FETCH FORWARD 6 /);
});

test('a column whose origin is a system schema is refused, even unqualified', async () => {
  const { session } = fakeSession(sql => {
    if (sql.includes('pg_namespace') && !sql.includes('pg_class')) return [{ name: 'pg_catalog' }, { name: 'public' }];
    if (sql.startsWith('FETCH')) return { rows: [['x']], fields: [{ name: 'query', tableID: 99, columnID: 5 }] };
    if (sql.includes('pg_class')) return [{ oid: '99', schema: 'pg_catalog', table: 'pg_stat_activity', position: 5, name: 'query' }];
    return [];
  });
  await assert.rejects(runAgentRead(session, { agentSchemas: null }, { sql: 'SELECT query FROM pg_stat_activity' }), /pg_catalog is not read by agents/);
});
