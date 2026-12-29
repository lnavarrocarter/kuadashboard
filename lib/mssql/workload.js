'use strict';
/**
 * lib/mssql/workload.js
 * One workload sample of a SQL Server database (#627), in the shape the MySQL workload store keeps
 * (lib/mysql/workload.js): cumulative counters of sys.dm_os_performance_counters (the "/sec" ones
 * are running totals), gauges (sessions, running requests, uptime), the statements of
 * sys.dm_exec_query_stats grouped by query_hash, with their literals replaced by ? (the cached text
 * can carry values: lib/mssql/structure.js normalizeStatement), and table sizes.
 *
 * The read user needs VIEW SERVER STATE (VIEW SERVER PERFORMANCE STATE on SQL Server 2022, VIEW
 * DATABASE STATE on Azure SQL Database). Nothing here reads a row of a user table.
 */

const { normalizeStatement } = require('./structure');
const { MAX_DIGESTS } = require('../mysql/workload');

const MAX_TABLES = 2000;
const MAX_DIGEST_TEXT = 2000;

// counter name → [object, counter, instance ('' any, '_Total', or 'db' for this database)].
const COUNTER_SOURCES = {
  questions: ['SQL Statistics', 'Batch Requests/sec', ''],
  compilations: ['SQL Statistics', 'SQL Compilations/sec', ''],
  recompilations: ['SQL Statistics', 'SQL Re-Compilations/sec', ''],
  full_scans: ['Access Methods', 'Full Scans/sec', ''],
  index_searches: ['Access Methods', 'Index Searches/sec', ''],
  page_splits: ['Access Methods', 'Page Splits/sec', ''],
  page_lookups: ['Buffer Manager', 'Page lookups/sec', ''],
  page_reads: ['Buffer Manager', 'Page reads/sec', ''],
  lock_waits: ['Locks', 'Lock Waits/sec', '_Total'],
  lock_timeouts: ['Locks', 'Lock Timeouts/sec', '_Total'],
  deadlocks: ['Locks', 'Number of Deadlocks/sec', '_Total'],
  transactions: ['Databases', 'Transactions/sec', 'db'],
  log_flushes: ['Databases', 'Log Flushes/sec', 'db'],
};
const MSSQL_COUNTERS = Object.keys(COUNTER_SOURCES);

const num = value => (value == null || value === '' ? null : Number(value));
// KUA's own reads of the catalogs are not the application's workload.
const HOUSEKEEPING = /(\bsys|\[sys\])\s*\.|(INFORMATION_SCHEMA|\[INFORMATION_SCHEMA\])\s*\.|db_name\(|SERVERPROPERTY|DATABASEPROPERTYEX|@@VERSION|fn_my_permissions/i;

/** The counters of one sample from the rows of dm_os_performance_counters. */
function countersOf(rows, database) {
  const status = {};
  for (const [name, [object, counter, instance]] of Object.entries(COUNTER_SOURCES)) {
    const row = rows.find(item => String(item.object).trim().endsWith(object) && String(item.counter).trim() === counter
      && (instance === '' || String(item.instance).trim() === (instance === 'db' ? database : instance)));
    status[name] = row ? String(row.value) : null;
  }
  return status;
}

async function readMssqlWorkloadSample(session) {
  return session(async (query, server) => {
    const counters = await query(`SELECT object_name AS object, counter_name AS counter, instance_name AS instance, cntr_value AS value
      FROM sys.dm_os_performance_counters
      WHERE counter_name IN (${Object.values(COUNTER_SOURCES).map(([, counter]) => `'${counter}'`).join(', ')})`);
    const status = countersOf(counters, server.database);
    const [gauges] = await query(`SELECT DATEDIFF(SECOND, (SELECT sqlserver_start_time FROM sys.dm_os_sys_info), SYSDATETIME()) AS uptime,
        (SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE is_user_process = 1) AS threads_connected,
        (SELECT COUNT(*) FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id WHERE s.is_user_process = 1) AS threads_running,
        @@MAX_CONNECTIONS AS maxConnections`)
      .catch(() => [{}]);
    const { maxConnections = null, ...live } = gauges || {};
    for (const [name, value] of Object.entries(live)) status[name] = value == null ? null : String(value);
    const variables = { max_connections: maxConnections == null ? null : String(maxConnections), server_version: server.version, edition: server.edition || '' };

    let digests = [];
    let digestsReason = null;
    try {
      const rows = await query(`SELECT TOP (${MAX_DIGESTS * 4}) CONVERT(varchar(18), qs.query_hash, 1) AS digest, MAX(SUBSTRING(st.text, 1, 4000)) AS text,
          SUM(qs.execution_count) AS calls, SUM(qs.total_elapsed_time) AS totalUs, SUM(qs.total_logical_reads) AS reads, SUM(qs.total_rows) AS rows,
          SUM(qs.total_spills) AS spills
        FROM sys.dm_exec_query_stats qs CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st
        WHERE st.dbid IS NULL OR st.dbid = DB_ID()
        GROUP BY qs.query_hash ORDER BY SUM(qs.total_elapsed_time) DESC`).catch(async error => {
        // total_spills is SQL Server 2017 and later.
        if (error.mssqlCode !== 207) throw error;
        return query(`SELECT TOP (${MAX_DIGESTS * 4}) CONVERT(varchar(18), qs.query_hash, 1) AS digest, MAX(SUBSTRING(st.text, 1, 4000)) AS text,
            SUM(qs.execution_count) AS calls, SUM(qs.total_elapsed_time) AS totalUs, SUM(qs.total_logical_reads) AS reads, SUM(qs.total_rows) AS rows, 0 AS spills
          FROM sys.dm_exec_query_stats qs CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st
          WHERE st.dbid IS NULL OR st.dbid = DB_ID()
          GROUP BY qs.query_hash ORDER BY SUM(qs.total_elapsed_time) DESC`);
      });
      digests = rows.map(row => ({ ...row, text: normalizeStatement(row.text) }))
        .filter(row => row.text && !HOUSEKEEPING.test(row.text))
        .slice(0, MAX_DIGESTS)
        .map(row => ({
          digest: row.digest,
          schema: null,
          text: String(row.text).slice(0, MAX_DIGEST_TEXT),
          calls: num(row.calls) || 0,
          totalPs: Math.round((num(row.totalUs) || 0) * 1e6),
          // Logical reads (pages): SQL Server does not count the rows a statement examined.
          rowsExamined: num(row.reads) || 0,
          rowsSent: num(row.rows) || 0,
          noIndex: 0,
          tmpDisk: num(row.spills) || 0,
        }));
    } catch (error) {
      digestsReason = error.kind === 'forbidden' || error.mssqlCode === 297 || error.mssqlCode === 300 ? 'forbidden' : 'not_supported';
    }

    const tables = (await query(`SELECT TOP (${MAX_TABLES}) SCHEMA_NAME(t.schema_id) AS [schema], t.name,
        SUM(CASE WHEN p.index_id IN (0, 1) THEN p.used_page_count ELSE 0 END) * 8192 AS dataBytes,
        SUM(CASE WHEN p.index_id > 1 THEN p.used_page_count ELSE 0 END) * 8192 AS indexBytes,
        SUM(p.reserved_page_count - p.used_page_count) * 8192 AS freeBytes,
        SUM(CASE WHEN p.index_id IN (0, 1) THEN p.row_count ELSE 0 END) AS rowsEstimate
      FROM sys.tables t JOIN sys.dm_db_partition_stats p ON p.object_id = t.object_id
      WHERE t.is_ms_shipped = 0
      GROUP BY t.schema_id, t.name ORDER BY SUM(p.reserved_page_count) DESC`).catch(() => [])).map(table => ({
      schema: table.schema, name: table.name, dataBytes: num(table.dataBytes), indexBytes: num(table.indexBytes), freeBytes: num(table.freeBytes), rowsEstimate: num(table.rowsEstimate),
    }));
    return { server: { engine: 'mssql', version: server.version }, status, variables, digests, digestsReason, tables };
  });
}

module.exports = { MSSQL_COUNTERS, countersOf, readMssqlWorkloadSample };
