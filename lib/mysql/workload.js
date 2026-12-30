'use strict';
/**
 * lib/mysql/workload.js
 * The workload of a MySQL / MariaDB server over time (#541). While KUA is open it samples, for each
 * connection that records it (MYSQL_WORKLOAD=on), the server's cumulative counters, the normalized
 * statement digests of performance_schema (literals replaced by ? by the server) and table sizes.
 * Samples go to the local SQLite database; reads turn them into deltas over a window. A server
 * restart (uptime going back) or a digest table reset starts the counters again: the delta of
 * that step is the new value, never a negative one.
 *
 * Nothing here reads a row of a user table, the text of a running statement or a value.
 */

const { SYSTEM_SCHEMAS } = require('./structure');

const SAMPLE_EVERY_MS = 5 * 60 * 1000;
const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_DIGESTS = 200;
const MAX_TABLES = 2000;
const MAX_DIGEST_TEXT = 2000;

// Cumulative counters (Status) and gauges and settings (Status and Variables) that the advisor reads.
const COUNTERS = [
  'Questions', 'Com_select', 'Com_insert', 'Com_update', 'Com_delete', 'Slow_queries',
  'Innodb_buffer_pool_read_requests', 'Innodb_buffer_pool_reads', 'Created_tmp_tables', 'Created_tmp_disk_tables',
  'Select_full_join', 'Select_scan', 'Sort_merge_passes', 'Innodb_row_lock_waits', 'Innodb_row_lock_time',
  'Bytes_received', 'Bytes_sent', 'Aborted_connects', 'Connections', 'Table_open_cache_misses',
];
const GAUGES = ['Uptime', 'Threads_connected', 'Threads_running', 'Max_used_connections', 'Innodb_buffer_pool_pages_free', 'Innodb_buffer_pool_pages_total'];
const VARIABLES = [
  'max_connections', 'innodb_buffer_pool_size', 'tmp_table_size', 'max_heap_table_size', 'slow_query_log', 'long_query_time',
  'performance_schema', 'table_open_cache', 'innodb_log_file_size', 'innodb_redo_log_capacity', 'innodb_flush_log_at_trx_commit',
  'sync_binlog', 'log_bin', 'binlog_expire_logs_seconds', 'expire_logs_days', 'innodb_file_per_table', 'version',
];

const num = value => (value == null || value === '' ? null : Number(value));
// Session housekeeping and reads of the server's own catalogs (KUA's samples among them) are not
// the application's workload. Filtered in SQL so they do not take places in the top MAX_DIGESTS.
const HOUSEKEEPING = ['SHOW %', 'SET %', 'ROLLBACK%', 'COMMIT%', 'START TRANSACTION%', 'BEGIN%', 'SELECT @@%', 'SELECT `VERSION`%', 'SELECT VERSION%', '%information_schema%', '%performance_schema%'];
const notHousekeeping = HOUSEKEEPING.map(() => 'DIGEST_TEXT NOT LIKE ?').join(' AND ');
const notSystem = `NOT IN (${SYSTEM_SCHEMAS.map(() => '?').join(', ')})`;

/** One sample, read with the read user's level-1 session. */
async function readWorkloadSample(session) {
  return session(async (query, server) => {
    const names = [...COUNTERS, ...GAUGES, ...VARIABLES].map(name => `'${name}'`).join(', ');
    const status = {};
    for (const row of await query(`SHOW GLOBAL STATUS WHERE Variable_name IN (${names})`)) status[String(row.Variable_name).toLowerCase()] = row.Value;
    const variables = {};
    for (const row of await query(`SHOW GLOBAL VARIABLES WHERE Variable_name IN (${names})`)) variables[String(row.Variable_name).toLowerCase()] = row.Value;
    let digests = [];
    let digestsReason = null;
    if (['off', '0'].includes(String(variables.performance_schema ?? '').toLowerCase())) digestsReason = 'performance_schema_off';
    else {
      try {
        digests = (await query(`SELECT DIGEST AS digest, SCHEMA_NAME AS schemaName, DIGEST_TEXT AS text, COUNT_STAR AS calls,
            SUM_TIMER_WAIT AS totalPs, SUM_ROWS_EXAMINED AS rowsExamined, SUM_ROWS_SENT AS rowsSent,
            SUM_NO_INDEX_USED AS noIndex, SUM_CREATED_TMP_DISK_TABLES AS tmpDisk
          FROM performance_schema.events_statements_summary_by_digest
          WHERE DIGEST IS NOT NULL AND DIGEST_TEXT IS NOT NULL AND (SCHEMA_NAME IS NULL OR SCHEMA_NAME ${notSystem}) AND ${notHousekeeping}
          ORDER BY SUM_TIMER_WAIT DESC LIMIT ${MAX_DIGESTS}`, [...SYSTEM_SCHEMAS, ...HOUSEKEEPING])).map(row => ({
          digest: row.digest,
          schema: row.schemaName || null,
          text: String(row.text).slice(0, MAX_DIGEST_TEXT),
          calls: num(row.calls) || 0,
          totalPs: num(row.totalPs) || 0,
          rowsExamined: num(row.rowsExamined) || 0,
          rowsSent: num(row.rowsSent) || 0,
          noIndex: num(row.noIndex) || 0,
          tmpDisk: num(row.tmpDisk) || 0,
        }));
      } catch (error) {
        digestsReason = error.code === 'ER_TABLEACCESS_DENIED_ERROR' || error.code === 'ER_DBACCESS_DENIED_ERROR' ? 'forbidden' : 'not_supported';
      }
    }
    const tables = (await query(`SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS name, DATA_LENGTH AS dataBytes, INDEX_LENGTH AS indexBytes,
        DATA_FREE AS freeBytes, TABLE_ROWS AS rowsEstimate
      FROM information_schema.TABLES WHERE TABLE_TYPE = 'BASE TABLE' AND TABLE_SCHEMA ${notSystem}
      ORDER BY DATA_LENGTH + INDEX_LENGTH DESC LIMIT ${MAX_TABLES}`, SYSTEM_SCHEMAS)).map(row => ({
      schema: row.schemaName, name: row.name, dataBytes: num(row.dataBytes), indexBytes: num(row.indexBytes), freeBytes: num(row.freeBytes), rowsEstimate: num(row.rowsEstimate),
    }));
    return { server: { engine: server.engine, version: server.version }, status, variables, digests, digestsReason, tables };
  });
}

// The last sample of each hour.
const HOURLY = 'SELECT MAX(taken_at) FROM kua_mysql_samples WHERE profile_id = ? AND taken_at >= ? AND taken_at <= ? GROUP BY taken_at / 3600000';

/** The workload history in the APM database (migration v31). */
function createWorkloadStore(db, { now = () => Date.now() } = {}) {
  const st = {
    sample: db.prepare('INSERT OR REPLACE INTO kua_mysql_samples (profile_id, taken_at, uptime_s, status_json) VALUES (?, ?, ?, ?)'),
    digest: db.prepare(`INSERT OR REPLACE INTO kua_mysql_digests (profile_id, taken_at, digest, schema_name, digest_text, calls, total_ps, rows_examined, rows_sent, no_index, tmp_disk)
      VALUES (@profileId, @takenAt, @digest, @schema, @text, @calls, @totalPs, @rowsExamined, @rowsSent, @noIndex, @tmpDisk)`),
    table: db.prepare(`INSERT OR REPLACE INTO kua_mysql_tables (profile_id, taken_at, schema_name, table_name, data_bytes, index_bytes, free_bytes, rows_estimate)
      VALUES (@profileId, @takenAt, @schema, @name, @dataBytes, @indexBytes, @freeBytes, @rowsEstimate)`),
    samples: db.prepare('SELECT taken_at AS takenAt, uptime_s AS uptime, status_json AS json FROM kua_mysql_samples WHERE profile_id = ? AND taken_at >= ? AND taken_at <= ? ORDER BY taken_at'),
    digests: db.prepare(`SELECT taken_at AS takenAt, digest, schema_name AS schema, digest_text AS text, calls, total_ps AS totalPs, rows_examined AS rowsExamined,
        rows_sent AS rowsSent, no_index AS noIndex, tmp_disk AS tmpDisk
      FROM kua_mysql_digests WHERE profile_id = ? AND taken_at >= ? AND taken_at <= ? ORDER BY taken_at`),
    tables: db.prepare(`SELECT taken_at AS takenAt, schema_name AS schema, table_name AS name, data_bytes AS dataBytes, index_bytes AS indexBytes,
        free_bytes AS freeBytes, rows_estimate AS rowsEstimate
      FROM kua_mysql_tables WHERE profile_id = ? AND taken_at >= ? AND taken_at <= ? ORDER BY taken_at`),
    hourlySamples: db.prepare(`SELECT taken_at AS takenAt, uptime_s AS uptime, status_json AS json FROM kua_mysql_samples
      WHERE profile_id = ? AND taken_at >= ? AND taken_at <= ? AND taken_at IN (${HOURLY}) ORDER BY taken_at`),
    hourlyDigests: db.prepare(`SELECT taken_at AS takenAt, digest, schema_name AS schema, calls, total_ps AS totalPs, rows_examined AS rowsExamined, no_index AS noIndex
      FROM kua_mysql_digests WHERE profile_id = ? AND taken_at IN (${HOURLY}) ORDER BY taken_at`),
    dailyTables: db.prepare(`SELECT taken_at AS takenAt, schema_name AS schema, table_name AS name, data_bytes AS dataBytes, index_bytes AS indexBytes
      FROM kua_mysql_tables WHERE profile_id = ? AND taken_at IN (SELECT MAX(taken_at) FROM kua_mysql_samples
        WHERE profile_id = ? AND taken_at >= ? AND taken_at <= ? GROUP BY taken_at / 86400000) ORDER BY taken_at`),
    digestText: db.prepare('SELECT digest_text AS text FROM kua_mysql_digests WHERE profile_id = ? AND digest = ? AND schema_name = ? ORDER BY taken_at DESC LIMIT 1'),
    last: db.prepare('SELECT MAX(taken_at) AS at FROM kua_mysql_samples WHERE profile_id = ?'),
    first: db.prepare('SELECT MIN(taken_at) AS at, COUNT(*) AS n FROM kua_mysql_samples WHERE profile_id = ?'),
    prune: ['kua_mysql_samples', 'kua_mysql_digests', 'kua_mysql_tables'].map(table => db.prepare(`DELETE FROM ${table} WHERE taken_at < ?`)),
    forget: ['kua_mysql_samples', 'kua_mysql_digests', 'kua_mysql_tables'].map(table => db.prepare(`DELETE FROM ${table} WHERE profile_id = ?`)),
  };
  let lastPrune = 0;

  const save = db.transaction((profileId, takenAt, sample) => {
    st.sample.run(profileId, takenAt, num(sample.status.uptime), JSON.stringify({ status: sample.status, variables: sample.variables, server: sample.server, digestsReason: sample.digestsReason }));
    for (const digest of sample.digests) st.digest.run({ profileId, takenAt, ...digest, schema: digest.schema ?? '' });
    for (const table of sample.tables) st.table.run({ profileId, takenAt, ...table });
  });

  return {
    save(profileId, sample, takenAt = now()) {
      save(profileId, takenAt, sample);
      if (takenAt - lastPrune > 60 * 60 * 1000) {
        lastPrune = takenAt;
        for (const statement of st.prune) statement.run(takenAt - RETENTION_MS);
      }
    },
    lastSampleAt: profileId => st.last.get(profileId)?.at ?? null,
    coverage(profileId) {
      const row = st.first.get(profileId);
      return { since: row?.at ?? null, samples: row?.n ?? 0 };
    },
    /**
     * What trends.js reads: one sample per hour and one set of table sizes per day, so 30 days stay
     * small. Counters are cumulative: the hours between two samples are in their difference.
     */
    trendRows(profileId, { from, to = now() }) {
      const range = [profileId, from, to];
      return {
        samples: st.hourlySamples.all(...range, ...range).map(row => ({ takenAt: row.takenAt, uptime: row.uptime, status: JSON.parse(row.json).status })),
        digests: st.hourlyDigests.all(profileId, ...range),
        tables: st.dailyTables.all(profileId, ...range),
      };
    },
    digestText: (profileId, schema, digest) => st.digestText.get(profileId, digest, schema ?? '')?.text ?? '',
    forget(profileId) { for (const statement of st.forget) statement.run(profileId); },
    read(profileId, { from, to = now() }) {
      return {
        samples: st.samples.all(profileId, from, to).map(row => ({ takenAt: row.takenAt, uptime: row.uptime, ...JSON.parse(row.json) })),
        digests: st.digests.all(profileId, from, to).map(row => ({ ...row, schema: row.schema || null })),
        tables: st.tables.all(profileId, from, to),
      };
    },
  };
}

// The increase of a cumulative counter between two samples; after a reset, the new value.
const step = (before, after) => {
  if (after == null) return 0;
  if (before == null || after < before) return after;
  return after - before;
};

/**
 * The workload over [from, to]: the counters' deltas and rates, gauges over time, and per digest
 * its calls, time and rows in the window. `restarts` counts the server restarts seen.
 */
function summarizeWorkload({ samples, digests, tables }, { counters: counterNames = COUNTERS } = {}) {
  if (samples.length < 2) {
    return { samples: samples.length, enough: false, latest: samples.at(-1) || null, series: [], digests: [], tables: latestTables(tables), counters: {}, restarts: 0 };
  }
  // PostgreSQL samples keep their own counters (lib/postgres/workload.js, #546).
  const counters = Object.fromEntries(counterNames.map(name => [name.toLowerCase(), 0]));
  const series = [];
  let restarts = 0;
  for (let index = 1; index < samples.length; index++) {
    const before = samples[index - 1];
    const after = samples[index];
    const restarted = after.uptime != null && before.uptime != null && after.uptime < before.uptime;
    if (restarted) restarts++;
    const seconds = Math.max(1, (after.takenAt - before.takenAt) / 1000);
    const point = { t: after.takenAt };
    for (const name of Object.keys(counters)) {
      const delta = restarted ? num(after.status[name]) || 0 : step(num(before.status[name]), num(after.status[name]));
      counters[name] += delta;
      if (name === 'questions') point.qps = Math.round((delta / seconds) * 100) / 100;
    }
    point.threadsConnected = num(after.status.threads_connected);
    point.threadsRunning = num(after.status.threads_running);
    series.push(point);
  }
  const seconds = Math.max(1, (samples.at(-1).takenAt - samples[0].takenAt) / 1000);

  // Per digest: sum of increases between consecutive samples where it appears.
  const byDigest = new Map();
  const previous = new Map();
  const restartAt = new Set(samples.filter((sample, index) => index && sample.uptime != null && samples[index - 1].uptime != null && sample.uptime < samples[index - 1].uptime).map(sample => sample.takenAt));
  // A digest seen for the first time is new load when the sample before it listed every digest
  // (fewer than MAX_DIGESTS); otherwise it may only have been outside the top, and is a baseline.
  const sampleTimes = samples.map(sample => sample.takenAt);
  const perSample = new Map();
  for (const row of digests) perSample.set(row.takenAt, (perSample.get(row.takenAt) || 0) + 1);
  const zero = { calls: 0, totalPs: 0, rowsExamined: 0, rowsSent: 0, noIndex: 0, tmpDisk: 0 };
  for (const row of digests) {
    const key = `${row.schema ?? ''}\u0000${row.digest}`;
    let last = previous.get(key);
    previous.set(key, row);
    if (!last) {
      const position = sampleTimes.indexOf(row.takenAt);
      const before = position > 0 ? sampleTimes[position - 1] : null;
      if (before == null || (perSample.get(before) || 0) >= MAX_DIGESTS) continue;
      last = { ...zero, takenAt: before };
    }
    const reset = restartAt.has(row.takenAt) || row.calls < last.calls;
    const delta = name => (reset ? row[name] : row[name] - last[name]);
    const total = byDigest.get(key) || { digest: row.digest, schema: row.schema, text: row.text, calls: 0, totalPs: 0, rowsExamined: 0, rowsSent: 0, noIndex: 0, tmpDisk: 0, firstSeen: last.takenAt, lastSeen: row.takenAt };
    for (const name of ['calls', 'totalPs', 'rowsExamined', 'rowsSent', 'noIndex', 'tmpDisk']) total[name] += Math.max(0, delta(name));
    total.lastSeen = row.takenAt;
    total.text = row.text;
    byDigest.set(key, total);
  }
  const totalPs = [...byDigest.values()].reduce((sum, item) => sum + item.totalPs, 0);
  const shaped = [...byDigest.values()].filter(item => item.calls > 0).map(item => ({
    digest: item.digest,
    schema: item.schema,
    text: item.text,
    calls: item.calls,
    callsPerMinute: Math.round((item.calls / (seconds / 60)) * 100) / 100,
    totalMs: Math.round(item.totalPs / 1e6) / 1000,
    avgMs: Math.round(item.totalPs / item.calls / 1e6) / 1000,
    share: totalPs ? Math.round((item.totalPs / totalPs) * 1000) / 1000 : 0,
    rowsExamined: item.rowsExamined,
    rowsSent: item.rowsSent,
    examinedPerSent: item.rowsSent ? Math.round(item.rowsExamined / item.rowsSent) : item.rowsExamined,
    noIndexCalls: item.noIndex,
    tmpDiskTables: item.tmpDisk,
  })).sort((a, b) => b.totalMs - a.totalMs);

  return {
    samples: samples.length,
    enough: true,
    from: samples[0].takenAt,
    to: samples.at(-1).takenAt,
    seconds,
    restarts,
    latest: samples.at(-1),
    counters,
    rates: { qps: Math.round(((counters.questions || 0) / seconds) * 100) / 100 },
    peak: {
      threadsConnected: Math.max(...samples.map(sample => num(sample.status.threads_connected) || 0)),
      threadsRunning: Math.max(...samples.map(sample => num(sample.status.threads_running) || 0)),
    },
    series,
    digests: shaped,
    tables: latestTables(tables),
  };
}

function latestTables(tables) {
  if (!tables.length) return [];
  const at = tables.at(-1).takenAt;
  return tables.filter(table => table.takenAt === at).map(({ takenAt, ...table }) => table);
}

module.exports = { COUNTERS, GAUGES, MAX_DIGESTS, RETENTION_MS, SAMPLE_EVERY_MS, VARIABLES, createWorkloadStore, readWorkloadSample, summarizeWorkload };
