'use strict';
/**
 * lib/mysql/advisor.js
 * The MySQL / MariaDB advisor (#541): deterministic checks on the structure KUA reads live
 * (indexes, index usage, tables) and on the workload it recorded (lib/mysql/workload.js). No LLM
 * decides anything; every finding carries its evidence and, when one applies, the statement a
 * person can turn into a request approved in the desktop app (changes.js requestSuggestion).
 * Trends (trends.js) add what changed against the recorded history.
 *
 *   readAdvisorFacts(session, { tables })     live, level 1: no row values, no running statement text
 *   evaluateAdvisor({ facts, workload, ... }) → { findings, passed, sources }
 *
 * Texts are i18n keys: mysql.advisor.rule.<id>.title / .body with the finding's params.
 */

const { SYSTEM_SCHEMAS } = require('./structure');
const { firstTable, readConditions, suggestIndexes } = require('./indexCandidates');
const { settingStatement } = require('./serverSettings');

const MAX_ITEMS = 20;
const DAY_S = 24 * 60 * 60;
const notSystem = `NOT IN (${SYSTEM_SCHEMAS.map(() => '?').join(', ')})`;
const num = value => (value == null || value === '' ? null : Number(value));
const quoteId = name => `\`${String(name).replace(/`/g, '``')}\``;
const tableId = (schema, table) => `${quoteId(schema)}.${quoteId(table)}`;
const on = value => ['on', '1', 'yes', 'true'].includes(String(value ?? '').toLowerCase());

// The largest value of each integer type: an AUTO_INCREMENT near it stops inserts.
const INT_MAX = { tinyint: 127, smallint: 32767, mediumint: 8388607, int: 2147483647, integer: 2147483647, bigint: 9223372036854775807n };

async function attempt(read) {
  try { return { available: true, value: await read() }; } catch (error) {
    const code = String(error.code || '');
    return { available: false, reason: code.includes('ACCESS_DENIED') ? 'forbidden' : code === 'ER_NO_SUCH_TABLE' ? 'not_supported' : 'failed' };
  }
}

// A statement that reads at least 100 rows for each one it returns, mostly without an index.
const scans = digest => digest.calls >= 10 && digest.noIndexCalls / digest.calls >= 0.5 && digest.examinedPerSent >= 100;

/** The tables an index could be suggested for: [{ schema, table }] of the statements that scan. */
function indexTables(workload) {
  const found = new Map();
  for (const digest of workload?.enough ? workload.digests.filter(scans) : []) {
    const read = readConditions(digest.text, digest.schema);
    if (read) found.set(`${read.schema}\u0000${read.table}`.toLowerCase(), { schema: read.schema, table: read.table });
  }
  return [...found.values()].slice(0, MAX_ITEMS);
}

/** @param tables  indexTables(...): their columns are read, to suggest indexes on ones that exist */
async function readAdvisorFacts(session, { tables: wanted = [] } = {}) {
  return session(async (query, server) => {
    const names = ['Uptime', 'Max_used_connections', 'Threads_connected'].map(name => `'${name}'`).join(', ');
    const status = Object.fromEntries((await query(`SHOW GLOBAL STATUS WHERE Variable_name IN (${names})`)).map(row => [String(row.Variable_name).toLowerCase(), row.Value]));
    const variableNames = ['max_connections', 'performance_schema', 'slow_query_log', 'long_query_time', 'innodb_file_per_table', 'innodb_flush_log_at_trx_commit', 'sync_binlog', 'log_bin', 'innodb_buffer_pool_size', 'innodb_stats_auto_recalc'].map(name => `'${name}'`).join(', ');
    const variables = Object.fromEntries((await query(`SHOW GLOBAL VARIABLES WHERE Variable_name IN (${variableNames})`)).map(row => [String(row.Variable_name).toLowerCase(), row.Value]));
    const indexes = await attempt(async () => (await query(`SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS tableName, INDEX_NAME AS indexName, NON_UNIQUE AS nonUnique,
        SEQ_IN_INDEX AS seq, COLUMN_NAME AS columnName, SUB_PART AS subPart, INDEX_TYPE AS indexType
      FROM information_schema.STATISTICS WHERE TABLE_SCHEMA ${notSystem} ORDER BY TABLE_SCHEMA, TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`, SYSTEM_SCHEMAS)));
    const tables = await attempt(async () => (await query(`SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS tableName, ENGINE AS engine, TABLE_ROWS AS rowsEstimate,
        DATA_LENGTH AS dataBytes, INDEX_LENGTH AS indexBytes, DATA_FREE AS freeBytes, AUTO_INCREMENT AS autoIncrement
      FROM information_schema.TABLES WHERE TABLE_TYPE = 'BASE TABLE' AND TABLE_SCHEMA ${notSystem}`, SYSTEM_SCHEMAS)));
    const autoColumns = await attempt(async () => (await query(`SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS tableName, COLUMN_NAME AS columnName, DATA_TYPE AS dataType, COLUMN_TYPE AS columnType
      FROM information_schema.COLUMNS WHERE EXTRA LIKE '%auto_increment%' AND TABLE_SCHEMA ${notSystem}`, SYSTEM_SCHEMAS)));
    const indexUsage = on(variables.performance_schema)
      ? await attempt(async () => (await query(`SELECT OBJECT_SCHEMA AS schemaName, OBJECT_NAME AS tableName, INDEX_NAME AS indexName, COUNT_STAR AS uses
          FROM performance_schema.table_io_waits_summary_by_index_usage WHERE INDEX_NAME IS NOT NULL AND OBJECT_SCHEMA ${notSystem}`, SYSTEM_SCHEMAS)))
      : { available: false, reason: 'performance_schema_off' };
    const columns = wanted.length
      ? await attempt(() => query(`SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS tableName, COLUMN_NAME AS columnName, DATA_TYPE AS dataType
          FROM information_schema.COLUMNS WHERE (TABLE_SCHEMA, TABLE_NAME) IN (${wanted.map(() => '(?, ?)').join(', ')})`, wanted.flatMap(item => [item.schema, item.table])))
      : { available: true, value: [] };
    // InnoDB refreshes statistics by itself unless told not to: only then can they be old.
    const staleStatistics = variables.innodb_stats_auto_recalc !== undefined && !on(variables.innodb_stats_auto_recalc)
      ? await attempt(() => query(`SELECT s.database_name AS schemaName, s.table_name AS tableName, s.n_rows AS rowsEstimate, TIMESTAMPDIFF(DAY, s.last_update, NOW()) AS ageDays
          FROM mysql.innodb_table_stats s JOIN information_schema.TABLES t ON t.TABLE_SCHEMA = s.database_name AND t.TABLE_NAME = s.table_name
          WHERE s.n_rows >= 1000 AND s.last_update < NOW() - INTERVAL 30 DAY AND t.UPDATE_TIME > s.last_update AND s.database_name ${notSystem}`, SYSTEM_SCHEMAS))
      : { available: true, value: [] };
    return { server: { engine: server.engine, version: server.version }, status, variables, indexes, tables, autoColumns, indexUsage, columns, staleStatistics };
  });
}

/** Indexes per table: { schema, table, name, unique, columns: ['a', 'b(10)'] }. */
function groupIndexes(rows) {
  const byKey = new Map();
  for (const row of rows) {
    const key = `${row.schemaName}\u0000${row.tableName}\u0000${row.indexName}`;
    const index = byKey.get(key) || { schema: row.schemaName, table: row.tableName, name: row.indexName, unique: Number(row.nonUnique) === 0, type: row.indexType, columns: [] };
    index.columns.push(row.subPart ? `${row.columnName}(${row.subPart})` : String(row.columnName));
    byKey.set(key, index);
  }
  return [...byKey.values()];
}

/** A non-unique index whose columns start another index of the same table adds writes, not reads. */
function redundantIndexes(indexes) {
  const found = [];
  const byTable = new Map();
  for (const index of indexes) {
    const key = `${index.schema}\u0000${index.table}`;
    byTable.set(key, [...(byTable.get(key) || []), index]);
  }
  for (const list of byTable.values()) {
    for (const index of list) {
      if (index.name === 'PRIMARY' || index.unique || index.type !== 'BTREE') continue;
      const covering = list.find(other => other !== index && other.type === 'BTREE' && other.columns.length >= index.columns.length
        && index.columns.every((column, position) => other.columns[position] === column)
        && (other.columns.length > index.columns.length || other.unique || other.name < index.name));
      if (covering) found.push({ schema: index.schema, table: index.table, index: index.name, columns: index.columns, coveredBy: covering.name, coveredColumns: covering.columns });
    }
  }
  return found;
}

function finding(id, severity, category, { params = {}, items = [], suggestions = [] } = {}) {
  return { id, severity, category, params, count: items.length, items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS, suggestions: suggestions.slice(0, MAX_ITEMS) };
}

/**
 * @param facts     readAdvisorFacts(...)
 * @param workload  summarizeWorkload(...) of the window, or null when nothing was recorded
 * @param production  the connection is production (MYSQL_ENVIRONMENT)
 * @param trends    buildTrends(...) of trends.js, or null
 * @param schemas   when set, only these schemas are reported (an agent's MYSQL_AGENT_SCHEMAS)
 */
function evaluateAdvisor({ facts, workload = null, trends = null, production = false, schemas = null }) {
  const inScope = schema => !schemas || schemas.includes(String(schema || '').toLowerCase());
  const findings = [];
  const passed = [];
  const sources = [];
  const check = (id, result) => (result ? findings.push(result) : passed.push(id));
  const uptime = num(facts.status.uptime) || 0;
  const setting = (variable, value) => settingStatement(facts.server, variable, value);

  // ── Indexes ──────────────────────────────────────────────────────────────────
  if (facts.indexes.available) {
    const indexes = groupIndexes(facts.indexes.value).filter(index => inScope(index.schema));
    const redundant = redundantIndexes(indexes);
    check('redundant_index', redundant.length ? finding('redundant_index', 'medium', 'indexes', {
      items: redundant,
      suggestions: redundant.map(item => `ALTER TABLE ${tableId(item.schema, item.table)} DROP INDEX ${quoteId(item.index)}, ALGORITHM=INPLACE, LOCK=NONE`),
    }) : null);

    if (facts.indexUsage.available) {
      // Index usage counts since the server started: a week is the least that says "never used".
      if (uptime >= 7 * DAY_S) {
        const primaryOrUnique = new Set(indexes.filter(index => index.name === 'PRIMARY' || index.unique).map(index => `${index.schema}\u0000${index.table}\u0000${index.name}`));
        const unused = facts.indexUsage.value.filter(row => inScope(row.schemaName) && Number(row.uses) === 0 && !primaryOrUnique.has(`${row.schemaName}\u0000${row.tableName}\u0000${row.indexName}`))
          .map(row => ({ schema: row.schemaName, table: row.tableName, index: row.indexName }));
        check('unused_index', unused.length ? finding('unused_index', 'low', 'indexes', { params: { days: Math.floor(uptime / DAY_S) }, items: unused }) : null);
      } else sources.push({ id: 'unused_index', reason: 'uptime_short', days: Math.floor(uptime / DAY_S) });
    } else sources.push({ id: 'unused_index', reason: facts.indexUsage.reason });
  } else sources.push({ id: 'indexes', reason: facts.indexes.reason });

  // ── Tables ───────────────────────────────────────────────────────────────────
  if (facts.tables.available) {
    const tables = facts.tables.value.filter(table => inScope(table.schemaName));
    const withPrimary = new Set(facts.indexes.available ? facts.indexes.value.filter(row => row.indexName === 'PRIMARY').map(row => `${row.schemaName}\u0000${row.tableName}`) : []);
    if (facts.indexes.available) {
      const noPrimary = tables.filter(table => String(table.engine).toLowerCase() === 'innodb' && !withPrimary.has(`${table.schemaName}\u0000${table.tableName}`))
        .map(table => ({ schema: table.schemaName, table: table.tableName, rowsEstimate: num(table.rowsEstimate) }));
      check('no_primary_key', noPrimary.length ? finding('no_primary_key', 'medium', 'tables', { items: noPrimary }) : null);
    }
    const engines = tables.filter(table => table.engine && !['innodb'].includes(String(table.engine).toLowerCase()))
      .map(table => ({ schema: table.schemaName, table: table.tableName, engine: table.engine }));
    check('non_innodb', engines.length ? finding('non_innodb', 'low', 'tables', { items: engines }) : null);
    // DATA_FREE of InnoDB means something only with a file per table.
    if (on(facts.variables.innodb_file_per_table) || facts.server.engine === 'mariadb') {
      const fragmented = tables.map(table => ({ schema: table.schemaName, table: table.tableName, freeBytes: num(table.freeBytes) || 0, usedBytes: (num(table.dataBytes) || 0) + (num(table.indexBytes) || 0) }))
        .filter(table => table.freeBytes >= 100 * 1024 * 1024 && table.freeBytes >= 0.2 * table.usedBytes)
        .sort((a, b) => b.freeBytes - a.freeBytes);
      check('fragmented_table', fragmented.length ? finding('fragmented_table', 'low', 'tables', {
        items: fragmented,
        suggestions: fragmented.map(table => `OPTIMIZE TABLE ${tableId(table.schema, table.table)}`),
      }) : null);
    }
    if (facts.autoColumns.available) {
      const next = new Map(tables.map(table => [`${table.schemaName}\u0000${table.tableName}`, table.autoIncrement]));
      const near = facts.autoColumns.value.filter(column => inScope(column.schemaName)).map(column => {
        const type = String(column.dataType).toLowerCase();
        const unsigned = /unsigned/i.test(column.columnType);
        const base = INT_MAX[type];
        const current = next.get(`${column.schemaName}\u0000${column.tableName}`);
        if (base == null || current == null) return null;
        const max = typeof base === 'bigint' ? (unsigned ? base * 2n + 1n : base) : (unsigned ? base * 2 + 1 : base);
        const used = typeof max === 'bigint' ? Number((BigInt(current) * 10000n) / max) / 10000 : Number(current) / max;
        return used >= 0.75 ? { schema: column.schemaName, table: column.tableName, column: column.columnName, type: column.columnType, used: Math.round(used * 1000) / 1000 } : null;
      }).filter(Boolean);
      check('auto_increment_near_max', near.length ? finding('auto_increment_near_max', near.some(item => item.used >= 0.9) ? 'high' : 'medium', 'tables', { items: near }) : null);
    }
  } else sources.push({ id: 'tables', reason: facts.tables.reason });

  if (facts.staleStatistics?.available) {
    const stale = facts.staleStatistics.value.filter(row => inScope(row.schemaName)).map(row => ({ schema: row.schemaName, table: row.tableName, rowsEstimate: num(row.rowsEstimate), ageDays: num(row.ageDays) }));
    check('stale_statistics', stale.length ? finding('stale_statistics', 'medium', 'tables', {
      items: stale, suggestions: stale.map(item => `ANALYZE TABLE ${tableId(item.schema, item.table)}`),
    }) : null);
  } else if (facts.staleStatistics) sources.push({ id: 'stale_statistics', reason: facts.staleStatistics.reason });

  // ── Configuration ────────────────────────────────────────────────────────────
  const maxConnections = num(facts.variables.max_connections);
  const maxUsed = num(facts.status.max_used_connections);
  if (maxConnections && maxUsed != null) {
    const used = maxUsed / maxConnections;
    check('connections_near_max', used >= 0.8 ? finding('connections_near_max', used >= 0.9 ? 'high' : 'medium', 'configuration', {
      params: { used: Math.round(used * 100), maxUsed, maxConnections },
      suggestions: [setting('max_connections', Math.ceil((maxUsed * 1.5) / 50) * 50)],
    }) : null);
  }
  check('slow_log_off', !on(facts.variables.slow_query_log) ? finding('slow_log_off', 'low', 'configuration', {
    params: { longQueryTime: num(facts.variables.long_query_time) },
    suggestions: [setting('slow_query_log', 'ON'), ...(num(facts.variables.long_query_time) > 2 ? [setting('long_query_time', 1)] : [])],
  }) : null);
  check('performance_schema_off', !on(facts.variables.performance_schema) ? finding('performance_schema_off', 'medium', 'configuration') : null);
  if (production) {
    const flush = num(facts.variables.innodb_flush_log_at_trx_commit);
    const sync = num(facts.variables.sync_binlog);
    const loose = [...(flush != null && flush !== 1 ? [{ variable: 'innodb_flush_log_at_trx_commit', value: flush }] : []), ...(on(facts.variables.log_bin) && sync != null && sync !== 1 ? [{ variable: 'sync_binlog', value: sync }] : [])];
    check('durability_relaxed', loose.length ? finding('durability_relaxed', 'medium', 'configuration', { items: loose, suggestions: loose.map(item => setting(item.variable, 1)) }) : null);
  }

  // ── Workload (needs a recorded window) ───────────────────────────────────────
  if (!workload?.enough) sources.push({ id: 'workload', reason: workload ? 'not_enough_samples' : 'not_recorded' });
  else {
    const counters = workload.counters;
    const digests = workload.digests.filter(digest => !digest.schema || inScope(digest.schema));
    const fullScans = digests.filter(scans);
    check('full_scan_query', fullScans.length ? finding('full_scan_query', fullScans.some(digest => digest.share >= 0.1) ? 'high' : 'medium', 'queries', {
      items: fullScans.map(digest => ({ digest: digest.digest, schema: digest.schema, text: digest.text, calls: digest.calls, avgMs: digest.avgMs, share: digest.share, examinedPerSent: digest.examinedPerSent })),
      suggestions: facts.indexes.available && facts.columns?.available
        ? suggestIndexes(fullScans, { columns: facts.columns.value.filter(column => inScope(column.schemaName)), indexes: groupIndexes(facts.indexes.value) }) : [],
    }) : null);
    const heavy = digests.filter(digest => digest.share >= 0.2 && digest.totalMs >= 1000 && !fullScans.includes(digest));
    check('heavy_query', heavy.length ? finding('heavy_query', 'low', 'queries', {
      items: heavy.map(digest => ({ digest: digest.digest, schema: digest.schema, text: digest.text, calls: digest.calls, avgMs: digest.avgMs, share: digest.share })),
    }) : null);
    const tmpTables = counters.created_tmp_tables || 0;
    const tmpDisk = counters.created_tmp_disk_tables || 0;
    const latest = workload.latest?.variables || {};
    check('tmp_tables_on_disk', tmpTables >= 100 && tmpDisk / tmpTables >= 0.25 ? finding('tmp_tables_on_disk', 'medium', 'configuration', {
      params: { percent: Math.round((tmpDisk / tmpTables) * 100), tmpTableSize: num(latest.tmp_table_size), maxHeapTableSize: num(latest.max_heap_table_size) },
      items: digests.filter(digest => digest.tmpDiskTables > 0).slice(0, 5).map(digest => ({ digest: digest.digest, schema: digest.schema, text: digest.text, tmpDiskTables: digest.tmpDiskTables })),
    }) : null);
    const requests = counters.innodb_buffer_pool_read_requests || 0;
    const reads = counters.innodb_buffer_pool_reads || 0;
    if (requests >= 10000) {
      const hit = 1 - reads / requests;
      const dataBytes = (workload.tables || []).reduce((sum, table) => sum + (table.dataBytes || 0) + (table.indexBytes || 0), 0);
      const poolBytes = num(latest.innodb_buffer_pool_size);
      check('buffer_pool_misses', hit < 0.99 ? finding('buffer_pool_misses', hit < 0.95 ? 'high' : 'medium', 'configuration', {
        params: { hitPercent: Math.round(hit * 10000) / 100, poolBytes, dataBytes },
        suggestions: poolBytes && dataBytes > poolBytes ? [setting('innodb_buffer_pool_size', Math.ceil(Math.min(dataBytes * 1.2, poolBytes * 2) / 134217728) * 134217728)] : [],
      }) : null);
    }
    const lockWaits = counters.innodb_row_lock_waits || 0;
    const lockMs = counters.innodb_row_lock_time || 0;
    check('row_lock_waits', lockWaits >= 100 || (lockWaits && lockMs / lockWaits >= 500) ? finding('row_lock_waits', lockMs / Math.max(1, lockWaits) >= 1000 ? 'high' : 'medium', 'queries', {
      params: { waits: lockWaits, avgMs: lockWaits ? Math.round(lockMs / lockWaits) : 0 },
    }) : null);
    check('full_joins', (counters.select_full_join || 0) >= 100 ? finding('full_joins', 'low', 'queries', { params: { count: counters.select_full_join } }) : null);
    if (workload.restarts) findings.push(finding('server_restarted', 'low', 'availability', { params: { restarts: workload.restarts } }));
  }

  // ── Trends (what changed against the recorded history) ───────────────────────
  if (trends?.enough) {
    const { regressions, planChanges, spikes, growth } = trends;
    check('query_regression', regressions.length ? finding('query_regression', regressions.some(item => item.share >= 0.1 && item.recentMs >= 5 * item.usualMs) ? 'high' : 'medium', 'trends', {
      items: regressions.map(({ digest, schema, text, calls, usualMs, recentMs, factor, share }) => ({ digest, schema, text, calls, usualMs, recentMs, factor, share })),
    }) : null);
    // Old statistics are the usual cause of a new plan: ANALYZE the tables KUA knows exist.
    const known = new Map((facts.tables.available ? facts.tables.value : []).map(table => [`${table.schemaName}\u0000${table.tableName}`.toLowerCase(), table]));
    const analyze = new Set(planChanges.map(item => firstTable(item.text, item.schema)).map(item => item && known.get(`${item.schema}\u0000${item.table}`.toLowerCase()))
      .filter(table => table && inScope(table.schemaName)).map(table => `ANALYZE TABLE ${tableId(table.schemaName, table.tableName)}`));
    check('plan_changed', planChanges.length ? finding('plan_changed', planChanges.some(item => item.share >= 0.1) ? 'high' : 'medium', 'trends', {
      items: planChanges.map(({ digest, schema, text, calls, usualRows, recentRows, share }) => ({ digest, schema, text, calls, usualRows, recentRows, share })),
      suggestions: [...analyze],
    }) : null);
    check('load_spike', spikes.length ? finding('load_spike', 'low', 'trends', { items: spikes.map(({ at, qps, expectedQps }) => ({ at, qps, expectedQps })) }) : null);
    // Growth matters when a month adds at least 1 GiB and a quarter of the table.
    const growing = growth.tables.filter(item => item.in30DaysBytes - item.bytes >= 1024 ** 3 && item.in30DaysBytes >= 1.25 * item.bytes);
    check('table_growth', growing.length ? finding('table_growth', 'low', 'trends', { items: growing }) : null);
  } else if (trends) sources.push({ id: 'trends', reason: 'not_enough_days', days: trends.days, needDays: trends.needDays });

  const rank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
  return { findings, passed, sources, server: facts.server, uptimeSeconds: uptime };
}

module.exports = { evaluateAdvisor, groupIndexes, indexTables, readAdvisorFacts, redundantIndexes };
