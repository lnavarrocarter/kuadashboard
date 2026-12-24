'use strict';
/**
 * lib/postgres/advisor.js
 * The PostgreSQL advisor (#546): deterministic checks on the catalogs and statistics KUA reads
 * live, and on the workload it recorded (lib/postgres/workload.js), with the same answer as the
 * MySQL one (lib/mysql/advisor.js): { findings, passed, sources }, each finding with its evidence
 * and, when one applies, the statement a person could run.
 *
 *   readPostgresAdvisorFacts(session)                 live, level 1: catalogs and statistics only
 *   evaluatePostgresAdvisor({ facts, workload, ... }) → { findings, passed, sources }
 *
 * The read user needs pg_monitor (it reads pg_stat_* of every role). Nothing here reads a row of a
 * user table or the text of a running statement; sequence positions are counters, not row values.
 * Texts are i18n keys: mysql.advisor.rule.<id>.title / .body with the finding's params.
 */

const { SYSTEM_SCHEMAS } = require('./structure');

const MAX_ITEMS = 20;
const DAY_S = 24 * 60 * 60;
const INT_MAX = { smallint: 32767, integer: 2147483647, bigint: 9223372036854775807n };
const num = value => (value == null || value === '' ? null : Number(value));
const quote = name => `"${String(name).replace(/"/g, '""')}"`;
const relation = (schema, name) => `${quote(schema)}.${quote(name)}`;
// User schemas only: not the catalogs, TOAST or other sessions' temporary schemas.
const USER_SCHEMA = `n.nspname NOT IN (${SYSTEM_SCHEMAS.map(name => `'${name}'`).join(', ')}) AND n.nspname !~ '^pg_(toast_)?temp_'`;

async function attempt(read) {
  try { return { available: true, value: await read() }; } catch (error) {
    const code = String(error.code || '');
    return { available: false, reason: code === '42501' ? 'forbidden' : code === '42P01' || code === '42883' ? 'not_supported' : 'failed' };
  }
}

async function readPostgresAdvisorFacts(session) {
  return session(async (query, server) => {
    const settings = Object.fromEntries((await query(`SELECT name, setting, unit FROM pg_catalog.pg_settings WHERE name = ANY($1)`, [[
      'max_connections', 'shared_buffers', 'block_size', 'autovacuum', 'track_counts', 'log_min_duration_statement', 'fsync',
      'synchronous_commit', 'full_page_writes', 'autovacuum_freeze_max_age',
    ]])).map(row => [row.name, row.setting]));
    const [database] = await query(`SELECT current_database() AS name, d.blks_hit AS "blksHit", d.blks_read AS "blksRead",
        EXTRACT(EPOCH FROM now() - COALESCE(d.stats_reset, pg_postmaster_start_time()))::bigint AS "statsSeconds",
        EXTRACT(EPOCH FROM now() - pg_postmaster_start_time())::bigint AS uptime,
        age(db.datfrozenxid) AS "xidAge", (SELECT count(*) FROM pg_catalog.pg_stat_activity WHERE backend_type = 'client backend') AS connections
      FROM pg_catalog.pg_stat_database d JOIN pg_catalog.pg_database db ON db.oid = d.datid WHERE d.datname = current_database()`);
    const indexes = await attempt(() => query(`SELECT n.nspname AS schema, ct.relname AS "table", ci.relname AS index, i.indisunique AS unique,
        i.indisprimary AS primary, i.indisvalid AS valid, am.amname AS method, i.indpred IS NOT NULL AS partial,
        ARRAY(SELECT pg_catalog.pg_get_indexdef(i.indexrelid, k, true) FROM generate_series(1, i.indnkeyatts) AS k ORDER BY k) AS columns,
        pg_catalog.pg_relation_size(i.indexrelid) AS "sizeBytes", s.idx_scan AS scans,
        EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conindid = i.indexrelid) AS constraint
      FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_class ci ON ci.oid = i.indexrelid JOIN pg_catalog.pg_class ct ON ct.oid = i.indrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = ct.relnamespace JOIN pg_catalog.pg_am am ON am.oid = ci.relam
      LEFT JOIN pg_catalog.pg_stat_user_indexes s ON s.indexrelid = i.indexrelid
      WHERE ${USER_SCHEMA} ORDER BY 1, 2, 3`));
    const tables = await attempt(() => query(`SELECT n.nspname AS schema, c.relname AS "table", s.n_live_tup AS "liveRows", s.n_dead_tup AS "deadRows",
        s.seq_scan AS "seqScans", s.seq_tup_read AS "seqRows", s.idx_scan AS "indexScans",
        GREATEST(s.last_autovacuum, s.last_vacuum) AS "lastVacuum", pg_catalog.pg_total_relation_size(c.oid) AS "sizeBytes",
        EXISTS (SELECT 1 FROM pg_catalog.pg_index i WHERE i.indrelid = c.oid AND i.indisprimary) AS "hasPrimary",
        COALESCE((SELECT option_value FROM pg_catalog.pg_options_to_table(c.reloptions) WHERE option_name = 'autovacuum_enabled'), 'on') AS autovacuum
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      LEFT JOIN pg_catalog.pg_stat_user_tables s ON s.relid = c.oid
      WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition AND ${USER_SCHEMA}`));
    // A sequence wraps at its own maximum or, sooner, at the type of the column it feeds.
    const sequences = await attempt(() => query(`SELECT s.schemaname AS schema, s.sequencename AS sequence, s.data_type::text AS "sequenceType",
        s.max_value AS "maxValue", s.last_value AS "lastValue", s.increment_by AS increment,
        tn.nspname AS "tableSchema", t.relname AS "table", a.attname AS column, format_type(a.atttypid, NULL) AS "columnType"
      FROM pg_catalog.pg_sequences s
      JOIN pg_catalog.pg_namespace sn ON sn.nspname = s.schemaname
      JOIN pg_catalog.pg_class sc ON sc.relname = s.sequencename AND sc.relnamespace = sn.oid
      LEFT JOIN pg_catalog.pg_depend d ON d.objid = sc.oid AND d.classid = 'pg_catalog.pg_class'::regclass AND d.refclassid = 'pg_catalog.pg_class'::regclass AND d.deptype IN ('a', 'i')
      LEFT JOIN pg_catalog.pg_class t ON t.oid = d.refobjid LEFT JOIN pg_catalog.pg_namespace tn ON tn.oid = t.relnamespace
      LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
      WHERE s.schemaname NOT IN ('pg_catalog', 'information_schema')`));
    const statements = await attempt(async () => (await query(`SELECT 1 FROM pg_catalog.pg_extension WHERE extname = 'pg_stat_statements'`)).length > 0);
    return {
      server: { engine: server.engine, version: server.version },
      settings,
      database: {
        blksHit: num(database?.blksHit), blksRead: num(database?.blksRead), statsSeconds: num(database?.statsSeconds),
        uptime: num(database?.uptime), xidAge: num(database?.xidAge), connections: num(database?.connections),
      },
      indexes, tables, sequences, statements,
    };
  });
}

function finding(id, severity, category, { params = {}, items = [], suggestions = [] } = {}) {
  return { id, severity, category, params, count: items.length, items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS, suggestions: suggestions.slice(0, MAX_ITEMS) };
}

/** A plain B-tree index whose key columns start another one of the same table serves no read the other cannot. */
function redundantIndexes(indexes) {
  const found = [];
  for (const index of indexes) {
    if (index.primary || index.unique || index.constraint || index.partial || index.method !== 'btree' || !index.valid) continue;
    const covering = indexes.find(other => other !== index && other.schema === index.schema && other.table === index.table && other.method === 'btree' && other.valid && !other.partial
      && other.columns.length >= index.columns.length && index.columns.every((column, position) => other.columns[position] === column)
      && (other.columns.length > index.columns.length || other.unique || other.primary || other.index < index.index));
    if (covering) found.push({ schema: index.schema, table: index.table, index: index.index, columns: index.columns, coveredBy: covering.index, coveredColumns: covering.columns });
  }
  return found;
}

/**
 * @param facts       readPostgresAdvisorFacts(...)
 * @param workload    summarizeWorkload(...) of the window, or null when nothing was recorded
 * @param production  the connection is production
 * @param schemas     when set, only these schemas are reported (an agent's schemas)
 */
function evaluatePostgresAdvisor({ facts, workload = null, production = false, schemas = null }) {
  const inScope = schema => !schemas || schemas.includes(String(schema || '').toLowerCase());
  const findings = [];
  const passed = [];
  const sources = [];
  const check = (id, result) => (result ? findings.push(result) : passed.push(id));
  const settings = facts.settings || {};
  const database = facts.database || {};

  // ── Indexes ──────────────────────────────────────────────────────────────────
  if (facts.indexes.available) {
    const indexes = facts.indexes.value.filter(index => inScope(index.schema)).map(index => ({ ...index, columns: (index.columns || []).map(String), sizeBytes: num(index.sizeBytes), scans: num(index.scans) }));
    const redundant = redundantIndexes(indexes);
    check('redundant_index', redundant.length ? finding('redundant_index', 'medium', 'indexes', {
      items: redundant,
      suggestions: redundant.map(item => `DROP INDEX CONCURRENTLY ${relation(item.schema, item.index)}`),
    }) : null);
    const invalid = indexes.filter(index => !index.valid).map(index => ({ schema: index.schema, table: index.table, index: index.index, sizeBytes: index.sizeBytes }));
    check('pg_invalid_index', invalid.length ? finding('pg_invalid_index', 'medium', 'indexes', {
      items: invalid,
      suggestions: invalid.map(item => `REINDEX INDEX CONCURRENTLY ${relation(item.schema, item.index)}`),
    }) : null);
    // Index scans are counted since the statistics were reset: a week is the least that says "never used".
    const days = Math.floor((database.statsSeconds || 0) / DAY_S);
    if (days >= 7) {
      const unused = indexes.filter(index => index.valid && !index.primary && !index.unique && !index.constraint && index.scans === 0)
        .map(index => ({ schema: index.schema, table: index.table, index: index.index, sizeBytes: index.sizeBytes }))
        .sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0));
      check('pg_unused_index', unused.length ? finding('pg_unused_index', 'low', 'indexes', { params: { days }, items: unused }) : null);
    } else sources.push({ id: 'unused_index', reason: 'stats_recent', days });
  } else sources.push({ id: 'indexes', reason: facts.indexes.reason });

  // ── Tables ───────────────────────────────────────────────────────────────────
  if (facts.tables.available) {
    const tables = facts.tables.value.filter(table => inScope(table.schema)).map(table => ({
      ...table, liveRows: num(table.liveRows) || 0, deadRows: num(table.deadRows) || 0, seqScans: num(table.seqScans) || 0,
      seqRows: num(table.seqRows) || 0, indexScans: num(table.indexScans) || 0, sizeBytes: num(table.sizeBytes),
    }));
    const noPrimary = tables.filter(table => !table.hasPrimary).map(table => ({ schema: table.schema, table: table.table, rowsEstimate: table.liveRows }));
    check('pg_no_primary_key', noPrimary.length ? finding('pg_no_primary_key', 'medium', 'tables', { items: noPrimary }) : null);

    const dead = tables.filter(table => table.deadRows >= 10000 && table.deadRows / (table.deadRows + table.liveRows) >= 0.2)
      .map(table => ({ schema: table.schema, table: table.table, rowsEstimate: table.liveRows, deadRows: table.deadRows, deadShare: Math.round((table.deadRows / (table.deadRows + table.liveRows)) * 1000) / 1000, lastVacuum: table.lastVacuum ? new Date(table.lastVacuum).toISOString() : null }))
      .sort((a, b) => b.deadRows - a.deadRows);
    check('pg_dead_rows', dead.length ? finding('pg_dead_rows', dead.some(table => table.deadShare >= 0.5) ? 'high' : 'medium', 'tables', {
      items: dead,
      suggestions: dead.map(table => `VACUUM (ANALYZE) ${relation(table.schema, table.table)}`),
    }) : null);

    const autovacuumOff = String(settings.autovacuum || 'on') === 'off';
    const tablesOff = tables.filter(table => ['off', 'false', 'no', '0'].includes(String(table.autovacuum).toLowerCase())).map(table => ({ schema: table.schema, table: table.table, rowsEstimate: table.liveRows }));
    check('pg_autovacuum_off', autovacuumOff || tablesOff.length ? finding('pg_autovacuum_off', autovacuumOff ? 'high' : 'medium', 'configuration', {
      params: { server: autovacuumOff },
      items: autovacuumOff ? [] : tablesOff,
      suggestions: autovacuumOff ? ['ALTER SYSTEM SET autovacuum = on', 'SELECT pg_reload_conf()'] : tablesOff.map(table => `ALTER TABLE ${relation(table.schema, table.table)} RESET (autovacuum_enabled)`),
    }) : null);

    const scanned = tables.filter(table => table.liveRows >= 10000 && table.seqScans >= 1000 && table.seqRows / table.seqScans >= 10000 && table.indexScans < table.seqScans)
      .map(table => ({ schema: table.schema, table: table.table, rowsEstimate: table.liveRows, seqScans: table.seqScans, rowsPerScan: Math.round(table.seqRows / table.seqScans), indexScans: table.indexScans }))
      .sort((a, b) => b.seqScans * b.rowsPerScan - a.seqScans * a.rowsPerScan);
    check('pg_seq_scan_table', scanned.length ? finding('pg_seq_scan_table', 'low', 'queries', { items: scanned }) : null);
  } else sources.push({ id: 'tables', reason: facts.tables.reason });

  if (facts.sequences.available) {
    const near = facts.sequences.value.filter(row => inScope(row.schema) && row.lastValue != null && num(row.increment) > 0).map(row => {
      const limits = [BigInt(String(row.maxValue))];
      const columnMax = INT_MAX[String(row.columnType || '').toLowerCase()];
      if (columnMax != null) limits.push(BigInt(columnMax));
      const max = limits.reduce((a, b) => (b < a ? b : a));
      const used = Number((BigInt(String(row.lastValue)) * 10000n) / max) / 10000;
      return used >= 0.75 ? { schema: row.schema, sequence: row.sequence, table: row.table || null, column: row.column || null, type: row.columnType || row.sequenceType, used: Math.round(used * 1000) / 1000 } : null;
    }).filter(Boolean);
    check('pg_sequence_near_max', near.length ? finding('pg_sequence_near_max', near.some(item => item.used >= 0.9) ? 'high' : 'medium', 'tables', {
      items: near,
      suggestions: near.filter(item => item.table && item.column && /^(smallint|integer)$/.test(item.type))
        .map(item => `ALTER TABLE ${relation(item.schema, item.table)} ALTER COLUMN ${quote(item.column)} TYPE bigint`),
    }) : null);
  } else sources.push({ id: 'sequences', reason: facts.sequences.reason });

  // ── Server ───────────────────────────────────────────────────────────────────
  const xidAge = database.xidAge;
  if (xidAge != null) {
    check('pg_wraparound_risk', xidAge >= 1_000_000_000 ? finding('pg_wraparound_risk', xidAge >= 1_500_000_000 ? 'high' : 'medium', 'availability', {
      params: { age: xidAge, millions: Math.round(xidAge / 1e6), freezeMaxAge: num(settings.autovacuum_freeze_max_age) },
      suggestions: ['VACUUM (FREEZE, VERBOSE)'],
    }) : null);
  }
  const maxConnections = num(settings.max_connections);
  if (maxConnections && database.connections != null) {
    const used = database.connections / maxConnections;
    check('pg_connections_near_max', used >= 0.8 ? finding('pg_connections_near_max', used >= 0.9 ? 'high' : 'medium', 'configuration', {
      params: { used: Math.round(used * 100), connections: database.connections, maxConnections },
    }) : null);
  }
  check('pg_slow_log_off', num(settings.log_min_duration_statement) === -1 ? finding('pg_slow_log_off', 'low', 'configuration', {
    suggestions: ["ALTER SYSTEM SET log_min_duration_statement = '1s'", 'SELECT pg_reload_conf()'],
  }) : null);
  if (facts.statements.available) {
    check('pg_stat_statements_missing', !facts.statements.value ? finding('pg_stat_statements_missing', 'low', 'configuration', {
      suggestions: ["ALTER SYSTEM SET shared_preload_libraries = 'pg_stat_statements'", 'CREATE EXTENSION pg_stat_statements'],
    }) : null);
  }
  if (production) {
    const loose = ['fsync', 'synchronous_commit', 'full_page_writes'].filter(name => String(settings[name] ?? 'on') === 'off').map(name => ({ variable: name, value: 'off' }));
    check('pg_durability_relaxed', loose.length ? finding('pg_durability_relaxed', loose.some(item => item.variable !== 'synchronous_commit') ? 'high' : 'medium', 'configuration', {
      items: loose,
      suggestions: [...loose.map(item => `ALTER SYSTEM SET ${item.variable} = on`), 'SELECT pg_reload_conf()'],
    }) : null);
  }

  // The cache hit rate of this database, over the recorded window when there is one.
  const hits = workload?.enough ? workload.counters.blks_hit || 0 : database.blksHit || 0;
  const reads = workload?.enough ? workload.counters.blks_read || 0 : database.blksRead || 0;
  if (hits + reads >= 10000) {
    const hit = hits / (hits + reads);
    const blockSize = num(settings.block_size) || 8192;
    const sharedBytes = num(settings.shared_buffers) != null ? num(settings.shared_buffers) * blockSize : null;
    const dataBytes = facts.tables.available ? facts.tables.value.reduce((sum, table) => sum + (num(table.sizeBytes) || 0), 0) : null;
    check('pg_cache_misses', hit < 0.99 ? finding('pg_cache_misses', hit < 0.95 ? 'high' : 'medium', 'configuration', {
      params: { hitPercent: Math.round(hit * 10000) / 100, sharedBytes, dataBytes },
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
    const spilled = workload.digests.filter(digest => digest.tmpDiskTables > 0).slice(0, 5);
    check('pg_temp_files', (counters.temp_files || 0) >= 100 ? finding('pg_temp_files', 'medium', 'configuration', {
      params: { files: counters.temp_files, bytes: counters.temp_bytes || 0 },
      items: spilled.map(digest => ({ digest: digest.digest, text: digest.text, calls: digest.calls, tmpDiskTables: digest.tmpDiskTables })),
    }) : null);
    check('pg_deadlocks', (counters.deadlocks || 0) > 0 ? finding('pg_deadlocks', counters.deadlocks >= 10 ? 'high' : 'medium', 'queries', { params: { count: counters.deadlocks } }) : null);
    if (workload.restarts) findings.push(finding('server_restarted', 'low', 'availability', { params: { restarts: workload.restarts } }));
  }

  const rank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
  return { findings, passed, sources, server: facts.server, uptimeSeconds: database.uptime || 0 };
}

module.exports = { evaluatePostgresAdvisor, readPostgresAdvisorFacts, redundantIndexes };
