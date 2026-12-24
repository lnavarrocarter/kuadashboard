'use strict';
/**
 * lib/databases/console.js
 * The person's SQL editor (#560): one read-only statement on a MySQL, MariaDB or PostgreSQL
 * connection, in the viewer's read-only session (lib/*\/client.js viewerSession). Agents never run
 * statements here: they use /query, held to the connection's level and masked.
 *
 * MySQL statements go through lib/mysql/readQuery.js in its person mode; PostgreSQL ones through
 * lib/postgres/readQuery.js. A PostgreSQL SELECT is read through a cursor, so the server stops
 * after the rows asked for; MySQL gets a LIMIT.
 */

const { DEFAULT_ROWS, MAX_ROWS, parseReadStatement, shapeResult } = require('../mysql/readQuery');
const { parsePostgresRead } = require('../postgres/readQuery');

const rowLimit = limit => Math.min(MAX_ROWS, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : DEFAULT_ROWS));
const quoteMysql = name => `\`${String(name).replace(/`/g, '``')}\``;
const quotePostgres = name => `"${String(name).replace(/"/g, '""')}"`;

/** Runs one statement; answers { statement, columns, rows, rowCount, truncated, elapsedMs }. */
async function runConsoleQuery(session, engine, { sql, schema, limit } = {}, { now = Date.now } = {}) {
  const max = rowLimit(limit);
  const inSchema = typeof schema === 'string' && schema ? schema : null;
  if (inSchema && inSchema.length > 128) throw Object.assign(new Error('The schema name is too long'), { kind: 'invalid_request' });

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

module.exports = { runConsoleQuery };
