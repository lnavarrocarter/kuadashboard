'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { buildRowsQuery, cell, readRows, tableFromSchema } = require('./rows');

const TABLE = { schema: 'shop', name: 'orders', columns: [{ name: 'id', type: 'bigint' }, { name: 'status', type: 'text' }, { name: 'note', type: 'text' }], primaryKey: ['id'] };

test('the SELECT quotes catalog names per engine and binds every value (#557)', () => {
  const request = { sort: { column: 'status', dir: 'desc' }, filters: [{ column: 'status', op: 'eq', value: 'open' }, { column: 'note', op: 'contains', value: '50%_off' }, { column: 'note', op: 'isNull' }], limit: 50, offset: 100 };
  const mysql = buildRowsQuery('mysql', TABLE, request);
  assert.equal(mysql.sql, 'SELECT `id`, `status`, `note` FROM `shop`.`orders` WHERE `status` = ? AND CAST(`note` AS CHAR) LIKE ? AND `note` IS NULL ORDER BY `status` DESC, `id` ASC LIMIT 51 OFFSET 100');
  assert.deepEqual(mysql.params, ['open', '%50\\%\\_off%']);
  const pg = buildRowsQuery('postgres', TABLE, request);
  assert.equal(pg.sql, 'SELECT "id", "status", "note" FROM "shop"."orders" WHERE "status" = $1 AND "note"::text ILIKE $2 AND "note" IS NULL ORDER BY "status" DESC, "id" ASC LIMIT 51 OFFSET 100');
  // A name with the quote character is still one identifier.
  const odd = buildRowsQuery('postgres', { ...TABLE, name: 'we"ird', columns: [{ name: 'a"b' }], primaryKey: [] });
  assert.equal(odd.sql, 'SELECT "a""b" FROM "shop"."we""ird" LIMIT 101 OFFSET 0');
});

test('names outside the catalog, unknown operators and huge offsets are refused', () => {
  assert.throws(() => buildRowsQuery('mysql', TABLE, { sort: { column: 'id`; DROP TABLE orders; --' } }), { kind: 'invalid_request' });
  assert.throws(() => buildRowsQuery('mysql', TABLE, { filters: [{ column: 'missing', op: 'eq', value: 1 }] }), /Unknown column/);
  assert.throws(() => buildRowsQuery('mysql', TABLE, { filters: [{ column: 'id', op: 'regexp', value: '.' }] }), /Unknown filter/);
  assert.throws(() => buildRowsQuery('mysql', TABLE, { filters: [{ column: 'id', op: 'eq', value: { toString: 'x' } }] }), /needs a value/);
  assert.throws(() => buildRowsQuery('mysql', TABLE, { offset: 2000000 }), /add a filter/);
  assert.equal(buildRowsQuery('mysql', TABLE, { limit: 9999 }).limit, 100);
});

test('cells: binary as short hex, long text cut with its length, dates and big numbers as text', () => {
  assert.deepEqual(cell(Buffer.from('abc')), { value: '0x616263', binary: 3 });
  assert.equal(cell(Buffer.alloc(40)).value.endsWith('…'), true);
  assert.deepEqual(cell('x'.repeat(2500)), { value: 'x'.repeat(2000), length: 2500 });
  assert.deepEqual(cell(10n), { value: '10' });
  assert.deepEqual(cell(new Date('2026-12-24T00:00:00Z')), { value: '2026-12-24T00:00:00.000Z' });
  assert.deepEqual(cell({ tier: 'vip' }), { value: '{"tier":"vip"}' });
});

test('a page reads one extra row to know if there is another, and reports cut cells', async () => {
  let seen;
  const session = fn => fn(async (sql, params, options) => { seen = { sql, params, options }; return { rows: [[1, 'open', 'y'.repeat(2100)], [2, 'paid', null], [3, 'paid', null]] }; });
  const page = await readRows(session, 'mysql', TABLE, { limit: 50 });
  assert.equal(seen.options.rowsAsArray, true);
  assert.equal(page.rows.length, 3);
  assert.equal(page.hasMore, false);
  assert.deepEqual(page.truncatedCells, [[0, 2, 2100]]);
  assert.deepEqual(page.columns[0], { name: 'id', type: 'bigint', primary: true, nullable: true });
});

test('the table comes from the schema reader: primary key, or a unique index without one', () => {
  const described = {
    schema: 'shop',
    columns: { items: [{ table: 'items', name: 'sku', position: 2 }, { table: 'items', name: 'id', position: 1 }, { table: 'other', name: 'x', position: 1 }] },
    indexes: { items: [{ table: 'items', name: 'items_sku', unique: true, primary: false, columns: ['sku'] }] },
  };
  assert.deepEqual(tableFromSchema(described, 'items'), { schema: 'shop', name: 'items', columns: [{ name: 'id', type: undefined }, { name: 'sku', type: undefined }], primaryKey: ['sku'], keyKind: 'unique' });
  assert.throws(() => tableFromSchema(described, 'missing'), { kind: 'not_found' });
});
