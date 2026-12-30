'use strict';
/**
 * lib/databases/edits.js
 * The person's edits from the data viewer (#557, stage 2): update cells, insert and delete rows of
 * one table with a primary or unique key, in MySQL, MariaDB and PostgreSQL.
 *
 *   edits = [
 *     { op: 'update', key: { id: '7' }, set: { email: 'a@b.c' }, original: { email: 'old@b.c' } },
 *     { op: 'insert', values: { email: 'new@b.c', city: null } },
 *     { op: 'delete', key: { id: '9' }, original: { email: 'x@b.c' } },
 *   ]
 *
 * Values are text or null as the viewer showed them ({ base64 } only in undo records, for binary).
 * KUA writes every statement itself: names come from the catalog, values are bound parameters.
 * All edits apply in one transaction as the connection's write user. Each UPDATE and DELETE also
 * requires the row to still hold the values the person saw (null-safe), so an edit never lands on
 * a row someone else changed; any miss rolls everything back. Before writing, KUA reads each
 * touched row whole, so the undo puts back exactly what was there, binary and long text included.
 * The undo is sealed in the undo store (lib/mysql/undoStore.js); the audit log gets counts only.
 */

const crypto = require('crypto');

const MAX_EDITS = 500;
const MAX_VALUE_CHARS = 1024 * 1024;

const fail = (kind, message, extra = {}) => Object.assign(new Error(message), { kind, ...extra });

const DIALECTS = {
  mysql: {
    quote: name => `\`${String(name).replace(/`/g, '``')}\``,
    param: () => '?',
    same: (column, param) => `${column} <=> ${param}`,
    begin: 'START TRANSACTION',
  },
  postgres: {
    quote: name => `"${String(name).replace(/"/g, '""')}"`,
    param: index => `$${index}`,
    same: (column, param) => `${column} IS NOT DISTINCT FROM ${param}`,
    begin: null, // the session already opened the transaction
  },
  // SQLite (#549): the whole file is locked from BEGIN IMMEDIATE, so rows need no FOR UPDATE.
  sqlite: {
    quote: name => `"${String(name).replace(/"/g, '""')}"`,
    param: () => '?',
    same: (column, param) => `${column} IS ${param}`,
    begin: 'BEGIN IMMEDIATE',
    lock: '',
  },
};
// SQL Server (#627): the session's transaction is open; rows are locked with a table hint.
DIALECTS.mssql = {
  quote: name => `[${String(name).replace(/]/g, ']]')}]`,
  param: index => `@p${index}`,
  same: (column, param) => `(${column} = ${param} OR (${column} IS NULL AND ${param} IS NULL))`,
  begin: null,
  hint: ' WITH (UPDLOCK, HOLDLOCK)',
  lock: '',
};
const dialectFor = engine => DIALECTS[engine] || DIALECTS.mysql;
// Engines that answer { rows, count } and return an INSERT's key (RETURNING; OUTPUT on SQL Server).
const RETURNS = new Set(['postgres', 'sqlite', 'mssql']);
const readOptionsOf = engine => (engine === 'postgres' ? { rawText: true } : engine === 'sqlite' || engine === 'mssql' ? {} : { dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, typeCast: (field, next) => (field.type === 'JSON' ? field.string('utf8') : next()) });

// Types whose shown text cannot be compared exactly: floats round, JSON is re-serialized, binary
// is not shown whole. They are still written; they are just not part of the "row unchanged" check.
const UNCOMPARABLE = /^(float|double|real|json\b|bit|binary|varbinary|blob|tinyblob|mediumblob|longblob|bytea|geometry|point|polygon)/i;
// SQL Server (#627): text, ntext, image and xml cannot be compared with =; times finer than a
// millisecond do not survive a JavaScript date; rowversion changes on every write.
const MSSQL_UNCOMPARABLE = /^(float|real|bit|binary|varbinary|image|text|ntext|xml|geometry|geography|sql_variant|hierarchyid|datetime2(\([4-7]\))?$|time\b|datetimeoffset|timestamp|rowversion)/i;
// Generated columns are computed by the server: never written, and left out of an undo's INSERT.
const isGenerated = column => /generated/i.test(String(column?.extra || ''));
const comparable = (type, engine) => (engine === 'mssql'
  ? !MSSQL_UNCOMPARABLE.test(String(type || '').trim())
  : !UNCOMPARABLE.test(String(type || '').trim()) || /^jsonb/i.test(String(type || '')));

function paramValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'object' && typeof value.base64 === 'string') return Buffer.from(value.base64, 'base64');
  if (typeof value === 'object') throw fail('invalid_request', 'A value must be text or null');
  const text = String(value);
  if (text.length > MAX_VALUE_CHARS) throw fail('invalid_request', 'A value has at most 1 MB');
  return text;
}

/** Validates edits against the table from the catalog (lib/databases/rows.js tableFromSchema). */
function checkEdits(table, edits) {
  if (!table.keyKind || !table.primaryKey?.length) throw fail('invalid_request', `${table.schema}.${table.name} has no primary or unique key: KUA keeps it read-only`);
  if (!Array.isArray(edits) || !edits.length) throw fail('invalid_request', 'There are no changes to apply');
  if (edits.length > MAX_EDITS) throw fail('invalid_request', `At most ${MAX_EDITS} changes at once`);
  const known = new Set(table.columns.map(column => column.name));
  const generated = new Set(table.columns.filter(isGenerated).map(column => column.name));
  const columnsOf = (object, what) => {
    if (object === undefined) return [];
    if (!object || typeof object !== 'object' || Array.isArray(object)) throw fail('invalid_request', `${what} must name columns`);
    for (const name of Object.keys(object)) if (!known.has(name)) throw fail('invalid_request', `Unknown column ${String(name).slice(0, 64)}`);
    return Object.keys(object);
  };
  for (const edit of edits) {
    if (!['update', 'insert', 'delete'].includes(edit?.op)) throw fail('invalid_request', `Unknown change ${String(edit?.op).slice(0, 20)}`);
    const written = Object.keys(edit.op === 'insert' ? edit.values || {} : edit.set || {}).find(name => generated.has(name));
    if (written) throw fail('invalid_request', `Column ${written} is generated by the server and cannot be written`);
    if (edit.op === 'insert') {
      if (!columnsOf(edit.values, 'values').length) throw fail('invalid_request', 'A new row needs at least one value');
      continue;
    }
    const keyColumns = columnsOf(edit.key, 'key');
    if (keyColumns.length !== table.primaryKey.length || !table.primaryKey.every(name => keyColumns.includes(name))) {
      throw fail('invalid_request', `Each changed row is named by its key (${table.primaryKey.join(', ')})`);
    }
    if (table.primaryKey.some(name => edit.key[name] === null || edit.key[name] === undefined)) throw fail('invalid_request', 'A key value cannot be NULL');
    columnsOf(edit.original, 'original');
    if (edit.op === 'update' && !columnsOf(edit.set, 'set').length) throw fail('invalid_request', 'An update needs at least one changed column');
  }
}

/** The statements of the edits, as the preview shows them: { op, sql, params }. */
function buildStatements(engine, table, edits) {
  const dialect = dialectFor(engine);
  const types = new Map(table.columns.map(column => [column.name, column.type]));
  const target = `${dialect.quote(table.schema)}.${dialect.quote(table.name)}`;
  return edits.map(edit => {
    const params = [];
    // SQL Server types a NULL parameter as nvarchar, which a binary column refuses: NULL is written.
    const bind = value => {
      const param = paramValue(value);
      if (engine === 'mssql' && param === null) return 'NULL';
      params.push(param);
      return dialect.param(params.length);
    };
    // The key, then every original value the person saw that can be compared exactly.
    const where = () => {
      const conditions = table.primaryKey.map(name => `${dialect.quote(name)} = ${bind(edit.key[name])}`);
      for (const [name, value] of Object.entries(edit.original || {})) {
        if (table.primaryKey.includes(name) || !comparable(types.get(name), engine)) continue;
        conditions.push(dialect.same(dialect.quote(name), bind(value)));
      }
      return conditions.join(' AND ');
    };
    if (edit.op === 'update') {
      const set = Object.entries(edit.set).map(([name, value]) => `${dialect.quote(name)} = ${bind(value)}`).join(', ');
      return { op: 'update', sql: `UPDATE ${target} SET ${set} WHERE ${where()}`, params };
    }
    if (edit.op === 'delete') return { op: 'delete', sql: `DELETE FROM ${target} WHERE ${where()}`, params };
    const names = Object.keys(edit.values);
    const values = names.map(name => bind(edit.values[name]));
    const returning = RETURNS.has(engine) && engine !== 'mssql' ? ` RETURNING ${table.primaryKey.map(dialect.quote).join(', ')}` : '';
    if (engine === 'mssql') {
      const { insertWithKeys } = require('../mssql/client');
      // Putting back a deleted row writes its identity value too: SQL Server asks to allow it.
      const identity = names.some(name => /^identity/i.test(String(table.columns.find(column => column.name === name)?.extra || '')));
      const around = identity ? { before: `SET IDENTITY_INSERT ${target} ON`, after: `SET IDENTITY_INSERT ${target} OFF` } : {};
      return { op: 'insert', sql: insertWithKeys(`INSERT INTO ${target} (${names.map(dialect.quote).join(', ')})`, `VALUES (${values.join(', ')})`, table.primaryKey, around), params };
    }
    // Putting back a deleted row writes its identity value too; PostgreSQL asks to say so.
    const overriding = engine === 'postgres' && names.some(name => /identity always/i.test(String(table.columns.find(column => column.name === name)?.extra || ''))) ? ' OVERRIDING SYSTEM VALUE' : '';
    return { op: 'insert', sql: `INSERT INTO ${target} (${names.map(dialect.quote).join(', ')})${overriding} VALUES (${values.join(', ')})${returning}`, params };
  });
}

/** Previewed statements with their values as text, for the person to read before applying. */
function previewEdits(engine, table, edits) {
  checkEdits(table, edits);
  const statements = buildStatements(engine, table, edits).map(statement => ({
    op: statement.op,
    sql: statement.sql,
    params: statement.params.map(value => (Buffer.isBuffer(value) ? `[binary, ${value.length} bytes]` : value)),
  }));
  const counts = { update: 0, insert: 0, delete: 0 };
  for (const edit of edits) counts[edit.op] += 1;
  return { statements, counts };
}

// A stored value as it can go back into an INSERT or UPDATE: text, null, or binary as base64.
function storedValue(value) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return { base64: value.toString('base64') };
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

/**
 * Applies the edits in one transaction as the write user. Returns { counts, inverse } where inverse
 * are the edits that undo these ones. A row that changed since it was read rolls back everything
 * with kind 'row_changed' and the index of the edit.
 */
async function applyEdits(writeSession, engine, table, edits) {
  checkEdits(table, edits);
  const dialect = dialectFor(engine);
  const statements = buildStatements(engine, table, edits);
  const target = `${dialect.quote(table.schema)}.${dialect.quote(table.name)}`;
  const keyWhere = (key, start = 0) => table.primaryKey.map((name, index) => `${dialect.quote(name)} = ${dialect.param(start + index + 1)}`).join(' AND ');
  const keyParams = key => table.primaryKey.map(name => paramValue(key[name]));
  const readRow = async (query, key) => {
    // The whole row, locked until the transaction ends: the undo restores exactly this.
    const rows = await query(`SELECT ${engine === 'mssql' ? require('../mssql/client').exactColumns(table.columns) : '*'} FROM ${target}${dialect.hint || ''} WHERE ${keyWhere(key)}${dialect.lock ?? ' FOR UPDATE'}`, keyParams(key), readOptionsOf(engine));
    return rows[0] || null;
  };
  const countOf = result => (RETURNS.has(engine) ? result.count : Number(result?.affectedRows ?? 0));

  return writeSession(async query => {
    if (dialect.begin) await query(dialect.begin);
    const inverse = [];
    const counts = { update: 0, insert: 0, delete: 0 };
    for (const [index, edit] of edits.entries()) {
      const statement = statements[index];
      const before = edit.op === 'insert' ? null : await readRow(query, edit.key);
      if (edit.op !== 'insert' && !before) throw fail('row_changed', `Row ${index + 1} no longer exists: reload the table`, { index });
      const result = await query(statement.sql, statement.params, RETURNS.has(engine) ? { withCount: true } : {});
      const affected = countOf(result);
      if (affected !== 1) throw fail('row_changed', `Row ${index + 1} changed since it was read (or its key matches ${affected} rows): nothing was applied, reload the table`, { index });
      counts[edit.op] += 1;
      if (edit.op === 'update') {
        const set = {};
        const original = {};
        for (const name of Object.keys(edit.set)) { set[name] = storedValue(before[name]); original[name] = edit.set[name]; }
        inverse.unshift({ op: 'update', key: edit.key, set, original });
      } else if (edit.op === 'delete') {
        const generated = new Set(table.columns.filter(isGenerated).map(column => column.name));
        inverse.unshift({ op: 'insert', values: Object.fromEntries(Object.entries(before).filter(([name]) => !generated.has(name)).map(([name, value]) => [name, storedValue(value)])) });
      } else {
        // The new row's key: given in the values, returned by PostgreSQL, or MySQL's insert id.
        let key = Object.fromEntries(table.primaryKey.map(name => [name, edit.values[name]]));
        if (RETURNS.has(engine) && result.rows?.[0]) key = Object.fromEntries(table.primaryKey.map(name => [name, storedValue(result.rows[0][name])]));
        else if (table.primaryKey.some(name => key[name] === undefined || key[name] === null)) {
          if (table.primaryKey.length === 1 && result?.insertId) key = { [table.primaryKey[0]]: String(result.insertId) };
          else key = null;
        }
        inverse.unshift(key ? { op: 'delete', key, original: edit.values } : { op: 'none', reason: 'The new row has no key KUA can name' });
      }
    }
    await query('COMMIT');
    return { counts, inverse: inverse.filter(item => item.op !== 'none') };
  });
}

const newUndoId = () => crypto.randomUUID();

module.exports = { MAX_EDITS, applyEdits, buildStatements, checkEdits, comparable, newUndoId, previewEdits, storedValue };
