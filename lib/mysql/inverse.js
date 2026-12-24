'use strict';
/**
 * lib/mysql/inverse.js
 * The statement that undoes an applied UPDATE or DELETE (#539), from the rows KUA locked and read
 * inside the change's own transaction:
 *   DELETE → INSERT INTO t (columns) VALUES (the rows as they were)
 *   UPDATE → UPDATE t SET c = CASE WHEN (key) = (…) THEN old … ELSE c END … WHERE (key) IN (…),
 *            only for the columns the change touched, found by primary key.
 * Generated columns are left out: MySQL computes them. The result is one statement, so it goes
 * through the same preview, rehearsal and desktop approval as any other change.
 */

const { escape } = require('mysql2');

const MAX_UNDO_ROWS = 1000;
const quoteId = name => `\`${String(name).replace(/`/g, '``')}\``;
const literal = value => (value === null || value === undefined ? 'NULL' : escape(value));
// Text, numbers as text, NULL and binary: what the client gives back (dates and JSON as text).
// Anything else (geometry points, vectors) is refused rather than written back wrong.
const plain = value => value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'bigint' || Buffer.isBuffer(value);
const same = (a, b) => (Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : String(a ?? '\u0000null') === String(b ?? '\u0000null'));

/**
 * @param kind        'update' | 'delete'
 * @param table       { schema, name }
 * @param columns     [{ name, generated }] in table order
 * @param primaryKey  [column names]
 * @param before      rows (arrays, in `columns` order) before the change
 * @param after       for an UPDATE, the same rows after it, found by primary key
 * @returns { sql, rows } or { unavailable: reason }
 */
function buildInverse({ kind, table, columns, primaryKey = [], before, after = null }) {
  if (!before.length) return { unavailable: 'no_rows' };
  if (before.length > MAX_UNDO_ROWS) return { unavailable: 'too_many_rows' };
  if ([...before, ...(after || [])].some(row => !row.every(plain))) return { unavailable: 'unsupported_values' };
  const target = `${quoteId(table.schema)}.${quoteId(table.name)}`;
  const stored = columns.map((column, index) => ({ ...column, index })).filter(column => !column.generated);

  if (kind === 'delete') {
    const values = before.map(row => `(${stored.map(column => literal(row[column.index])).join(', ')})`);
    return { sql: `INSERT INTO ${target} (${stored.map(column => quoteId(column.name)).join(', ')}) VALUES ${values.join(', ')}`, rows: before.length };
  }

  if (kind !== 'update') return { unavailable: 'not_supported' };
  if (!primaryKey.length) return { unavailable: 'no_primary_key' };
  const keys = primaryKey.map(name => columns.findIndex(column => column.name === name));
  if (keys.some(index => index < 0)) return { unavailable: 'no_primary_key' };
  const keyOf = row => keys.map(index => (Buffer.isBuffer(row[index]) ? `x${row[index].toString('hex')}` : `s${row[index]}`)).join('\u0000');
  const afterByKey = new Map((after || []).map(row => [keyOf(row), row]));
  if (afterByKey.size !== before.length || before.some(row => !afterByKey.has(keyOf(row)))) return { unavailable: 'primary_key_changed' };

  const changed = stored.filter(column => !keys.includes(column.index) && before.some(row => !same(row[column.index], afterByKey.get(keyOf(row))[column.index])));
  if (!changed.length) return { unavailable: 'no_rows' };
  const keyTuple = `(${primaryKey.map(quoteId).join(', ')})`;
  const keyValues = row => `(${keys.map(index => literal(row[index])).join(', ')})`;
  const assignments = changed.map(column => {
    const cases = before.map(row => `WHEN ${keyTuple} = ${keyValues(row)} THEN ${literal(row[column.index])}`).join(' ');
    return `${quoteId(column.name)} = CASE ${cases} ELSE ${quoteId(column.name)} END`;
  });
  return { sql: `UPDATE ${target} SET ${assignments.join(', ')} WHERE ${keyTuple} IN (${before.map(keyValues).join(', ')})`, rows: before.length };
}

module.exports = { MAX_UNDO_ROWS, buildInverse };
