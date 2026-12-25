'use strict';
/**
 * lib/sqlite/agentRead.js
 * Level 2 for SQLite files (#549): an agent runs one statement that reads rows, or asks for its
 * plan, and gets columns and rows with a row limit, a byte limit and masked columns.
 *
 * The file decides what is safe, not a parser: lib/sqlite/client.js opens it read-only with
 * query_only, and the reader refuses any statement better-sqlite3 does not report as a read-only
 * reader (no ATTACH, PRAGMA writes, DDL or DML). better-sqlite3 refuses several statements in one
 * string and keeps extensions off. KUA stops after limit + 1 rows, so a SELECT without LIMIT never
 * reads a whole table, and the reader process ends after 15 seconds.
 *
 * Masking: a column is masked when its name, or the table column it comes from, looks sensitive
 * (lib/mysql/readQuery.js, plus the connection's MYSQL_MASK_COLUMNS), so an alias does not unmask
 * it. An expression that computes a value from a sensitive column is not caught: the level-2
 * warning in KUA says so, as for MySQL.
 */

const { DEFAULT_ROWS, MAX_ROWS, shapeResult } = require('../mysql/readQuery');

const MAX_SQL_CHARS = 20000;
const refuse = message => Object.assign(new Error(message), { kind: 'invalid_query' });

function checkSql(sql) {
  const text = String(sql ?? '').trim().replace(/;\s*$/, '');
  if (!text) throw refuse('Send one statement that reads rows');
  if (text.length > MAX_SQL_CHARS) throw refuse(`The statement is longer than ${MAX_SQL_CHARS} characters`);
  if (/^\s*explain\b/i.test(text)) throw refuse('Send the statement without EXPLAIN: explain_query adds it');
  return text;
}

function limitOf(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_ROWS;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw refuse('limit is a whole number from 1');
  return Math.min(limit, MAX_ROWS);
}

/** Why the reader refused, in words an agent can act on. */
function readerError(error) {
  if (error?.code === 'KUA_NOT_READ') return Object.assign(new Error('SQLite runs only statements that read rows for agents: SELECT, WITH … SELECT, or a read-only PRAGMA'), { kind: 'invalid_query' });
  if (/more than one statement/i.test(`${error?.message || ''} ${error?.serverMessage || ''}`)) return refuse('Send one statement at a time');
  // Syntax, an unknown table or column: the agent's to fix (the SQLite code only, never the message).
  if (error?.kind === 'failed' && error.sqliteCode) return Object.assign(new Error(error.message), { kind: 'query_failed', sqliteCode: error.sqliteCode });
  return error;
}

/** run_read_query: { engine, statement, limit, columns, rows, rowCount, truncated, masked }. */
async function sqliteAgentRead(session, { sql, limit } = {}, { mask = [] } = {}) {
  const text = checkSql(sql);
  const rows = limitOf(limit);
  try {
    return await session(async (query, server) => {
      const result = await query(text, [], { withFields: true, rowsAsArray: true, guard: true, max: rows + 1 });
      const fields = result.fields.map(field => ({ name: field.name, orgName: field.column || undefined, orgTable: field.table || undefined }));
      return { engine: server.engine, statement: 'select', limit: rows, ...shapeResult({ rows: result.rows, fields }, { limit: rows, extraMask: mask }) };
    });
  } catch (error) { throw readerError(error); }
}

/** explain_query: SQLite's EXPLAIN QUERY PLAN, its steps as a tree. */
async function sqliteAgentExplain(session, { sql } = {}) {
  const text = checkSql(sql);
  try {
    return await session(async (query, server) => {
      const plan = await query(`EXPLAIN QUERY PLAN ${text}`, [], { guard: true, max: 500 });
      return { engine: server.engine, version: server.version, plan: plan.map(step => ({ id: step.id, parent: step.parent, detail: step.detail })) };
    });
  } catch (error) { throw readerError(error); }
}

module.exports = { sqliteAgentExplain, sqliteAgentRead };
