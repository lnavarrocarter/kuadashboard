'use strict';
/**
 * lib/mssql/agentRead.js
 * What an AI agent reads from a SQL Server connection at level 2 (#627): explain_query and
 * run_read_query. One layer of several, like lib/postgres/agentRead.js:
 *
 *   1. The user KUA signs in with: its grants are the hard boundary.
 *   2. The session (client.js): a transaction KUA rolls back, with LOCK_TIMEOUT and SET ROWCOUNT.
 *   3. lib/mssql/readQuery.js: one SELECT (or WITH … SELECT); no DML, DDL, SELECT INTO, EXEC,
 *      OPENROWSET, xp_* nor lock hints.
 *   4. This module: no other database (three-part names), no system schema (sys,
 *      INFORMATION_SCHEMA), only the schemas the connection lets agents read, both where the
 *      statement names them (a table written without its schema is resolved by the server first,
 *      so a COUNT or a STRING_AGG cannot read it either) and where every column really comes from
 *      (sys.dm_exec_describe_first_result_set). Sensitive columns are masked by their own name and
 *      their origin's. Catalog procedures (EXEC sp_help) are the person's, not an agent's.
 *
 * A view in an allowed schema still reads what its owner wrote it to read.
 */

const { DEFAULT_ROWS, MAX_ROWS, shapeResult } = require('../mysql/readQuery');
const { parseMssqlRead, qualifiersOf, runMssqlRead, unqualifiedOf } = require('./readQuery');

const SYSTEM_SCHEMAS = new Set(['sys', 'information_schema']);
const MAX_BARE_TABLES = 200;
const rowLimit = limit => Math.min(MAX_ROWS, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : DEFAULT_ROWS));

function refuse(message, kind = 'invalid_query') {
  return Object.assign(new Error(message), { kind });
}

/** The statement, checked as for the person's editor, worded for an agent. */
function parseAgentRead(sql, { mode = 'read' } = {}) {
  let parsed;
  try {
    parsed = parseMssqlRead(sql, { who: 'Agents' });
  } catch (error) {
    error.message = String(error.message)
      .replace(/^Agents reads: .*$/, 'Agents read with SELECT and WITH … SELECT only. To change data, propose it with preview_database_change')
      .replace(/^Agents runs these catalog procedures only: .*$/, 'Agents read with SELECT and WITH … SELECT only')
      .replace(/, or run the one under the cursor \(Ctrl\+Enter\)/, '');
    throw error;
  }
  if (parsed.statement === 'exec') throw refuse('Agents read with SELECT and WITH … SELECT only: the catalog procedures are for the person, and describe_database answers the structure');
  if (parsed.statement === 'explain') throw refuse(mode === 'explain' ? 'explain_query takes a SELECT, without EXPLAIN: KUA adds it' : 'Use explain_query for a plan');
  const qualifiers = qualifiersOf(sql);
  const other = qualifiers.find(item => item.database);
  if (other) throw refuse(`The query names database ${other.name}: agents read the connection's database only`);
  const bare = unqualifiedOf(sql);
  if (bare.omitted) throw refuse('Write tables as schema.table: agents cannot leave out the schema between dots (db..table)');
  if (bare.tableFunction) throw refuse(`${bare.tableFunction} is not available to agents: it names a table in its arguments`);
  if (bare.tables.length > MAX_BARE_TABLES) throw refuse('The query names too many tables without their schema: write schema.table');
  return { ...parsed, bareTables: bare.tables, schemas: [...new Set(qualifiers.map(item => item.name))] };
}

async function runAgentRead(session, profile, { sql, limit, mode = 'read' } = {}) {
  const parsed = parseAgentRead(sql, { mode });
  const max = rowLimit(limit);
  const allowed = profile.agentSchemas || null;
  return session(async (query, server) => {
    const visible = (await query('SELECT name FROM sys.schemas')).map(row => String(row.name));
    const named = parsed.schemas.filter(name => visible.some(schema => schema.toLowerCase() === name.toLowerCase()));
    const system = named.find(name => SYSTEM_SCHEMAS.has(name.toLowerCase()));
    if (system) throw refuse(`Schema ${system} is not read by agents`);
    if (allowed) {
      const outside = named.filter(name => !allowed.includes(name.toLowerCase()));
      if (outside.length) throw refuse(`The query reads schema ${outside.join(', ')}, outside the schemas this connection lets agents read (${allowed.join(', ')})`, 'schema_not_allowed');
    }
    // Tables written without a schema, resolved as the server will (the user's default schema, dbo,
    // the compatibility views of sys). A CTE resolves to nothing, unless a table shares its name.
    if (parsed.bareTables.length) {
      const resolved = await query(`SELECT v.n AS name, OBJECT_SCHEMA_NAME(OBJECT_ID(QUOTENAME(v.n))) AS [schema]
        FROM (VALUES ${parsed.bareTables.map((_, index) => `(@p${index + 1})`).join(', ')}) v(n)`, parsed.bareTables);
      for (const row of resolved) {
        if (!row.schema) continue;
        if (SYSTEM_SCHEMAS.has(String(row.schema).toLowerCase())) throw refuse(`${row.name} is a system object: agents do not read schema ${row.schema}`);
        if (allowed && !allowed.includes(String(row.schema).toLowerCase())) throw refuse(`${row.name} is ${row.schema}.${row.name}, outside the schemas this connection lets agents read (${allowed.join(', ')}). Write tables as schema.table, and give a WITH name no table has`, 'schema_not_allowed');
      }
    }
    // Where each column comes from, as the server resolves it (unqualified names included).
    const described = await query(`SELECT name, source_database AS db, source_schema AS [schema], source_table AS [table], source_column AS [column], error_message AS error
      FROM sys.dm_exec_describe_first_result_set(@p1, NULL, 1) ORDER BY column_ordinal`, [parsed.sql]);
    const failed = described.find(row => row.error);
    if (failed) throw refuse(String(failed.error).slice(0, 300));
    const outside = new Set();
    for (const row of described) {
      if (!row.schema) continue;
      if (row.db && server.database && String(row.db).toLowerCase() !== String(server.database).toLowerCase()) throw refuse(`The query reads database ${row.db}: agents read the connection's database only`);
      if (SYSTEM_SCHEMAS.has(String(row.schema).toLowerCase())) throw refuse(`Schema ${row.schema} is not read by agents`);
      if (allowed && !allowed.includes(String(row.schema).toLowerCase())) outside.add(row.schema);
    }
    if (outside.size) throw refuse(`The query reads schema ${[...outside].join(', ')}, outside the schemas this connection lets agents read (${allowed.join(', ')})`, 'schema_not_allowed');

    if (mode === 'explain') {
      const { result } = await runMssqlRead(query, { statement: 'explain', sql: parsed.sql }, max);
      const plan = (result.rows || []).map(row => String(row[0] ?? ''));
      return { answer: { engine: 'mssql', version: server.version, plan }, details: { steps: plan.length } };
    }
    const { result } = await runMssqlRead(query, parsed, max);
    const fields = (result.fields || []).map((field, index) => {
      const origin = described[index];
      return origin?.table ? { name: field.name, orgName: origin.column || '', orgTable: origin.table, db: origin.schema } : { name: field.name };
    });
    const shaped = shapeResult({ rows: result.rows, fields }, { limit: max, extraMask: profile.maskColumns || [] });
    const answer = { engine: 'mssql', statement: parsed.statement, limit: max, ...shaped };
    return { answer, details: { statement: answer.statement, rows: answer.rowCount, truncated: answer.truncated, masked: answer.masked } };
  });
}

module.exports = { SYSTEM_SCHEMAS, parseAgentRead, runAgentRead };
