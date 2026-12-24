'use strict';
/**
 * lib/postgres/agentRead.js
 * What an AI agent reads from a PostgreSQL connection at level 2 (#546): explain_query and
 * run_read_query. One layer of several, like lib/mysql/readQuery.js:
 *
 *   1. The user KUA signs in with: its grants are the hard boundary.
 *   2. The session (client.js): BEGIN READ ONLY with statement, lock and idle time limits.
 *   3. lib/postgres/readQuery.js: one statement that reads, no data-modifying WITH, SELECT INTO,
 *      FOR UPDATE, nor functions READ ONLY does not stop (pg_terminate_backend, pg_sleep, dblink…).
 *   4. This module: the schemas agents may read. A schema written before a dot outside the
 *      connection's list is refused; unqualified names resolve only in that list (search_path);
 *      and the real origin of every column, from its table OID, must be in the list and never in
 *      a system schema. Sensitive columns are masked by their own name and their origin's.
 *      SELECTs read through a cursor, so the server stops after the rows asked for.
 *
 * A view in an allowed schema still reads what its owner wrote it to read.
 */

const { DEFAULT_ROWS, MAX_ROWS, shapeResult } = require('../mysql/readQuery');
const { parsePostgresRead, tokenize } = require('./readQuery');

const SYSTEM_SCHEMAS = new Set(['pg_catalog', 'information_schema', 'pg_toast']);
const quote = name => `"${String(name).replace(/"/g, '""')}"`;
const rowLimit = limit => Math.min(MAX_ROWS, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : DEFAULT_ROWS));

function refuse(message, kind = 'invalid_query') {
  return Object.assign(new Error(message), { kind });
}

/** The statement, checked as for the person's editor, worded for an agent. */
function parseAgentRead(sql, { mode = 'read' } = {}) {
  let parsed;
  try {
    parsed = parsePostgresRead(sql);
  } catch (error) {
    error.message = String(error.message)
      .replace('The SQL editor reads: SELECT, WITH, TABLE, VALUES, SHOW and EXPLAIN; one INSERT, UPDATE or DELETE on one table opens a review before it is applied. Other statements (DDL, COPY, CALL…) run from another client', 'Agents read with SELECT, WITH, TABLE, VALUES, SHOW and EXPLAIN only. To change data, propose it with preview_database_change')
      .replace(/the SQL editor only reads/g, 'agent reads only read')
      .replace(/in the SQL editor/g, 'in an agent read')
      .replace(/, or run the one under the cursor \(Ctrl\+Enter\)/, '');
    throw error;
  }
  if (mode === 'explain' && parsed.statement !== 'select') throw refuse('explain_query takes a SELECT, WITH, TABLE or VALUES, without EXPLAIN: KUA adds it');
  return { ...parsed, qualifiers: qualifiersOf(sql) };
}

/** Names written right before a dot (schema.table, schema.function, db.schema.table), as PostgreSQL folds them. */
function qualifiersOf(sql) {
  const tokens = tokenize(sql);
  const names = new Set();
  tokens.forEach((token, index) => {
    const next = tokens[index + 1];
    if (!next || next.type !== 'punct' || next.value !== '.') return;
    if (token.type === 'word') names.add(token.value.toLowerCase());
    else if (token.type === 'identifier') names.add(token.value);
  });
  return [...names];
}

/**
 * Runs it in `session` (client.js). Answers the explain plan as lines, or the rows shaped and
 * masked like MySQL reads ({ columns, rows, rowCount, truncated, masked }).
 */
async function runAgentRead(session, profile, { sql, limit, mode = 'read' } = {}) {
  const parsed = parseAgentRead(sql, { mode });
  const max = rowLimit(limit);
  const allowed = profile.agentSchemas || null;
  return session(async (query, server) => {
    const visible = (await query('SELECT nspname AS name FROM pg_catalog.pg_namespace')).map(row => String(row.name));
    const named = parsed.qualifiers.filter(name => visible.includes(name) || visible.some(schema => schema.toLowerCase() === name.toLowerCase()));
    const system = named.find(name => SYSTEM_SCHEMAS.has(name.toLowerCase()));
    if (system) throw refuse(`Schema ${system} is not read by agents`);
    if (allowed) {
      const outside = named.filter(name => !allowed.includes(name.toLowerCase()));
      if (outside.length) throw refuse(`The query reads schema ${outside.join(', ')}, outside the schemas this connection lets agents read (${allowed.join(', ')})`, 'schema_not_allowed');
      // Unqualified names resolve only in the allowed schemas, for this transaction.
      const path = visible.filter(name => allowed.includes(name.toLowerCase())).map(quote).join(', ');
      await query('SELECT pg_catalog.set_config($1, $2, true)', ['search_path', path || '""']);
    }

    if (mode === 'explain') {
      const plan = await query(`EXPLAIN ${parsed.sql}`, [], { rowsAsArray: true, rawText: true });
      return { answer: { engine: 'postgres', version: server.version, plan: plan.map(row => row[0]) }, details: { steps: plan.length } };
    }

    let result;
    if (parsed.cursor) {
      await query(`DECLARE kua_agent NO SCROLL CURSOR FOR ${parsed.sql}`);
      result = await query(`FETCH FORWARD ${max + 1} FROM kua_agent`, [], { withFields: true, rowsAsArray: true, rawText: true });
    } else {
      result = await query(parsed.sql, [], { withFields: true, rowsAsArray: true, rawText: true });
    }
    const fields = await withOrigins(query, result.fields || []);
    const outside = new Set();
    for (const field of fields) {
      if (!field.db) continue;
      if (SYSTEM_SCHEMAS.has(field.db.toLowerCase())) throw refuse(`Schema ${field.db} is not read by agents`);
      if (allowed && !allowed.includes(field.db.toLowerCase())) outside.add(field.db);
    }
    if (outside.size) throw refuse(`The query reads schema ${[...outside].join(', ')}, outside the schemas this connection lets agents read (${allowed.join(', ')})`, 'schema_not_allowed');
    const shaped = shapeResult({ rows: result.rows, fields }, { limit: max, extraMask: profile.maskColumns || [] });
    const answer = { engine: 'postgres', statement: parsed.statement, limit: max, ...shaped };
    return { answer, details: { statement: answer.statement, rows: answer.rowCount, truncated: answer.truncated, masked: answer.masked } };
  });
}

/** pg fields carry the OID of the table a column comes from: its schema, table and column name. */
async function withOrigins(query, fields) {
  const tables = [...new Set(fields.map(field => Number(field.tableID)).filter(id => id > 0))];
  if (!tables.length) return fields.map(field => ({ name: field.name }));
  const rows = await query(`SELECT c.oid::text AS oid, n.nspname AS schema, c.relname AS "table", a.attnum AS position, a.attname AS name
    FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
    LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attnum > 0
    WHERE c.oid = ANY($1::oid[])`, [tables.map(String)]);
  return fields.map(field => {
    const id = String(field.tableID || '');
    const table = rows.find(row => row.oid === id);
    if (!table) return { name: field.name };
    const column = rows.find(row => row.oid === id && Number(row.position) === Number(field.columnID));
    return { name: field.name, orgName: column?.name || '', orgTable: table.table, db: table.schema };
  });
}

module.exports = { SYSTEM_SCHEMAS, parseAgentRead, qualifiersOf, runAgentRead };
