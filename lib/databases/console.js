'use strict';
/**
 * lib/databases/console.js
 * The person's SQL editor (#560): one read-only statement on a MySQL, MariaDB or PostgreSQL
 * connection, in the viewer's read-only session (lib/*\/client.js viewerSession). Agents never run
 * statements here: they use /query, held to the connection's level and masked.
 *
 * MySQL statements go through lib/mysql/readQuery.js in its person mode; PostgreSQL ones through
 * lib/postgres/readQuery.js. A PostgreSQL SELECT is read through a cursor, so the server stops
 * after the rows asked for; MySQL gets a LIMIT. SQLite (#549) runs SELECT, WITH, VALUES and EXPLAIN
 * only, and its reader checks the statement reads rows and changes nothing before it runs it, then
 * stops after the rows asked for. SQL Server (#627) runs SELECT, WITH … SELECT, EXPLAIN SELECT
 * (the plan as text) and catalog procedures, in a transaction KUA rolls back, with SET ROWCOUNT.
 */

const { DEFAULT_ROWS, MAX_ROWS, parseReadStatement, shapeResult } = require('../mysql/readQuery');
const { parsePostgresRead } = require('../postgres/readQuery');
const { parseMssqlRead, runMssqlRead } = require('../mssql/readQuery');

const rowLimit = limit => Math.min(MAX_ROWS, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : DEFAULT_ROWS));
const quoteMysql = name => `\`${String(name).replace(/`/g, '``')}\``;
const quotePostgres = name => `"${String(name).replace(/"/g, '""')}"`;
const SQLITE_READ = /^(SELECT|WITH|VALUES|EXPLAIN)\b/i;

/** A SQLite statement the editor runs: its first keyword, after comments, says it reads. */
function parseSqliteRead(sql) {
  if (typeof sql !== 'string' || !sql.trim()) throw Object.assign(new Error('Write a statement'), { kind: 'invalid_query' });
  if (sql.length > 100000) throw Object.assign(new Error('The statement is too long'), { kind: 'invalid_query' });
  const body = sql.replace(/^(\s+|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)*/, '').replace(/;\s*$/, '');
  const keyword = SQLITE_READ.exec(body)?.[1];
  if (!keyword) throw Object.assign(new Error('The SQL editor runs SELECT, WITH, VALUES and EXPLAIN on SQLite files'), { kind: 'invalid_query' });
  return { sql: body, statement: keyword.toUpperCase() };
}

/** Runs one statement; answers { statement, columns, rows, rowCount, truncated, elapsedMs }. */
async function runConsoleQuery(session, engine, { sql, schema, limit } = {}, { now = Date.now } = {}) {
  const max = rowLimit(limit);
  const inSchema = typeof schema === 'string' && schema ? schema : null;
  if (inSchema && inSchema.length > 128) throw Object.assign(new Error('The schema name is too long'), { kind: 'invalid_request' });

  if (engine === 'sqlite') {
    const parsed = parseSqliteRead(sql);
    if (inSchema && inSchema !== 'main') throw Object.assign(new Error('A SQLite file has one schema: main'), { kind: 'invalid_request' });
    return session(async query => {
      const started = now();
      const result = await query(parsed.sql, [], { withFields: true, rowsAsArray: true, guard: true, max: max + 1 });
      const elapsedMs = now() - started;
      return { statement: parsed.statement, limit: max, elapsedMs, ...shapeResult(result, { limit: max, mask: false, person: true }) };
    });
  }

  if (engine === 'mssql') {
    const parsed = parseMssqlRead(sql);
    if (inSchema && !/^[^\u0000\]]{1,128}$/.test(inSchema)) throw Object.assign(new Error('Not a schema name'), { kind: 'invalid_request' });
    return session(async query => {
      const started = now();
      const { result, plan } = await runMssqlRead(query, parsed, max);
      const elapsedMs = now() - started;
      return { statement: parsed.statement, limit: max, elapsedMs, ...shapeResult(result, { limit: plan ? 10000 : max, mask: false, person: true }) };
    });
  }

  if (engine === 'postgres') {
    const parsed = parsePostgresRead(sql);
    return session(async query => {
      // Unqualified names resolve in the chosen schema first, then public, for this transaction only.
      if (inSchema) await query('SELECT set_config($1, $2, true)', ['search_path', `${quotePostgres(inSchema)}, public`]);
      const started = now();
      let result;
      if (parsed.cursor) {
        await query(`DECLARE kua_console NO SCROLL CURSOR FOR ${parsed.sql}`);
        result = await query(`FETCH FORWARD ${max + 1} FROM kua_console`, [], { withFields: true, rowsAsArray: true, rawText: true });
      } else {
        result = await query(parsed.sql, [], { withFields: true, rowsAsArray: true, rawText: true });
      }
      const elapsedMs = now() - started;
      return { statement: parsed.statement, limit: max, elapsedMs, ...shapeResult(result, { limit: max, mask: false, person: true }) };
    });
  }

  const parsed = parseReadStatement(sql, { mode: 'read', limit: max, person: true });
  return session(async query => {
    if (inSchema) await query(`USE ${quoteMysql(inSchema)}`);
    const started = now();
    const result = await query(parsed.sql, [], { withFields: true, rowsAsArray: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true });
    const elapsedMs = now() - started;
    return { statement: parsed.statement, limit: max, elapsedMs, ...shapeResult(result, { limit: max, mask: false, person: true }) };
  });
}

module.exports = { parseSqliteRead, runConsoleQuery };
