'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseWriteStatement, writeKind } = require('./sqlWrites');

const parsed = (engine, sql) => {
  const { tokens, valuesAt, ...rest } = parseWriteStatement(engine, sql);
  return rest;
};

test('writeKind tells a write from a read by its first word', () => {
  assert.equal(writeKind('  -- fix\n update t set a = 1'), 'update');
  assert.equal(writeKind('DELETE FROM t'), 'delete');
  assert.equal(writeKind('select 1'), null);
  assert.equal(writeKind('WITH x AS (SELECT 1) UPDATE t SET a = 1'), null);
});

test('one UPDATE or DELETE on one table: its table, alias, WHERE and the columns it sets', () => {
  assert.deepEqual(parsed('mysql', "UPDATE customers SET city = REPLACE(city, 'a', 'b'), notes = NULL WHERE id IN (SELECT customer_id FROM orders WHERE total > 5);"), {
    op: 'update', schema: null, table: 'customers', alias: null, where: 'id IN (SELECT customer_id FROM orders WHERE total > 5)', columns: ['city', 'notes'],
    sql: "UPDATE customers SET city = REPLACE(city, 'a', 'b'), notes = NULL WHERE id IN (SELECT customer_id FROM orders WHERE total > 5)",
  });
  assert.deepEqual(parsed('mysql', 'UPDATE `shop`.`customers` c SET c.city = 1 WHERE c.id = 3'), { op: 'update', schema: 'shop', table: 'customers', alias: 'c', where: 'c.id = 3', columns: ['city'], sql: 'UPDATE `shop`.`customers` c SET c.city = 1 WHERE c.id = 3' });
  assert.deepEqual(parsed('postgres', 'update Public.Orders as O set total = total * 1.1 where o.id = 5'), { op: 'update', schema: 'public', table: 'orders', alias: 'o', where: 'o.id = 5', columns: ['total'], sql: 'update Public.Orders as O set total = total * 1.1 where o.id = 5' });
  assert.deepEqual(parsed('postgres', 'DELETE FROM "Orders"'), { op: 'delete', schema: null, table: 'Orders', alias: null, where: '', columns: [], sql: 'DELETE FROM "Orders"' });
  assert.equal(parsed('mysql', "INSERT INTO customers (id, email) VALUES (10, 'x'), (11, 'y')").op, 'insert');
  assert.equal(parsed('postgres', 'INSERT INTO orders DEFAULT VALUES').op, 'insert');
});

test('what KUA could not review or undo exactly is refused, with a reason', () => {
  const refused = [
    ['mysql', 'DELETE FROM customers WHERE id = 4 LIMIT 1', /LIMIT is not accepted/],
    ['mysql', 'UPDATE a JOIN b ON a.x = b.x SET a.y = 1', /no joins/],
    ['mysql', 'UPDATE a, b SET a.y = 1', /One table per write/],
    ['mysql', 'DELETE a FROM a JOIN b ON a.x = b.x', /DELETE FROM table/],
    ['mysql', 'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a = 2', /Upserts/],
    ['mysql', 'REPLACE INTO t VALUES (1)', /INSERT, UPDATE or DELETE/],
    ['mysql', 'INSERT IGNORE INTO t VALUES (1)', /IGNORE/],
    ['mysql', 'INSERT INTO t SET a = 1', /SET form/],
    ['mysql', 'UPDATE t SET a = SLEEP(5)', /SLEEP/],
    ['mysql', 'UPDATE t SET a = 1 WHERE id = 1; DELETE FROM t', /One statement at a time/],
    ['mysql', 'UPDATE t SET a = 1 WHERE id IN (SELECT id FROM t FOR UPDATE)', /Row locks/],
    ['postgres', 'UPDATE orders SET total = 1 FROM customers WHERE true', /UPDATE … FROM/],
    ['postgres', 'DELETE FROM orders USING customers WHERE true', /no joins or USING/],
    ['postgres', 'INSERT INTO orders (a) SELECT 1 ON CONFLICT DO NOTHING', /ON CONFLICT/],
    ['postgres', 'DELETE FROM orders RETURNING *', /RETURNING/],
    ['postgres', 'UPDATE orders SET (a, b) = (1, 2)', /one column per assignment/],
    ['postgres', 'DELETE FROM orders WHERE pg_sleep(1) IS NULL', /pg_sleep/],
    ['postgres', 'WITH x AS (SELECT 1) UPDATE orders SET a = 1', /INSERT, UPDATE or DELETE/],
    ['postgres', 'DELETE FROM ONLY orders', /ONLY/],
  ];
  for (const [engine, sql, message] of refused) {
    assert.throws(() => parseWriteStatement(engine, sql), error => error.kind === 'invalid_query' && message.test(error.message), sql);
  }
});
