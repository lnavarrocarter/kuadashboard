'use strict';
/**
 * lib/postgres/changes.js
 * Changes an AI agent proposes on a PostgreSQL connection at level 3 (#546). They join the same
 * requests as MySQL ones (lib/mysql/changes.js): pending until a person approves them in the KUA
 * desktop app, never applied by an agent. This module checks and rehearses them; the write itself
 * is the SQL editor's (lib/databases/sqlWrites.js): one INSERT, UPDATE or DELETE on one table with
 * a primary or unique key, its rows locked and read whole first, at most 500 of them.
 *
 * On top of the editor's rules, for an agent:
 *   - The table is written with its schema, and every schema the statement names must be one the
 *     connection lets agents use (never pg_catalog or information_schema).
 *   - No subquery: what the change reads is its own table, which the read user must be able to read
 *     with the same WHERE (checked with SELECT … LIMIT 0), so a change cannot copy what an agent
 *     could not read at level 2.
 *   - Foreign keys that cascade into a schema agents may not use refuse the change.
 *   - The rehearsal's sample rows are masked as for reads, and fingerprinted: the approval aborts
 *     when the rows changed since, or when an UPDATE would give other values.
 *
 * A function the database's users wrote runs as the write user, as written.
 */

const { isSensitiveColumn } = require('../mysql/readQuery');
const { parseWriteStatement, runSqlWrite } = require('../databases/sqlWrites');
const { applyEdits, previewEdits } = require('../databases/edits');
const { tableFromSchema } = require('../databases/rows');
const { tokenize } = require('./readQuery');
const { qualifiersOf } = require('./agentRead');
const { readSchema } = require('./structure');

const SAMPLE_ROWS = 5;
const SYSTEM_SCHEMAS = new Set(['pg_catalog', 'information_schema', 'pg_toast']);
const quote = name => `"${String(name).replace(/"/g, '""')}"`;

function refuse(message, kind = 'invalid_query') {
  return Object.assign(new Error(message), { kind });
}

/** The statement, its table and the facts the request shows; throws what an agent may not do. */
async function preparePostgresChange({ profile, client, sql }) {
  let parsed;
  try {
    parsed = parseWriteStatement('postgres', sql);
  } catch (error) {
    if (error.kind === 'invalid_query' && /^The SQL editor writes/.test(error.message)) {
      throw refuse('preview_database_change takes one INSERT, UPDATE or DELETE on one PostgreSQL table. DDL is not available for PostgreSQL connections yet');
    }
    throw error;
  }
  if (!parsed.schema) throw refuse(`Name the table with its schema (for example public.${parsed.table}): KUA checks it against the schemas agents may use`);
  if (tokenize(sql).some(token => token.type === 'word' && token.upper === 'SELECT')) {
    throw refuse('A change proposed by an agent cannot hold a subquery: write the values, and a WHERE on the table itself');
  }

  const allowed = profile.agentSchemas || null;
  const named = [...new Set([parsed.schema, ...qualifiersOf(sql)])];
  return client.session(async query => {
    const visible = (await query('SELECT nspname AS name FROM pg_catalog.pg_namespace')).map(row => String(row.name));
    const schemas = named.filter(name => visible.includes(name) || name === parsed.schema);
    const system = schemas.find(name => SYSTEM_SCHEMAS.has(name.toLowerCase()));
    if (system) throw refuse(`Schema ${system} is not changed by agents`);
    if (allowed) {
      const outside = schemas.filter(name => !allowed.includes(name.toLowerCase()));
      if (outside.length) throw refuse(`The change names schema ${outside.join(', ')}, outside the schemas this connection lets agents use (${allowed.join(', ')})`, 'schema_not_allowed');
    }
    const described = await readSchema(async fn => fn(query, {}), parsed.schema);
    const table = tableFromSchema(described, parsed.table);
    const target = `${quote(table.schema)}.${quote(table.name)}`;

    // What it reads, with the read user: a change cannot read what a level-2 read could not.
    if (parsed.op !== 'insert') {
      try {
        await query(`SELECT 1 FROM ${target}${parsed.alias ? ` AS ${quote(parsed.alias)}` : ''}${parsed.where ? ` WHERE ${parsed.where}` : ''} LIMIT 0`);
      } catch (error) {
        if (String(error.code) === '42501' || error.kind === 'forbidden') throw refuse(`The read user of this connection cannot read ${table.schema}.${table.name}: a change cannot read what agents could not. Grant it SELECT on the table, or ask the user to change it`, 'forbidden');
        throw error;
      }
    }

    const relation = target;
    const triggers = (await query(`SELECT tgname AS name, CASE WHEN tgtype & 2 = 2 THEN 'BEFORE' WHEN tgtype & 64 = 64 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing
      FROM pg_catalog.pg_trigger WHERE tgrelid = $1::regclass AND NOT tgisinternal`, [relation])).map(row => ({ name: row.name, timing: row.timing }));
    // Foreign keys of other tables that change with this one.
    const cascades = parsed.op === 'insert' ? [] : (await query(`SELECT n.nspname AS schema, c.relname AS "table", k.conname AS name,
        CASE WHEN $2 = 'delete' THEN k.confdeltype ELSE k.confupdtype END AS action
      FROM pg_catalog.pg_constraint k JOIN pg_catalog.pg_class c ON c.oid = k.conrelid JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE k.contype = 'f' AND k.confrelid = $1::regclass`, [relation, parsed.op]))
      .filter(row => ['c', 'n', 'd'].includes(row.action))
      .map(row => ({ schema: row.schema, table: row.table, constraint: row.name, action: { c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' }[row.action] }));
    if (allowed) {
      const outside = cascades.filter(item => !allowed.includes(String(item.schema).toLowerCase()));
      if (outside.length) throw refuse(`Foreign keys carry this change to ${outside.map(item => `${item.schema}.${item.table}`).join(', ')}, outside the schemas agents may use`, 'schema_not_allowed');
    }
    return { parsed, table, triggers, cascades };
  });
}

/** Sample rows as an agent sees them: at most 5, sensitive columns masked. */
function maskedSample(columns, rows, maskColumns = []) {
  const masked = columns.map(name => isSensitiveColumn(name, maskColumns));
  return {
    columns: columns.map((name, index) => ({ name, ...(masked[index] ? { masked: true } : {}) })),
    rows: rows.slice(0, SAMPLE_ROWS).map(row => row.map((value, index) => (masked[index] && value !== null ? '[masked]' : value))),
    rowCount: Math.min(rows.length, SAMPLE_ROWS),
  };
}

/** Rehearses it with the write user in a transaction that rolls back. */
async function rehearsePostgresChange({ profile, client, parsed, table }) {
  const answer = await runSqlWrite(client.writeSession, 'postgres', { parsed, table, mode: 'preview' });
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

/** Applies an approved plan: the same rows, the same result, the same count, or nothing. */
async function applyPostgresChange({ client, parsed, table, plan }) {
  return runSqlWrite(client.writeSession, 'postgres', {
    parsed, table, mode: 'apply', expect: plan.expectedRows,
    expectBefore: plan.fingerprint?.before ?? null, expectAfter: plan.fingerprint?.after ?? null,
  });
}

/** The rows a change touches, counted by the read user (a connection without a write user). */
async function countPostgresChange({ client, parsed, table }) {
  if (parsed.op === 'insert') return null;
  return client.session(async query => {
    const [row] = await query(`SELECT count(*)::text AS n FROM ${quote(table.schema)}.${quote(table.name)}${parsed.alias ? ` AS ${quote(parsed.alias)}` : ''}${parsed.where ? ` WHERE ${parsed.where}` : ''}`);
    return Number(row?.n ?? 0);
  });
}

/** The undo of an applied change as statements to read (values as the viewer shows them). */
function undoStatements(table, edits) {
  return previewEdits('postgres', table, edits).statements
    .map(statement => `${statement.sql};${statement.params.length ? ` -- ${statement.params.map((value, index) => `$${index + 1} = ${value === null ? 'NULL' : typeof value === 'string' ? `'${value.slice(0, 200).replace(/'/g, "''")}'` : JSON.stringify(value)}`).join(', ')}` : ''}`)
    .join('\n');
}

/** Applies the undo of a change with the data viewer's checks: a row written since rolls it all back. */
async function applyPostgresUndo({ client, table, edits }) {
  return applyEdits(client.writeSession, 'postgres', table, edits);
}

/** The table as the catalog lists it now, read with the read user. */
async function currentTable(client, schema, name) {
  const described = await readSchema(client.session, schema);
  return tableFromSchema(described, name);
}

module.exports = {
  applyPostgresChange, applyPostgresUndo, countPostgresChange, currentTable, maskedSample,
  preparePostgresChange, rehearsePostgresChange, undoStatements,
};
