'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { firstTable, readConditions, suggestIndexes } = require('./indexCandidates');
const { parseWriteStatement } = require('./writeStatement');

const columns = [['id', 'int'], ['status', 'varchar'], ['customer_id', 'int'], ['created', 'datetime'], ['note', 'text']].map(([columnName, dataType]) => ({ schemaName: 'shop', tableName: 'orders', columnName, dataType }));
const suggest = (text, indexes = []) => suggestIndexes([{ schema: 'shop', text }], { columns, indexes });

test('equality columns first, then one range column, as MySQL and MariaDB normalize the text', () => {
  assert.deepEqual(suggest('SELECT * FROM `orders` WHERE `created` > ? AND `status` = ? ORDER BY `id` LIMIT ?'),
    ['CREATE INDEX `idx_status_created` ON `shop`.`orders` (`status`, `created`) ALGORITHM=INPLACE LOCK=NONE']);
  assert.match(suggest('SELECT COUNT ( * ) FROM `shop` . `orders` `o` WHERE `o` . `customer_id` IN (...) AND `o` . `created` BETWEEN ? AND ?')[0], /\(`customer_id`, `created`\)/);
  assert.match(suggest('UPDATE `orders` SET `note` = ? WHERE `status` = ?')[0], /\(`status`\)/);
  assert.match(suggest('DELETE FROM `orders` WHERE `status` = ?')[0], /\(`status`\)/);
  for (const sql of suggest('SELECT * FROM `orders` WHERE `status` = ?')) assert.equal(parseWriteStatement(sql).ddl, 'create index');
});

test('no guess for joins, OR, functions, subqueries, unknown or TEXT columns, or an index that exists', () => {
  for (const text of [
    'SELECT * FROM `orders` JOIN `lines` ON `a` = `b` WHERE `status` = ?', 'SELECT * FROM `orders` , `lines` WHERE `status` = ?',
    'SELECT * FROM `orders` WHERE `status` = ? OR `customer_id` = ?', 'SELECT * FROM `orders` WHERE LOWER ( `status` ) = ?',
    'SELECT * FROM `orders` WHERE `status` = ( SELECT ? )', 'SELECT * FROM `orders` WHERE `status` = `note`',
    'SELECT * FROM `orders` WHERE `missing` = ?', 'SELECT * FROM `orders` WHERE `note` = ?', 'SELECT * FROM `orders`', '',
  ]) assert.deepEqual(suggest(text), [], text);
  const index = (name, cols) => ({ schema: 'shop', table: 'orders', name, columns: cols });
  assert.deepEqual(suggest('SELECT * FROM `orders` WHERE `status` = ?', [index('by_status', ['status', 'id'])]), []);
  assert.match(suggest('SELECT * FROM `orders` WHERE `status` = ?', [index('idx_status', ['id'])])[0], /`idx_status_2`/);
});

test('names with backquotes stay quoted, and the first table is found', () => {
  assert.deepEqual(readConditions('SELECT * FROM `od``d` WHERE `a``b` = ?', 's'), { schema: 's', table: 'od`d', equality: ['a`b'], range: null });
  assert.deepEqual(firstTable('SELECT `a` FROM `orders` JOIN `x`', 'shop'), { schema: 'shop', table: 'orders' });
  assert.equal(firstTable('SELECT ?', 'shop'), null);
});
