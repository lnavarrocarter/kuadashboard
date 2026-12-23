'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMysqlClient } = require('./client');
const { readHealth, readOverview, readSchema } = require('./structure');

/** A session over a fake mysql2 connection: `routes` maps a SQL fragment to its rows or an error. */
function sessionOf({ version = '8.4.3', routes = {} } = {}) {
  const statements = [];
  const connection = {
    async query(input, params = []) {
      const sql = (typeof input === 'string' ? input : input.sql).replace(/\s+/g, ' ').trim();
      statements.push({ sql, params });
      if (sql.startsWith('SELECT VERSION()')) return [[{ version }]];
      const match = Object.entries(routes).find(([fragment]) => sql.includes(fragment));
      if (!match) return [[]];
      const answer = typeof match[1] === 'function' ? match[1](sql, params) : match[1];
      if (answer instanceof Error) throw answer;
      return [answer];
    },
    async end() {},
  };
  const client = createMysqlClient({ host: 'db', user: 'kua_ro' }, { connect: async () => connection });
  return { session: client.session, statements };
}

const userReads = statements => statements
  .map(({ sql }) => sql)
  .filter(sql => !/^(SELECT VERSION|SET SESSION|START TRANSACTION|ROLLBACK)/.test(sql));

// Every level 1 read goes to the server's own catalogs or SHOW, never to a table of the user.
function assertOnlyCatalogs(statements) {
  for (const sql of userReads(statements)) {
    assert.ok(/^SHOW GLOBAL (STATUS|VARIABLES)/.test(sql) || !/\bFROM (?!information_schema\.|performance_schema\.)/i.test(sql.replace(/JOIN (information_schema|performance_schema)\./g, '')), `reads outside the catalogs: ${sql}`);
    assert.ok(!/\bINFO\b|trx_query|SQL_TEXT/i.test(sql), `reads statement text: ${sql}`);
  }
}

test('the overview lists schemas and tables without system schemas, with sizes per schema', async () => {
  const { session, statements } = sessionOf({
    routes: {
      'information_schema.SCHEMATA': [{ name: 'shop', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci' }, { name: 'empty', charset: 'utf8mb4', collation: 'utf8mb4_bin' }],
      'information_schema.TABLES': [
        { schemaName: 'shop', name: 'orders', type: 'BASE TABLE', engine: 'InnoDB', estimatedRows: '1200', dataBytes: '163840', indexBytes: '32768', freeBytes: '0', collation: 'utf8mb4_0900_ai_ci', createdAt: '2026-01-02 03:04:05', updatedAt: null },
        { schemaName: 'shop', name: 'order_totals', type: 'VIEW', engine: null, estimatedRows: null, dataBytes: null, indexBytes: null, freeBytes: null, collation: null, createdAt: null, updatedAt: null },
      ],
    },
  });
  const overview = await readOverview(session);
  assert.deepEqual(overview.server, { version: '8.4.3', engine: 'mysql' });
  assert.equal(overview.tables.items[0].estimatedRows, 1200);
  assert.equal(overview.tables.items[1].type, 'view');
  assert.deepEqual(overview.schemas.items.map(schema => [schema.name, schema.tables, schema.dataBytes, schema.indexBytes]), [['shop', 2, 163840, 32768], ['empty', 0, 0, 0]]);
  const schemata = statements.find(({ sql }) => sql.includes('SCHEMATA'));
  assert.deepEqual(schemata.params, ['information_schema', 'mysql', 'performance_schema', 'sys']);
  assertOnlyCatalogs(statements);
});

test('a schema has its columns, its indexes grouped by name and its foreign keys', async () => {
  const { session, statements } = sessionOf({
    routes: {
      'information_schema.COLUMNS': [
        { tableName: 'orders', name: 'id', position: 1, type: 'bigint unsigned', nullable: 'NO', columnKey: 'PRI', extra: 'auto_increment', defaultValue: null, comment: '' },
        { tableName: 'orders', name: 'customer_id', position: 2, type: 'bigint unsigned', nullable: 'YES', columnKey: 'MUL', extra: '', defaultValue: null, comment: '' },
      ],
      'information_schema.STATISTICS': [
        { tableName: 'orders', name: 'PRIMARY', nonUnique: 0, seq: 1, columnName: 'id', indexType: 'BTREE', cardinality: '1200' },
        { tableName: 'orders', name: 'by_customer', nonUnique: 1, seq: 1, columnName: 'customer_id', indexType: 'BTREE', cardinality: '300' },
        { tableName: 'orders', name: 'by_customer', nonUnique: 1, seq: 2, columnName: 'created_at', indexType: 'BTREE', cardinality: '1100' },
      ],
      'information_schema.KEY_COLUMN_USAGE': [
        { name: 'fk_customer', tableName: 'orders', columnName: 'customer_id', refSchema: 'shop', refTable: 'customers', refColumn: 'id', onUpdate: 'CASCADE', onDelete: 'RESTRICT' },
      ],
    },
  });
  const schema = await readSchema(session, 'shop');
  assert.equal(schema.columns.items[0].nullable, false);
  assert.equal(schema.columns.items[1].key, 'MUL');
  assert.deepEqual(schema.indexes.items.map(index => [index.name, index.primary, index.unique, index.columns, index.cardinality]), [
    ['PRIMARY', true, true, ['id'], 1200],
    ['by_customer', false, false, ['customer_id', 'created_at'], 1100],
  ]);
  assert.deepEqual(schema.foreignKeys.items, [{ name: 'fk_customer', table: 'orders', columns: ['customer_id'], references: { schema: 'shop', table: 'customers', columns: ['id'] }, onUpdate: 'CASCADE', onDelete: 'RESTRICT' }]);
  // The schema name travels as a parameter, never inside the SQL.
  assert.ok(userReads(statements).every(sql => !sql.includes('shop')));
  assertOnlyCatalogs(statements);
});

test('system schemas and odd names are refused before connecting', async () => {
  let connected = false;
  const session = async () => { connected = true; };
  for (const name of ['mysql', 'Performance_Schema', 'a/b', 'x.y', '', 'a'.repeat(65)]) {
    await assert.rejects(readSchema(session, name), { kind: 'invalid_schema' });
  }
  assert.equal(connected, false);
});

test('health reads status, processes without their statement, lock waits and digests', async () => {
  const { session, statements } = sessionOf({
    routes: {
      'SHOW GLOBAL STATUS': [{ Variable_name: 'Uptime', Value: '3600' }, { Variable_name: 'Threads_connected', Value: '12' }, { Variable_name: 'Slow_queries', Value: '4' }],
      'SHOW GLOBAL VARIABLES': [{ Variable_name: 'max_connections', Value: '151' }, { Variable_name: 'read_only', Value: 'OFF' }, { Variable_name: 'performance_schema', Value: 'ON' }],
      'information_schema.PROCESSLIST': [{ id: 7, user: 'app', host: '10.0.0.9:51234', db: 'shop', command: 'Query', seconds: 42, state: 'Sending data' }],
      'performance_schema.data_lock_waits': [{ waitingId: 7, blockingId: 9, waitSeconds: 5, schemaName: 'shop', tableName: 'orders', lockMode: 'X' }],
      'events_statements_summary_by_digest': [{ schemaName: 'shop', digest: 'abc', text: 'SELECT * FROM `orders` WHERE `customer_id` = ?', calls: '50', totalWait: '2500000000000', avgWait: '50000000000', maxWait: '900000000000', rowsExamined: '60000', rowsSent: '50', noIndexUsed: '50', lastSeen: '2026-12-23 10:00:00' }],
    },
  });
  const health = await readHealth(session);
  assert.equal(health.status.uptimeSeconds, 3600);
  assert.equal(health.status.maxConnections, 151);
  assert.equal(health.status.readOnly, false);
  assert.deepEqual(Object.keys(health.processes.items[0]).sort(), ['command', 'db', 'host', 'id', 'seconds', 'state', 'user']);
  assert.equal(health.lockWaits.items[0].blockingId, 9);
  assert.deepEqual([health.slowQueries.items[0].totalMs, health.slowQueries.items[0].avgMs, health.slowQueries.items[0].maxMs], [2500, 50, 900]);
  assertOnlyCatalogs(statements);
});

test('on MariaDB the locks come from information_schema, and a disabled performance_schema is said', async () => {
  const { session, statements } = sessionOf({
    version: '11.4.2-MariaDB',
    routes: {
      'SHOW GLOBAL VARIABLES': [{ Variable_name: 'performance_schema', Value: 'OFF' }],
      'information_schema.INNODB_LOCK_WAITS': [{ waitingId: 14, blockingId: 13, waitSeconds: 2, schemaName: null, tableName: '`shop`.`odd``name`', lockMode: 'X' }],
    },
  });
  const health = await readHealth(session);
  assert.equal(health.server.engine, 'mariadb');
  assert.deepEqual([health.lockWaits.items[0].schema, health.lockWaits.items[0].table], ['shop', 'odd`name']);
  assert.ok(statements.some(({ sql }) => sql.includes('INNODB_LOCK_WAITS')));
  assert.deepEqual([health.slowQueries.available, health.slowQueries.reason], [false, 'performance_schema_off']);
  assert.ok(!statements.some(({ sql }) => sql.includes('events_statements_summary_by_digest')));
});

test('a section the user may not read is unavailable without hiding the rest', async () => {
  const denied = Object.assign(new Error("SELECT command denied to user 'kua_ro'@'%' for table 'data_lock_waits'"), { code: 'ER_TABLEACCESS_DENIED_ERROR' });
  const { session } = sessionOf({ routes: { 'performance_schema.data_lock_waits': denied, 'information_schema.PROCESSLIST': [] } });
  const health = await readHealth(session);
  assert.deepEqual([health.lockWaits.available, health.lockWaits.reason], [false, 'forbidden']);
  assert.match(health.lockWaits.error, /denied/);
  assert.equal(health.processes.available, true);
  assert.equal(health.status.available, true);
});
