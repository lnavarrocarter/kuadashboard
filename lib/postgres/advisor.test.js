'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluatePostgresAdvisor, redundantIndexes } = require('./advisor');
const { summarizeWorkload } = require('../mysql/workload');
const { POSTGRES_COUNTERS } = require('./workload');

const index = (name, columns, extra = {}) => ({ schema: 'shop', table: 'orders', index: name, columns, unique: false, primary: false, valid: true, method: 'btree', partial: false, constraint: false, sizeBytes: 8192, scans: 5, ...extra });

function facts(overrides = {}) {
  return {
    server: { engine: 'postgres', version: '17.2' },
    settings: { max_connections: '100', shared_buffers: '16384', block_size: '8192', autovacuum: 'on', log_min_duration_statement: '1000', fsync: 'on', synchronous_commit: 'on', full_page_writes: 'on', autovacuum_freeze_max_age: '200000000' },
    database: { blksHit: 0, blksRead: 0, statsSeconds: 30 * 86400, uptime: 30 * 86400, xidAge: 1000, connections: 10 },
    indexes: { available: true, value: [index('orders_pkey', ['id'], { primary: true, unique: true, constraint: true })] },
    tables: { available: true, value: [{ schema: 'shop', table: 'orders', liveRows: 100, deadRows: 0, seqScans: 0, seqRows: 0, indexScans: 10, sizeBytes: 65536, hasPrimary: true, autovacuum: 'on' }] },
    sequences: { available: true, value: [] },
    statements: { available: true, value: true },
    ...overrides,
  };
}

test('a healthy database has no findings, and every check says so', () => {
  const report = evaluatePostgresAdvisor({ facts: facts() });
  assert.deepEqual(report.findings, []);
  for (const id of ['redundant_index', 'pg_invalid_index', 'pg_unused_index', 'pg_no_primary_key', 'pg_dead_rows', 'pg_autovacuum_off', 'pg_sequence_near_max', 'pg_wraparound_risk', 'pg_connections_near_max', 'pg_slow_log_off', 'pg_stat_statements_missing']) {
    assert.ok(report.passed.includes(id), id);
  }
  assert.deepEqual(report.sources, [{ id: 'workload', reason: 'not_recorded' }]);
});

test('indexes: redundant, invalid and unused, never primary, unique, constraint or partial ones', () => {
  const list = [
    index('orders_pkey', ['id'], { primary: true, unique: true, constraint: true }),
    index('by_customer', ['customer_id']),
    index('by_customer_date', ['customer_id', 'created_at']),
    index('by_lower_email', ['lower(email)'], { scans: 0 }),
    index('only_open', ['customer_id'], { partial: true }),
    index('broken', ['status'], { valid: false }),
    index('unique_ref', ['ref'], { unique: true, constraint: true, scans: 0 }),
  ];
  assert.deepEqual(redundantIndexes(list).map(item => [item.index, item.coveredBy]), [['by_customer', 'by_customer_date']]);
  const report = evaluatePostgresAdvisor({ facts: facts({ indexes: { available: true, value: list } }) });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual(byId.redundant_index.suggestions, ['DROP INDEX CONCURRENTLY "shop"."by_customer"']);
  assert.deepEqual(byId.pg_invalid_index.suggestions, ['REINDEX INDEX CONCURRENTLY "shop"."broken"']);
  assert.deepEqual(byId.pg_unused_index.items.map(item => item.index), ['by_lower_email']);
  assert.equal(byId.pg_unused_index.params.days, 30);

  const recent = evaluatePostgresAdvisor({ facts: facts({ indexes: { available: true, value: list }, database: { ...facts().database, statsSeconds: 2 * 86400 } }) });
  assert.ok(!recent.findings.some(item => item.id === 'pg_unused_index'));
  assert.deepEqual(recent.sources.find(source => source.id === 'unused_index'), { id: 'unused_index', reason: 'stats_recent', days: 2 });
});

test('tables: no primary key, dead rows with VACUUM, autovacuum off, large sequential scans', () => {
  const tables = [
    { schema: 'shop', table: 'events', liveRows: 20000, deadRows: 30000, seqScans: 5, seqRows: 10, indexScans: 0, sizeBytes: 1e6, hasPrimary: false, autovacuum: 'off', lastVacuum: null },
    { schema: 'shop', table: 'orders', liveRows: 50000, deadRows: 10, seqScans: 2000, seqRows: 2000 * 50000, indexScans: 100, sizeBytes: 5e6, hasPrimary: true, autovacuum: 'on' },
    { schema: 'other', table: 'hidden', liveRows: 0, deadRows: 0, seqScans: 0, seqRows: 0, indexScans: 0, sizeBytes: 0, hasPrimary: false, autovacuum: 'on' },
  ];
  const report = evaluatePostgresAdvisor({ facts: facts({ tables: { available: true, value: tables } }), schemas: ['shop'] });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual(byId.pg_no_primary_key.items.map(item => item.table), ['events'], 'out of scope schemas are not reported');
  assert.equal(byId.pg_dead_rows.severity, 'high');
  assert.deepEqual(byId.pg_dead_rows.suggestions, ['VACUUM (ANALYZE) "shop"."events"']);
  assert.deepEqual(byId.pg_autovacuum_off.suggestions, ['ALTER TABLE "shop"."events" RESET (autovacuum_enabled)']);
  assert.deepEqual(byId.pg_seq_scan_table.items.map(item => [item.table, item.rowsPerScan]), [['orders', 50000]]);

  const serverOff = evaluatePostgresAdvisor({ facts: facts({ settings: { ...facts().settings, autovacuum: 'off' } }) });
  const off = serverOff.findings.find(item => item.id === 'pg_autovacuum_off');
  assert.deepEqual([off.severity, off.params.server, off.suggestions[0]], ['high', true, 'ALTER SYSTEM SET autovacuum = on']);
});

test('sequences wrap at their own maximum or sooner at the type of the column they feed', () => {
  const sequences = [
    { schema: 'shop', sequence: 'orders_id_seq', sequenceType: 'bigint', maxValue: '9223372036854775807', lastValue: '2000000000', increment: '1', table: 'orders', column: 'id', columnType: 'integer' },
    { schema: 'shop', sequence: 'big_seq', sequenceType: 'bigint', maxValue: '9223372036854775807', lastValue: '2000000000', increment: '1', table: 'big', column: 'id', columnType: 'bigint' },
    { schema: 'shop', sequence: 'small_seq', sequenceType: 'smallint', maxValue: '32767', lastValue: '25000', increment: '1', table: null, column: null, columnType: null },
    { schema: 'shop', sequence: 'unread_seq', sequenceType: 'integer', maxValue: '2147483647', lastValue: null, increment: '1' },
  ];
  const report = evaluatePostgresAdvisor({ facts: facts({ sequences: { available: true, value: sequences } }) });
  const found = report.findings.find(item => item.id === 'pg_sequence_near_max');
  assert.deepEqual(found.items.map(item => [item.sequence, item.used]), [['orders_id_seq', 0.931], ['small_seq', 0.763]]);
  assert.equal(found.severity, 'high');
  assert.deepEqual(found.suggestions, ['ALTER TABLE "shop"."orders" ALTER COLUMN "id" TYPE bigint']);
});

test('server: wraparound, connections, slow log, pg_stat_statements, durability in production, cache hits', () => {
  const report = evaluatePostgresAdvisor({
    production: true,
    facts: facts({
      settings: { ...facts().settings, log_min_duration_statement: '-1', fsync: 'off', synchronous_commit: 'off' },
      database: { ...facts().database, xidAge: 1_600_000_000, connections: 95, blksHit: 900000, blksRead: 100000 },
      statements: { available: true, value: false },
    }),
  });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual([byId.pg_wraparound_risk.severity, byId.pg_wraparound_risk.params.millions], ['high', 1600]);
  assert.deepEqual([byId.pg_connections_near_max.severity, byId.pg_connections_near_max.params.used], ['high', 95]);
  assert.ok(byId.pg_slow_log_off && byId.pg_stat_statements_missing);
  assert.deepEqual(byId.pg_durability_relaxed.items.map(item => item.variable), ['fsync', 'synchronous_commit']);
  assert.equal(byId.pg_durability_relaxed.severity, 'high');
  assert.deepEqual([byId.pg_cache_misses.params.hitPercent, byId.pg_cache_misses.params.sharedBytes], [90, 16384 * 8192]);
  assert.equal(report.findings[0].severity, 'high', 'highest severity first');
  assert.ok(!evaluatePostgresAdvisor({ facts: facts({ settings: { ...facts().settings, fsync: 'off' } }) }).findings.some(item => item.id === 'pg_durability_relaxed'), 'durability is checked in production only');
});

test('the recorded workload: heavy statements, temp files, deadlocks and restarts, with PostgreSQL counters', () => {
  const sample = (takenAt, uptime, values) => ({ takenAt, uptime, status: { uptime: String(uptime), ...values }, variables: {} });
  const samples = [
    sample(0, 1000, { questions: '100', blks_hit: '1000', blks_read: '0', temp_files: '0', deadlocks: '0' }),
    sample(300000, 1300, { questions: '400', blks_hit: '901000', blks_read: '99000', temp_files: '150', temp_bytes: '1048576', deadlocks: '2' }),
    sample(600000, 50, { questions: '10', blks_hit: '0', blks_read: '0', temp_files: '0', deadlocks: '0' }),
  ];
  const digests = [
    { takenAt: 0, digest: 'q1', schema: null, text: 'SELECT * FROM orders WHERE id = $1', calls: 0, totalPs: 0, rowsExamined: 0, rowsSent: 0, noIndex: 0, tmpDisk: 0 },
    { takenAt: 300000, digest: 'q1', schema: null, text: 'SELECT * FROM orders WHERE id = $1', calls: 100, totalPs: 5000 * 1e9, rowsExamined: 0, rowsSent: 100, noIndex: 0, tmpDisk: 40 },
  ];
  const workload = summarizeWorkload({ samples, digests, tables: [] }, { counters: POSTGRES_COUNTERS });
  assert.equal(workload.counters.questions, 310, 'counts again from the new value after the restart');
  assert.equal(workload.restarts, 1);
  const report = evaluatePostgresAdvisor({ facts: facts(), workload });
  const ids = report.findings.map(item => item.id);
  for (const id of ['heavy_query', 'pg_temp_files', 'pg_deadlocks', 'server_restarted', 'pg_cache_misses']) assert.ok(ids.includes(id), id);
  assert.equal(report.findings.find(item => item.id === 'pg_cache_misses').params.hitPercent, 90.09, 'the window, not the cumulative counters');
});
