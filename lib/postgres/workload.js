'use strict';
/**
 * lib/postgres/workload.js
 * One workload sample of a PostgreSQL database (#546), in the shape the MySQL workload store keeps
 * (lib/mysql/workload.js): cumulative counters of pg_stat_database for this database, gauges
 * (connections, active ones, uptime), the normalized statements of pg_stat_statements when it is
 * installed, and table sizes. summarizeWorkload turns them into deltas over a window.
 *
 * Only statements pg_stat_statements normalizes are kept (NORMALIZED_STATEMENT): their constants
 * are replaced by $1, $2…; utility statements could carry values and are left out. Nothing here
 * reads a row of a user table or the text of a running statement.
 */

const { NORMALIZED_STATEMENT, SYSTEM_SCHEMAS } = require('./structure');
const { MAX_DIGESTS } = require('../mysql/workload');

const MAX_TABLES = 2000;
const MAX_DIGEST_TEXT = 2000;

// Summed between samples. "questions" counts transactions, for the rate the advisor view draws.
const POSTGRES_COUNTERS = [
  'questions', 'xact_commit', 'xact_rollback', 'blks_read', 'blks_hit', 'tup_returned', 'tup_fetched',
  'tup_inserted', 'tup_updated', 'tup_deleted', 'conflicts', 'temp_files', 'temp_bytes', 'deadlocks',
];

const num = value => (value == null || value === '' ? null : Number(value));
// KUA's own reads of the catalogs are not the application's workload.
const HOUSEKEEPING = `s.query !~* '(pg_catalog\\.|information_schema\\.|pg_stat_|pg_settings|pg_namespace|pg_class)'`;
const USER_SCHEMA = `n.nspname NOT IN (${SYSTEM_SCHEMAS.map(name => `'${name}'`).join(', ')}) AND n.nspname !~ '^pg_(toast_)?temp_'`;

async function readPostgresWorkloadSample(session) {
  return session(async (query, server) => {
    const [row] = await query(`SELECT d.xact_commit, d.xact_rollback, d.blks_read, d.blks_hit, d.tup_returned, d.tup_fetched,
        d.tup_inserted, d.tup_updated, d.tup_deleted, d.conflicts, d.temp_files, d.temp_bytes, d.deadlocks,
        EXTRACT(EPOCH FROM now() - pg_postmaster_start_time())::bigint AS uptime,
        (SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE backend_type = 'client backend') AS threads_connected,
        (SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE backend_type = 'client backend' AND state = 'active') AS threads_running
      FROM pg_catalog.pg_stat_database d WHERE d.datname = current_database()`);
    const status = {};
    for (const [name, value] of Object.entries(row || {})) status[name] = value == null ? null : String(value);
    status.questions = String((num(row?.xact_commit) || 0) + (num(row?.xact_rollback) || 0));
    const variables = Object.fromEntries((await query(`SELECT name, setting FROM pg_catalog.pg_settings WHERE name = ANY($1)`, [['max_connections', 'shared_buffers', 'work_mem', 'block_size', 'server_version']]))
      .map(setting => [setting.name, setting.setting]));

    let digests = [];
    let digestsReason = null;
    const installed = (await query(`SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_stat_statements'`)).length > 0;
    if (!installed) digestsReason = 'statements_off';
    else {
      try {
        digests = (await query(`SELECT s.queryid::text AS digest, s.query AS text, sum(s.calls) AS calls, sum(s.total_exec_time) AS "totalMs",
            sum(s.rows) AS rows, sum(s.shared_blks_hit + s.shared_blks_read) AS blocks, sum(s.temp_blks_written) AS "tempBlocks"
          FROM pg_stat_statements s
          WHERE s.dbid = (SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database())
            AND s.queryid IS NOT NULL AND ${NORMALIZED_STATEMENT.replace('query', 's.query')} AND ${HOUSEKEEPING}
          GROUP BY s.queryid, s.query ORDER BY sum(s.total_exec_time) DESC LIMIT ${MAX_DIGESTS}`)).map(item => ({
          digest: item.digest,
          schema: null,
          text: String(item.text).slice(0, MAX_DIGEST_TEXT),
          calls: num(item.calls) || 0,
          totalPs: Math.round((num(item.totalMs) || 0) * 1e9),
          // Blocks read per row: PostgreSQL does not count the rows a statement examined.
          rowsExamined: num(item.blocks) || 0,
          rowsSent: num(item.rows) || 0,
          noIndex: 0,
          tmpDisk: num(item.tempBlocks) || 0,
        }));
      } catch (error) {
        digestsReason = String(error.code) === '42501' ? 'forbidden' : 'not_supported';
      }
    }

    const tables = (await query(`SELECT n.nspname AS schema, c.relname AS name, pg_catalog.pg_table_size(c.oid) AS "dataBytes",
        pg_catalog.pg_indexes_size(c.oid) AS "indexBytes", s.n_dead_tup AS "deadRows", s.n_live_tup AS "rowsEstimate"
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = c.oid
      WHERE c.relkind IN ('r', 'p', 'm') AND ${USER_SCHEMA}
      ORDER BY pg_catalog.pg_total_relation_size(c.oid) DESC LIMIT ${MAX_TABLES}`)).map(table => ({
      schema: table.schema, name: table.name, dataBytes: num(table.dataBytes), indexBytes: num(table.indexBytes), freeBytes: null, rowsEstimate: num(table.rowsEstimate),
    }));
    return { server: { engine: server.engine, version: server.version }, status, variables, digests, digestsReason, tables };
  });
}

module.exports = { POSTGRES_COUNTERS, readPostgresWorkloadSample };
