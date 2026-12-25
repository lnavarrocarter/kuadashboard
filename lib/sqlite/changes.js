'use strict';
/**
 * lib/sqlite/changes.js
 * Changes an AI agent proposes on a SQLite file at level 3 (#549). They join the same requests as
 * MySQL and PostgreSQL ones (lib/mysql/changes.js): pending until a person approves them in the
 * KUA desktop app, never applied by an agent, and only on a connection that allows changes to its
 * file. The write itself is the SQL editor's (lib/databases/sqlWrites.js): one INSERT, UPDATE or
 * DELETE on one table with a primary or unique key, at most 500 rows, read whole first.
 *
 * On top of the editor's rules, for an agent:
 *   - The table is main's (a SQLite file has one schema; ATTACH is refused).
 *   - No subquery: the WHERE reads the table itself, and must run in the read-only reader first.
 *   - Foreign keys of other tables that cascade from this one are listed, and the change has no undo.
 *   - Triggers on the table are listed: they run inside the rehearsal, which rolls them back.
 *   - The rehearsal's sample rows are masked as for reads and fingerprinted: the approval aborts
 *     when the rows changed since, or when an UPDATE would give other values.
 *   - Before an approved change or its undo runs, KUA copies the file (lib/sqlite/client.js).
 */

const { tokenize } = require('../postgres/readQuery');
const { parseWriteStatement, runSqlWrite } = require('../databases/sqlWrites');
const { applyEdits, previewEdits } = require('../databases/edits');
const { tableFromSchema } = require('../databases/rows');
const { maskedSample } = require('../postgres/changes');
const { SCHEMA, readSchema } = require('./structure');

const quote = name => `"${String(name).replace(/"/g, '""')}"`;

function refuse(message, kind = 'invalid_query') {
  return Object.assign(new Error(message), { kind });
}

/** The writer of an approved change: the file is copied first. */
const copyingWriter = client => fn => client.writeSession(fn, { backup: true });

/** The statement, its table and the facts the request shows; throws what an agent may not do. */
async function prepareSqliteChange({ client, sql }) {
  let parsed;
  try {
    parsed = parseWriteStatement('sqlite', sql);
  } catch (error) {
    if (error.kind === 'invalid_query' && /^The SQL editor writes/.test(error.message)) {
      throw refuse('preview_database_change takes one INSERT, UPDATE or DELETE on one table of the SQLite file. DDL is not available for SQLite connections');
    }
    throw error;
  }
  if (parsed.schema && parsed.schema.toLowerCase() !== SCHEMA) throw refuse(`A SQLite file has one schema, main: ${parsed.schema} is not one KUA changes`);
  if (tokenize(sql).some(token => token.type === 'word' && token.upper === 'SELECT')) {
    throw refuse('A change proposed by an agent cannot hold a subquery: write the values, and a WHERE on the table itself');
  }
  return client.session(async query => {
    const described = await readSchema(async fn => fn(query, {}), SCHEMA);
    const table = tableFromSchema(described, parsed.table);
    const target = `${quote(SCHEMA)}.${quote(table.name)}`;
    // The WHERE runs in the read-only reader first: what the change reads, a level-2 read could.
    if (parsed.op !== 'insert') await query(`SELECT 1 FROM ${target}${parsed.alias ? ` AS ${quote(parsed.alias)}` : ''}${parsed.where ? ` WHERE ${parsed.where}` : ''} LIMIT 0`);
    const triggers = (await query("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = ? ORDER BY name", [table.name]))
      .map(row => ({ name: row.name, timing: (/\b(BEFORE|AFTER|INSTEAD\s+OF)\b/i.exec(String(row.sql || ''))?.[1] || 'BEFORE').toUpperCase().replace(/\s+/g, ' ') }));
    // Foreign keys of other tables that change with this one.
    const cascades = parsed.op === 'insert' ? [] : (await query(`SELECT m.name AS "table", f.on_update AS "onUpdate", f.on_delete AS "onDelete", f.id AS id
        FROM sqlite_schema m, pragma_foreign_key_list(m.name) f WHERE m.type = 'table' AND f."table" = ? COLLATE NOCASE`, [table.name]))
      .map(row => ({ schema: SCHEMA, table: row.table, constraint: `fk${row.id}`, action: String(parsed.op === 'delete' ? row.onDelete : row.onUpdate || '').toUpperCase() }))
      .filter(row => ['CASCADE', 'SET NULL', 'SET DEFAULT'].includes(row.action));
    return { parsed, table, triggers, cascades };
  });
}

/** Rehearses it in the writer, in a transaction that rolls back (no copy: nothing is kept). */
async function rehearseSqliteChange({ profile, client, parsed, table }) {
  const answer = await runSqlWrite(client.writeSession, 'sqlite', { parsed, table, mode: 'preview' });
  return {
    affectedRows: answer.rows,
    fingerprint: { columns: answer.columns, before: answer.fingerprint.before, after: answer.fingerprint.after },
    undo: answer.undo,
    dryRun: {
      available: true,
      affectedRows: answer.rows,
      before: maskedSample(answer.columns, answer.before, profile.maskColumns),
      after: maskedSample(answer.columns, answer.after, profile.maskColumns),
    },
  };
}

/** Applies an approved plan after a copy of the file: the same rows, result and count, or nothing. */
async function applySqliteChange({ client, parsed, table, plan }) {
  return runSqlWrite(copyingWriter(client), 'sqlite', {
    parsed, table, mode: 'apply', expect: plan.expectedRows,
    expectBefore: plan.fingerprint?.before ?? null, expectAfter: plan.fingerprint?.after ?? null,
  });
}

/** The rows a change touches, counted by the reader (a connection that does not allow changes). */
async function countSqliteChange({ client, parsed, table }) {
  if (parsed.op === 'insert') return null;
  return client.session(async query => {
    const [row] = await query(`SELECT count(*) AS n FROM ${quote(SCHEMA)}.${quote(table.name)}${parsed.alias ? ` AS ${quote(parsed.alias)}` : ''}${parsed.where ? ` WHERE ${parsed.where}` : ''}`);
    return Number(row?.n ?? 0);
  });
}

/** The undo of an applied change as statements to read (values as the viewer shows them). */
function undoStatements(table, edits) {
  return previewEdits('sqlite', table, edits).statements
    .map(statement => `${statement.sql};${statement.params.length ? ` -- ${statement.params.map((value, index) => `?${index + 1} = ${value === null ? 'NULL' : typeof value === 'string' ? `'${value.slice(0, 200).replace(/'/g, "''")}'` : JSON.stringify(value)}`).join(', ')}` : ''}`)
    .join('\n');
}

/** Applies the undo of a change after a copy, with the viewer's checks: a row written since rolls it all back. */
async function applySqliteUndo({ client, table, edits }) {
  return applyEdits(copyingWriter(client), 'sqlite', table, edits);
}

/** The table as the file holds it now, read by the reader. */
async function currentTable(client, schema, name) {
  const described = await readSchema(client.session, schema || SCHEMA);
  return tableFromSchema(described, name);
}

module.exports = {
  applySqliteChange, applySqliteUndo, countSqliteChange, currentTable,
  prepareSqliteChange, rehearseSqliteChange, undoStatements,
};
