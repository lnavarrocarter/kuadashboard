'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ddlImpact } = require('./ddlImpact');

const MYSQL = { engine: 'mysql', version: '8.4.3' };
const COLUMNS = [
  { name: 'note', type: 'varchar(50)', nullable: 1, octets: 200 },
  { name: 'status', type: "enum('open','paid')", nullable: 0, octets: 16 },
  { name: 'total', type: 'decimal(10,2)', nullable: 1, octets: null },
];
const impact = (sql, server = MYSQL) => ddlImpact(sql, { server, columns: COLUMNS });
const short = result => [result.algorithm, result.rebuild, result.lock];

test('metadata-only changes are INSTANT on current servers', () => {
  assert.deepEqual(short(impact('ALTER TABLE shop.orders ADD COLUMN memo VARCHAR(20)')), ['instant', false, 'none']);
  assert.deepEqual(short(impact('ALTER TABLE shop.orders ADD COLUMN memo VARCHAR(20) AFTER id')), ['instant', false, 'none']);
  assert.deepEqual(short(impact('ALTER TABLE shop.orders DROP COLUMN note')), ['instant', false, 'none']);
  assert.deepEqual(short(impact("ALTER TABLE shop.orders ALTER COLUMN note SET DEFAULT 'x'")), ['instant', false, 'none']);
  assert.deepEqual(short(impact("ALTER TABLE shop.orders MODIFY status ENUM('open','paid','void') NOT NULL")), ['instant', false, 'none']);
  assert.equal(impact('CREATE TABLE shop.t (id INT PRIMARY KEY)').algorithm, 'instant');
});

test('older servers and positions rebuild in place', () => {
  assert.deepEqual(short(impact('ALTER TABLE shop.orders ADD COLUMN memo INT AFTER id', { engine: 'mysql', version: '8.0.20' })), ['inplace', true, 'none']);
  assert.deepEqual(short(impact('ALTER TABLE shop.orders DROP COLUMN note', { engine: 'mysql', version: '8.0.28' })), ['inplace', true, 'none']);
  assert.equal(impact('ALTER TABLE shop.orders ADD COLUMN memo INT FIRST', { engine: 'mariadb', version: '10.3.39-MariaDB' }).algorithm, 'inplace');
  assert.equal(impact('ALTER TABLE shop.orders ADD COLUMN memo INT FIRST', { engine: 'mariadb', version: '11.4.2-MariaDB' }).algorithm, 'instant');
});

test('indexes are built in place; a longer VARCHAR keeps its length byte or not', () => {
  assert.deepEqual(short(impact('CREATE INDEX by_total ON shop.orders (total)')), ['inplace', false, 'none']);
  assert.deepEqual(short(impact('CREATE FULLTEXT INDEX ft ON shop.orders (note)')), ['inplace', false, 'shared']);
  assert.deepEqual(short(impact('DROP INDEX by_total ON shop.orders')), ['inplace', false, 'none']);
  assert.deepEqual(short(impact('ALTER TABLE shop.orders ADD INDEX by_note (note), DROP INDEX old')), ['inplace', false, 'none']);
  assert.deepEqual(short(impact('ALTER TABLE shop.orders MODIFY note VARCHAR(60)')), ['inplace', false, 'none'], '60 × 4 bytes still fits one length byte');
  assert.deepEqual(short(impact('ALTER TABLE shop.orders MODIFY note VARCHAR(100)')), ['copy', false, 'shared'], '100 × 4 bytes needs two');
});

test('type changes, foreign keys and charset conversions copy the table', () => {
  assert.deepEqual(short(impact('ALTER TABLE shop.orders MODIFY total DECIMAL(12,2)')), ['copy', false, 'shared']);
  assert.equal(impact('ALTER TABLE shop.orders ADD CONSTRAINT fk FOREIGN KEY (customer_id) REFERENCES shop.customers (id)').algorithm, 'copy');
  assert.equal(impact('ALTER TABLE shop.orders CONVERT TO CHARACTER SET utf8mb4').algorithm, 'copy');
  assert.equal(impact('ALTER TABLE shop.orders DROP PRIMARY KEY').algorithm, 'copy');
  assert.equal(impact('ALTER TABLE shop.orders DROP PRIMARY KEY, ADD PRIMARY KEY (id, created)').algorithm, 'inplace');
  assert.equal(impact('ALTER TABLE shop.orders ADD COLUMN memo INT, MODIFY total DECIMAL(12,2)').algorithm, 'copy', 'the slowest operation wins');
  assert.equal(impact('ALTER TABLE shop.orders MODIFY missing INT').algorithm, 'unknown');
});

test('ALGORITHM and LOCK in the statement are enforced by the server', () => {
  const result = impact('ALTER TABLE shop.orders ADD COLUMN memo INT, ALGORITHM=INSTANT, LOCK = NONE');
  assert.deepEqual(result.enforced, { algorithm: 'instant', lock: 'none' });
  assert.equal(result.operations.length, 1);
  assert.deepEqual(impact('CREATE INDEX i ON shop.orders (total) ALGORITHM=INPLACE LOCK=NONE').enforced, { algorithm: 'inplace', lock: 'none' });
  assert.equal(impact('ALTER TABLE shop.orders ADD COLUMN memo INT').enforced, null);
  // What the statement names wins over the estimate, also when it is worse.
  assert.deepEqual(short(impact('ALTER TABLE shop.orders ADD COLUMN x INT, ALGORITHM=COPY')), ['copy', true, 'shared']);
  assert.deepEqual(short(impact('ALTER TABLE shop.orders ADD COLUMN x INT, LOCK=EXCLUSIVE')), ['instant', false, 'exclusive']);
});

test('column options that copy, rebuild or index are never INSTANT', () => {
  const cases = {
    'ALTER TABLE shop.orders MODIFY note VARCHAR(50) CHARACTER SET latin1': 'copy',
    'ALTER TABLE shop.orders MODIFY note VARCHAR(50) COLLATE utf8mb4_bin': 'copy',
    'ALTER TABLE shop.orders MODIFY note VARCHAR(50) AFTER id': 'inplace',
    'ALTER TABLE shop.orders MODIFY total DECIMAL(10,2) AUTO_INCREMENT': 'copy',
    'ALTER TABLE shop.orders MODIFY note VARCHAR(50) UNIQUE': 'inplace',
    'ALTER TABLE shop.orders ADD COLUMN code INT UNIQUE': 'inplace',
    'ALTER TABLE shop.orders ADD COLUMN twice INT AS (id * 2) PERSISTENT': 'copy',
    "ALTER TABLE shop.orders MODIFY status ENUM('OPEN','paid') NOT NULL": 'copy',
  };
  for (const [sql, algorithm] of Object.entries(cases)) assert.equal(impact(sql).algorithm, algorithm, sql);
});

test('ANALYZE leaves an InnoDB table free; OPTIMIZE rebuilds it, and locks other engines (#541)', () => {
  const of = (sql, tableEngine) => { const result = ddlImpact(sql, { server: { engine: 'mysql', version: '8.4.3' }, tableEngine }); return [result.algorithm, result.rebuild, result.lock]; };
  assert.deepEqual(of('ANALYZE TABLE shop.t', 'InnoDB'), ['inplace', false, 'none']);
  assert.deepEqual(of('OPTIMIZE TABLE shop.t', 'InnoDB'), ['inplace', true, 'none']);
  assert.deepEqual(of('OPTIMIZE TABLE shop.t', 'MyISAM'), ['copy', true, 'exclusive']);
});
