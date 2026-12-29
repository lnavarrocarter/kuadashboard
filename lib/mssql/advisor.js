'use strict';
/**
 * lib/mssql/advisor.js
 * The SQL Server advisor (#627): deterministic checks on the catalogs and dynamic management views
 * KUA reads live, and on the workload it recorded (lib/mssql/workload.js), with the same answer as
 * the MySQL and PostgreSQL ones: { findings, passed, sources }, each finding with its evidence and,
 * when one applies, the statement a person could run.
 *
 *   readMssqlAdvisorFacts(session)                 live, level 1: catalogs and DMVs only
 *   evaluateMssqlAdvisor({ facts, workload, ... }) → { findings, passed, sources }
 *
 * The read user needs VIEW SERVER STATE (or VIEW DATABASE STATE on Azure SQL Database) and VIEW
 * DEFINITION; a section it cannot read is listed in sources as forbidden. Nothing here reads a row
 * of a user table; identity positions are counters. Index usage, missing-index suggestions and wait
 * counters are reset when the server restarts: the checks that need history say how long it is.
 * Texts are i18n keys: mysql.advisor.rule.<id>.title / .body with the finding's params.
 */

const { redundantIndexes } = require('../postgres/advisor');
const { quoteMssql: quote } = require('./client');

const MAX_ITEMS = 20;
const DAY_S = 24 * 60 * 60;
const TYPE_MAX = { tinyint: 255, smallint: 32767, int: 2147483647, bigint: 9223372036854775807n };
const num = value => (value == null || value === '' ? null : Number(value));
const relation = (schema, name) => `${quote(schema)}.${quote(name)}`;
const USER_TABLE = "t.is_ms_shipped = 0";

async function attempt(read) {
  try { return { available: true, value: await read() }; } catch (error) {
    const code = error.mssqlCode;
    return { available: false, reason: error.kind === 'forbidden' || code === 297 || code === 300 || code === 229 ? 'forbidden' : code === 208 || code === 207 || code === 4121 ? 'not_supported' : 'failed' };
  }
}

async function readMssqlAdvisorFacts(session) {
  return session(async (query, server) => {
    const [database] = await query(`SELECT d.name, d.is_auto_shrink_on AS autoShrink, d.is_auto_close_on AS autoClose, d.recovery_model_desc AS recovery,
        d.page_verify_option_desc AS pageVerify, d.is_auto_create_stats_on AS autoCreateStats, d.is_auto_update_stats_on AS autoUpdateStats,
        d.is_read_committed_snapshot_on AS rcsi, d.compatibility_level AS compatibility, d.log_reuse_wait_desc AS logReuseWait,
        DATEDIFF(SECOND, (SELECT sqlserver_start_time FROM sys.dm_os_sys_info), SYSDATETIME()) AS uptime,
        (SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE is_user_process = 1) AS connections, @@MAX_CONNECTIONS AS maxConnections
      FROM sys.databases d WHERE d.database_id = DB_ID()`);
    const queryStore = await attempt(async () => (await query('SELECT actual_state_desc AS state FROM sys.database_query_store_options'))[0]?.state || null);
    const log = await attempt(async () => (await query('SELECT used_log_space_in_percent AS usedPercent, total_log_size_in_bytes AS sizeBytes FROM sys.dm_db_log_space_usage'))[0] || null);
    // The sa login, by its fixed id: its name can be changed.
    const sa = await attempt(async () => (await query('SELECT name, is_disabled AS disabled FROM sys.server_principals WHERE principal_id = 1'))[0] || null);
    const indexes = await attempt(() => query(`SELECT SCHEMA_NAME(t.schema_id) AS [schema], t.name AS [table], i.name AS [index], i.index_id AS indexId,
        i.type_desc AS kind, i.is_unique AS [unique], i.is_primary_key AS [primary], i.is_unique_constraint AS [constraint], i.has_filter AS filtered,
        i.is_disabled AS disabled,
        (SELECT c.name AS n FROM sys.index_columns ic JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
          WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0 ORDER BY ic.key_ordinal FOR JSON PATH) AS columns,
        (SELECT COUNT(*) FROM sys.index_columns ic WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 1) AS included,
        (SELECT SUM(p.used_page_count) FROM sys.dm_db_partition_stats p WHERE p.object_id = i.object_id AND p.index_id = i.index_id) * 8192 AS sizeBytes,
        u.user_seeks + u.user_scans + u.user_lookups AS reads, u.user_updates AS writes
      FROM sys.indexes i JOIN sys.tables t ON t.object_id = i.object_id
      LEFT JOIN sys.dm_db_index_usage_stats u ON u.database_id = DB_ID() AND u.object_id = i.object_id AND u.index_id = i.index_id
      WHERE ${USER_TABLE} AND i.index_id > 0 AND i.is_hypothetical = 0`));
    const tables = await attempt(() => query(`SELECT SCHEMA_NAME(t.schema_id) AS [schema], t.name AS [table],
        (SELECT SUM(p.row_count) FROM sys.dm_db_partition_stats p WHERE p.object_id = t.object_id AND p.index_id IN (0, 1)) AS rowsEstimate,
        OBJECTPROPERTY(t.object_id, 'TableHasPrimaryKey') AS hasPrimary,
        CASE WHEN EXISTS (SELECT 1 FROM sys.indexes i WHERE i.object_id = t.object_id AND i.index_id = 0) THEN 1 ELSE 0 END AS heap
      FROM sys.tables t WHERE ${USER_TABLE}`));
    const missing = await attempt(() => query(`SELECT TOP (50) OBJECT_SCHEMA_NAME(d.object_id) AS [schema], OBJECT_NAME(d.object_id) AS [table],
        d.equality_columns AS equality, d.inequality_columns AS inequality, d.included_columns AS included,
        s.user_seeks AS seeks, s.avg_total_user_cost AS cost, s.avg_user_impact AS impact,
        s.user_seeks * s.avg_total_user_cost * s.avg_user_impact / 100.0 AS gain
      FROM sys.dm_db_missing_index_details d
      JOIN sys.dm_db_missing_index_groups g ON g.index_handle = d.index_handle
      JOIN sys.dm_db_missing_index_group_stats s ON s.group_handle = g.index_group_handle
      WHERE d.database_id = DB_ID() ORDER BY gain DESC`));
    // LIMITED reads only the upper levels of each index: cheap, and enough for fragmentation.
    const fragmentation = await attempt(() => query(`SELECT TOP (100) OBJECT_SCHEMA_NAME(s.object_id) AS [schema], OBJECT_NAME(s.object_id) AS [table], i.name AS [index],
        s.avg_fragmentation_in_percent AS fragmentation, s.page_count AS pages
      FROM sys.dm_db_index_physical_stats(DB_ID(), NULL, NULL, NULL, 'LIMITED') s
      JOIN sys.indexes i ON i.object_id = s.object_id AND i.index_id = s.index_id
      WHERE s.index_id > 0 AND s.page_count >= 1000 AND s.avg_fragmentation_in_percent >= 30 AND s.alloc_unit_type_desc = 'IN_ROW_DATA'
        AND OBJECTPROPERTY(s.object_id, 'IsMsShipped') = 0
      ORDER BY s.page_count * s.avg_fragmentation_in_percent DESC`));
    const statistics = await attempt(() => query(`SELECT TOP (100) SCHEMA_NAME(t.schema_id) AS [schema], t.name AS [table], st.name AS [statistic],
        sp.rows, sp.modification_counter AS modified, sp.last_updated AS lastUpdated
      FROM sys.stats st JOIN sys.tables t ON t.object_id = st.object_id
      CROSS APPLY sys.dm_db_stats_properties(st.object_id, st.stats_id) sp
      WHERE ${USER_TABLE} AND sp.rows >= 1000 AND sp.modification_counter >= 1000 AND sp.modification_counter >= sp.rows * 0.2
      ORDER BY sp.modification_counter DESC`));
    const identities = await attempt(() => query(`SELECT SCHEMA_NAME(t.schema_id) AS [schema], t.name AS [table], c.name AS [column],
        TYPE_NAME(c.user_type_id) AS type, CAST(c.last_value AS varchar(40)) AS lastValue, CAST(c.increment_value AS varchar(40)) AS increment
      FROM sys.identity_columns c JOIN sys.tables t ON t.object_id = c.object_id
      WHERE ${USER_TABLE} AND c.last_value IS NOT NULL AND TYPE_NAME(c.user_type_id) IN ('tinyint', 'smallint', 'int', 'bigint')`));
    return {
      server: { engine: 'mssql', version: server.version, edition: server.edition, flavor: server.flavor },
      database: {
        name: database?.name, autoShrink: Boolean(database?.autoShrink), autoClose: Boolean(database?.autoClose), recovery: database?.recovery || null,
        pageVerify: database?.pageVerify || null, autoCreateStats: Boolean(database?.autoCreateStats), autoUpdateStats: Boolean(database?.autoUpdateStats),
        logReuseWait: database?.logReuseWait || null, uptime: num(database?.uptime), connections: num(database?.connections), maxConnections: num(database?.maxConnections),
      },
      queryStore, log, sa, indexes, tables, missing, fragmentation, statistics, identities,
    };
  });
}

function finding(id, severity, category, { params = {}, items = [], suggestions = [] } = {}) {
  return { id, severity, category, params, count: items.length, items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS, suggestions: suggestions.slice(0, MAX_ITEMS) };
}

// "[a], [b]" as dm_db_missing_index_details lists columns.
const columnList = text => (text ? String(text).split(',').map(part => part.trim()).filter(Boolean) : []);
const parseNames = json => { try { return (JSON.parse(json || '[]') || []).map(item => String(item.n)); } catch { return []; } };

/**
 * @param facts       readMssqlAdvisorFacts(...)
 * @param workload    summarizeWorkload(...) of the window, or null when nothing was recorded
 * @param production  the connection is production
 * @param schemas     when set, only these schemas are reported (an agent's schemas)
 */
function evaluateMssqlAdvisor({ facts, workload = null, production = false, schemas = null }) {
  const inScope = schema => !schemas || schemas.includes(String(schema || '').toLowerCase());
  const findings = [];
  const passed = [];
  const sources = [];
  const check = (id, result) => (result ? findings.push(result) : passed.push(id));
  const database = facts.database || {};
  const azureDb = facts.server?.flavor === 'azure-sql';
  const days = Math.floor((database.uptime || 0) / DAY_S);

  // ── Indexes ──────────────────────────────────────────────────────────────────
  if (facts.indexes.available) {
    const indexes = facts.indexes.value.filter(index => inScope(index.schema)).map(index => ({
      schema: index.schema, table: index.table, index: index.index, columns: parseNames(index.columns),
      unique: Boolean(index.unique), primary: Boolean(index.primary), constraint: Boolean(index.constraint),
      // An index with INCLUDE or a filter answers reads a wider one may not: not judged redundant.
      partial: Boolean(index.filtered) || num(index.included) > 0, valid: !index.disabled,
      method: /^(CLUSTERED|NONCLUSTERED)$/.test(String(index.kind)) ? 'btree' : String(index.kind).toLowerCase(),
      clustered: index.kind === 'CLUSTERED', sizeBytes: num(index.sizeBytes), reads: num(index.reads) || 0, writes: num(index.writes) || 0,
    }));
    const redundant = redundantIndexes(indexes.filter(index => !index.clustered));
    check('redundant_index', redundant.length ? finding('redundant_index', 'medium', 'indexes', {
      items: redundant,
      suggestions: redundant.map(item => `DROP INDEX ${quote(item.index)} ON ${relation(item.schema, item.table)}`),
    }) : null);
    const disabled = indexes.filter(index => !index.valid).map(index => ({ schema: index.schema, table: index.table, index: index.index }));
    check('mssql_disabled_index', disabled.length ? finding('mssql_disabled_index', 'low', 'indexes', {
      items: disabled,
      suggestions: disabled.map(item => `ALTER INDEX ${quote(item.index)} ON ${relation(item.schema, item.table)} REBUILD`),
    }) : null);
    // Usage is counted since the server started: a week is the least that says "never read".
    if (days >= 7) {
      const unused = indexes.filter(index => index.valid && !index.clustered && !index.primary && !index.unique && !index.constraint && index.reads === 0)
        .map(index => ({ schema: index.schema, table: index.table, index: index.index, sizeBytes: index.sizeBytes, writes: index.writes }))
        .sort((a, b) => (b.writes - a.writes) || ((b.sizeBytes || 0) - (a.sizeBytes || 0)));
      check('mssql_unused_index', unused.length ? finding('mssql_unused_index', 'low', 'indexes', { params: { days }, items: unused }) : null);
    } else sources.push({ id: 'unused_index', reason: 'uptime_short', days });
  } else sources.push({ id: 'indexes', reason: facts.indexes.reason });

  if (facts.missing.available) {
    const missing = facts.missing.value.filter(item => inScope(item.schema) && num(item.seeks) >= 100 && num(item.impact) >= 50)
      .map(item => ({
        schema: item.schema, table: item.table, equality: columnList(item.equality), inequality: columnList(item.inequality), included: columnList(item.included),
        seeks: num(item.seeks), impact: Math.round(num(item.impact)), gain: Math.round(num(item.gain)),
      }));
    check('mssql_missing_index', missing.length ? finding('mssql_missing_index', missing.some(item => item.impact >= 90 && item.seeks >= 10000) ? 'high' : 'medium', 'indexes', {
      params: { days },
      items: missing,
      // The optimizer's suggestion, to compare with the existing indexes before creating it.
      suggestions: missing.map(item => `CREATE INDEX ${quote(`IX_${item.table}_${[...item.equality, ...item.inequality].map(name => name.replace(/[[\]]/g, '')).join('_')}`.slice(0, 128))} ON ${relation(item.schema, item.table)} (${[...item.equality, ...item.inequality].join(', ')})${item.included.length ? ` INCLUDE (${item.included.join(', ')})` : ''}`),
    }) : null);
  } else sources.push({ id: 'missing_index', reason: facts.missing.reason });

  if (facts.fragmentation.available) {
    const fragmented = facts.fragmentation.value.filter(item => inScope(item.schema))
      .map(item => ({ schema: item.schema, table: item.table, index: item.index, fragmentation: Math.round(num(item.fragmentation)), pages: num(item.pages) }));
    check('mssql_fragmented_index', fragmented.length ? finding('mssql_fragmented_index', 'low', 'indexes', {
      items: fragmented,
      suggestions: fragmented.map(item => `ALTER INDEX ${quote(item.index)} ON ${relation(item.schema, item.table)} ${item.fragmentation >= 50 ? 'REBUILD' : 'REORGANIZE'}`),
    }) : null);
  } else sources.push({ id: 'fragmentation', reason: facts.fragmentation.reason });

  // ── Tables and statistics ────────────────────────────────────────────────────
  if (facts.tables.available) {
    const noPrimary = facts.tables.value.filter(table => inScope(table.schema) && !num(table.hasPrimary))
      .map(table => ({ schema: table.schema, table: table.table, rowsEstimate: num(table.rowsEstimate), heap: Boolean(num(table.heap)) }));
    check('mssql_no_primary_key', noPrimary.length ? finding('mssql_no_primary_key', 'medium', 'tables', { items: noPrimary }) : null);
  } else sources.push({ id: 'tables', reason: facts.tables.reason });

  if (facts.statistics.available) {
    const stale = facts.statistics.value.filter(item => inScope(item.schema)).map(item => ({
      schema: item.schema, table: item.table, statistic: item.statistic, rows: num(item.rows), modified: num(item.modified),
      lastUpdated: item.lastUpdated ? new Date(item.lastUpdated).toISOString() : null,
    }));
    const tablesStale = [...new Map(stale.map(item => [`${item.schema}.${item.table}`, item])).values()];
    check('mssql_stale_statistics', stale.length ? finding('mssql_stale_statistics', database.autoUpdateStats ? 'low' : 'medium', 'tables', {
      params: { autoUpdate: database.autoUpdateStats },
      items: stale,
      suggestions: tablesStale.map(item => `UPDATE STATISTICS ${relation(item.schema, item.table)}`),
    }) : null);
  } else sources.push({ id: 'statistics', reason: facts.statistics.reason });

  if (facts.identities.available) {
    const near = facts.identities.value.filter(row => inScope(row.schema) && Number(row.increment) > 0).map(row => {
      const max = BigInt(TYPE_MAX[String(row.type).toLowerCase()]);
      const used = Number((BigInt(String(row.lastValue)) * 10000n) / max) / 10000;
      return used >= 0.75 ? { schema: row.schema, table: row.table, column: row.column, type: row.type, used: Math.round(used * 1000) / 1000 } : null;
    }).filter(Boolean);
    check('mssql_identity_near_max', near.length ? finding('mssql_identity_near_max', near.some(item => item.used >= 0.9) ? 'high' : 'medium', 'tables', {
      items: near,
      suggestions: near.filter(item => item.type !== 'bigint').map(item => `ALTER TABLE ${relation(item.schema, item.table)} ALTER COLUMN ${quote(item.column)} bigint NOT NULL`),
    }) : null);
  } else sources.push({ id: 'identities', reason: facts.identities.reason });

  // ── Configuration ────────────────────────────────────────────────────────────
  const db = quote(database.name || 'db');
  check('mssql_auto_shrink', database.autoShrink ? finding('mssql_auto_shrink', 'medium', 'configuration', { suggestions: [`ALTER DATABASE ${db} SET AUTO_SHRINK OFF`] }) : null);
  check('mssql_auto_close', database.autoClose ? finding('mssql_auto_close', 'medium', 'configuration', { suggestions: [`ALTER DATABASE ${db} SET AUTO_CLOSE OFF`] }) : null);
  if (database.pageVerify) {
    check('mssql_page_verify', database.pageVerify !== 'CHECKSUM' ? finding('mssql_page_verify', production ? 'high' : 'medium', 'configuration', {
      params: { current: database.pageVerify }, suggestions: [`ALTER DATABASE ${db} SET PAGE_VERIFY CHECKSUM`],
    }) : null);
  }
  check('mssql_auto_stats_off', !database.autoCreateStats || !database.autoUpdateStats ? finding('mssql_auto_stats_off', 'medium', 'configuration', {
    params: { create: database.autoCreateStats, update: database.autoUpdateStats },
    suggestions: [...(!database.autoCreateStats ? [`ALTER DATABASE ${db} SET AUTO_CREATE_STATISTICS ON`] : []), ...(!database.autoUpdateStats ? [`ALTER DATABASE ${db} SET AUTO_UPDATE_STATISTICS ON`] : [])],
  }) : null);
  if (facts.queryStore.available && facts.queryStore.value) {
    check('mssql_query_store_off', !/^READ_WRITE$/.test(facts.queryStore.value) ? finding('mssql_query_store_off', 'low', 'configuration', {
      params: { state: facts.queryStore.value }, suggestions: [`ALTER DATABASE ${db} SET QUERY_STORE = ON (OPERATION_MODE = READ_WRITE)`],
    }) : null);
  }
  if (facts.log.available && facts.log.value) {
    const used = num(facts.log.value.usedPercent);
    // What keeps the log from being reused: LOG_BACKUP is a full recovery model without log backups.
    const waiting = database.logReuseWait && !['NOTHING', 'CHECKPOINT'].includes(database.logReuseWait) ? database.logReuseWait : null;
    check('mssql_log_full', used >= 80 ? finding('mssql_log_full', used >= 95 ? 'high' : 'medium', 'availability', {
      params: { usedPercent: Math.round(used), sizeBytes: num(facts.log.value.sizeBytes), waiting: waiting || database.logReuseWait || '—', recovery: database.recovery },
      suggestions: waiting === 'LOG_BACKUP' ? [`BACKUP LOG ${db} TO DISK = N'…'`] : [],
    }) : null);
  } else if (!facts.log.available) sources.push({ id: 'log', reason: facts.log.reason });
  // Azure SQL Database has no sa login of its own.
  if (!azureDb && facts.sa.available && facts.sa.value) {
    check('mssql_sa_enabled', !facts.sa.value.disabled ? finding('mssql_sa_enabled', production ? 'high' : 'medium', 'security', {
      params: { name: facts.sa.value.name }, suggestions: [`ALTER LOGIN ${quote(facts.sa.value.name)} DISABLE`],
    }) : null);
  }
  if (database.maxConnections && database.connections != null) {
    const used = database.connections / database.maxConnections;
    check('mssql_connections_near_max', used >= 0.8 ? finding('mssql_connections_near_max', used >= 0.9 ? 'high' : 'medium', 'configuration', {
      params: { used: Math.round(used * 100), connections: database.connections, maxConnections: database.maxConnections },
    }) : null);
  }

  // ── Workload (needs a recorded window) ───────────────────────────────────────
  if (!workload?.enough) sources.push({ id: 'workload', reason: workload ? 'not_enough_samples' : 'not_recorded' });
  else {
    const counters = workload.counters;
    const heavy = workload.digests.filter(digest => digest.share >= 0.2 && digest.totalMs >= 1000);
    check('heavy_query', heavy.length ? finding('heavy_query', 'low', 'queries', {
      items: heavy.map(digest => ({ digest: digest.digest, text: digest.text, calls: digest.calls, avgMs: digest.avgMs, share: digest.share })),
    }) : null);
    const spilled = workload.digests.filter(digest => digest.tmpDiskTables > 0).slice(0, 10);
    check('mssql_tempdb_spills', spilled.length ? finding('mssql_tempdb_spills', 'low', 'queries', {
      items: spilled.map(digest => ({ digest: digest.digest, text: digest.text, calls: digest.calls, spills: digest.tmpDiskTables })),
    }) : null);
    check('mssql_deadlocks', (counters.deadlocks || 0) > 0 ? finding('mssql_deadlocks', counters.deadlocks >= 10 ? 'high' : 'medium', 'queries', { params: { count: counters.deadlocks } }) : null);
    const searches = counters.index_searches || 0;
    const scans = counters.full_scans || 0;
    check('mssql_full_scans', scans >= 1000 && scans > searches / 100 ? finding('mssql_full_scans', 'low', 'queries', { params: { fullScans: scans, indexSearches: searches } }) : null);
    if (workload.restarts) findings.push(finding('server_restarted', 'low', 'availability', { params: { restarts: workload.restarts } }));
  }

  const rank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
  return { findings, passed, sources, server: facts.server, uptimeSeconds: database.uptime || 0 };
}

module.exports = { evaluateMssqlAdvisor, readMssqlAdvisorFacts };
