'use strict';
/**
 * lib/mssql/changes.js
 * Changes an AI agent proposes on a SQL Server connection at level 3 (#627). They join the same
 * requests as the other engines (lib/mysql/changes.js): pending until a person approves them in the
 * KUA desktop app, never applied by an agent. The write itself is the SQL editor's
 * (lib/databases/sqlWrites.js): one INSERT, UPDATE or DELETE on one table with a primary or unique
 * key, its rows locked (UPDLOCK, HOLDLOCK) and read whole first, at most 500 of them.
 *
 * On top of the editor's rules, for an agent, as for PostgreSQL (lib/postgres/changes.js):
 *   - The table is written with its schema; every schema the statement names must be one the
 *     connection lets agents use (never sys or INFORMATION_SCHEMA), and no other database.
 *   - No subquery: the read user must be able to read the table with the same WHERE (SELECT TOP 0).
 *   - Foreign keys that cascade into a schema agents may not use refuse the change.
 *   - The rehearsal's sample rows are masked as for reads, and fingerprinted.
 *
 * A trigger the database's users wrote runs as the write user, as written: the request lists them.
 */

const { parseWriteStatement, runSqlWrite } = require('../databases/sqlWrites');
const { applyEdits, previewEdits } = require('../databases/edits');
const { tableFromSchema } = require('../databases/rows');
const { maskedSample } = require('../postgres/changes');
const { tokenize, qualifiersOf } = require('./readQuery');
const { quoteMssql: quote } = require('./client');
const { readSchema } = require('./structure');

const SYSTEM_SCHEMAS = new Set(['sys', 'information_schema']);
const ACTIONS = { 1: 'CASCADE', 2: 'SET NULL', 3: 'SET DEFAULT' };

function refuse(message, kind = 'invalid_query') {
  return Object.assign(new Error(message), { kind });
}

/** The statement, its table and the facts the request shows; throws what an agent may not do. */
async function prepareMssqlChange({ profile, client, sql }) {
  let parsed;
  try {
    parsed = parseWriteStatement('mssql', sql);
  } catch (error) {
    if (error.kind === 'invalid_query' && /^The SQL editor writes/.test(error.message)) {
      throw refuse('preview_database_change takes one INSERT, UPDATE or DELETE on one SQL Server table. DDL is not available for SQL Server connections yet');
    }
    throw error;
  }
  if (!parsed.schema) throw refuse(`Name the table with its schema (for example dbo.${parsed.table}): KUA checks it against the schemas agents may use`);
  if (tokenize(sql).some(token => token.type === 'word' && token.upper === 'SELECT')) {
    throw refuse('A change proposed by an agent cannot hold a subquery: write the values, and a WHERE on the table itself');
  }
  const qualifiers = qualifiersOf(sql);
  const other = qualifiers.find(item => item.database);
  if (other) throw refuse(`The change names database ${other.name}: agents change the connection's database only`);

  const allowed = profile.agentSchemas || null;
  const named = [...new Set([parsed.schema, ...qualifiers.map(item => item.name)])];
  return client.session(async query => {
    const visible = (await query('SELECT name FROM sys.schemas')).map(row => String(row.name).toLowerCase());
    const schemas = named.filter(name => visible.includes(String(name).toLowerCase()) || name === parsed.schema);
    const system = schemas.find(name => SYSTEM_SCHEMAS.has(String(name).toLowerCase()));
    if (system) throw refuse(`Schema ${system} is not changed by agents`);
    if (allowed) {
      const outside = schemas.filter(name => !allowed.includes(String(name).toLowerCase()));
      if (outside.length) throw refuse(`The change names schema ${outside.join(', ')}, outside the schemas this connection lets agents use (${allowed.join(', ')})`, 'schema_not_allowed');
    }
    const described = await readSchema(async fn => fn(query, {}), parsed.schema);
    const table = tableFromSchema(described, parsed.table);
    const target = `${quote(table.schema)}.${quote(table.name)}`;

    // What it reads, with the read user: a change cannot read what a level-2 read could not.
    if (parsed.op !== 'insert') {
      try {
        await query(`SELECT TOP 0 1 AS x FROM ${target}${parsed.alias ? ` AS ${quote(parsed.alias)}` : ''}${parsed.where ? ` WHERE ${parsed.where}` : ''}`);
      } catch (error) {
        if (error.mssqlCode === 229 || error.kind === 'forbidden') throw refuse(`The read user of this connection cannot read ${table.schema}.${table.name}: a change cannot read what agents could not. Grant it SELECT on the table, or ask the user to change it`, 'forbidden');
        throw error;
      }
    }

    const object = `${table.schema}.${table.name}`;
    const triggers = (await query(`SELECT t.name, CASE WHEN t.is_instead_of_trigger = 1 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing
      FROM sys.triggers t WHERE t.parent_id = OBJECT_ID(@p1) AND t.is_disabled = 0`, [`${quote(table.schema)}.${quote(table.name)}`]))
      .map(row => ({ name: row.name, timing: row.timing }));
    // Foreign keys of other tables that change with this one.
    const cascades = parsed.op === 'insert' ? [] : (await query(`SELECT SCHEMA_NAME(t.schema_id) AS [schema], t.name AS [table], k.name,
        CASE WHEN @p2 = 'delete' THEN k.delete_referential_action ELSE k.update_referential_action END AS action
      FROM sys.foreign_keys k JOIN sys.tables t ON t.object_id = k.parent_object_id
      WHERE k.referenced_object_id = OBJECT_ID(@p1)`, [`${quote(table.schema)}.${quote(table.name)}`, parsed.op]))
      .filter(row => ACTIONS[row.action])
      .map(row => ({ schema: row.schema, table: row.table, constraint: row.name, action: ACTIONS[row.action] }));
    if (allowed) {
      const outside = cascades.filter(item => !allowed.includes(String(item.schema).toLowerCase()));
      if (outside.length) throw refuse(`Foreign keys carry this change to ${outside.map(item => `${item.schema}.${item.table}`).join(', ')}, outside the schemas agents may use`, 'schema_not_allowed');
    }
    return { parsed, table, triggers, cascades, object };
  });
}

/** Rehearses it with the write user in a transaction that rolls back. */
async function rehearseMssqlChange({ profile, client, parsed, table }) {
  const answer = await runSqlWrite(client.writeSession, 'mssql', { parsed, table, mode: 'preview' });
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
async function applyMssqlChange({ client, parsed, table, plan }) {
  return runSqlWrite(client.writeSession, 'mssql', {
    parsed, table, mode: 'apply', expect: plan.expectedRows,
    expectBefore: plan.fingerprint?.before ?? null, expectAfter: plan.fingerprint?.after ?? null,
  });
}

/** The rows a change touches, counted by the read user (a connection without a write user). */
async function countMssqlChange({ client, parsed, table }) {
  if (parsed.op === 'insert') return null;
  return client.session(async query => {
    const [row] = await query(`SELECT COUNT_BIG(*) AS n FROM ${quote(table.schema)}.${quote(table.name)}${parsed.alias ? ` AS ${quote(parsed.alias)}` : ''}${parsed.where ? ` WHERE ${parsed.where}` : ''}`);
    return Number(row?.n ?? 0);
  });
}

/** The undo of an applied change as statements to read (values as the viewer shows them). */
function undoStatements(table, edits) {
  return previewEdits('mssql', table, edits).statements
    .map(statement => `${statement.sql};${statement.params.length ? ` -- ${statement.params.map((value, index) => `@p${index + 1} = ${value === null ? 'NULL' : typeof value === 'string' ? `N'${value.slice(0, 200).replace(/'/g, "''")}'` : JSON.stringify(value)}`).join(', ')}` : ''}`)
    .join('\n');
}

/** Applies the undo of a change with the data viewer's checks: a row written since rolls it all back. */
async function applyMssqlUndo({ client, table, edits }) {
  return applyEdits(client.writeSession, 'mssql', table, edits);
}

/** The table as the catalog lists it now, read with the read user. */
async function currentTable(client, schema, name) {
  const described = await readSchema(client.session, schema);
  return tableFromSchema(described, name);
}

module.exports = {
  applyMssqlChange, applyMssqlUndo, countMssqlChange, currentTable,
  prepareMssqlChange, rehearseMssqlChange, undoStatements,
};
