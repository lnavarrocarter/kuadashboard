'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateMssqlAdvisor } = require('./advisor');
const { MSSQL_COUNTERS, countersOf } = require('./workload');
const { summarizeWorkload } = require('../mysql/workload');

const json = names => JSON.stringify(names.map(n => ({ n })));
const index = (name, columns, extra = {}) => ({ schema: 'sales', table: 'orders', index: name, indexId: 2, kind: 'NONCLUSTERED', unique: false, primary: false, constraint: false, filtered: false, disabled: false, columns: json(columns), included: 0, sizeBytes: 8192, reads: 5, writes: 5, ...extra });
const ok = value => ({ available: true, value });

function facts(overrides = {}) {
  return {
    server: { engine: 'mssql', version: '16.0.1', edition: 'Standard', flavor: 'sqlserver' },
    database: { name: 'shop', autoShrink: false, autoClose: false, recovery: 'FULL', pageVerify: 'CHECKSUM', autoCreateStats: true, autoUpdateStats: true, logReuseWait: 'NOTHING', uptime: 30 * 86400, connections: 10, maxConnections: 32767 },
    queryStore: ok('READ_WRITE'),
    log: ok({ usedPercent: 10, sizeBytes: 1e8 }),
    sa: ok({ name: 'sa', disabled: true }),
    indexes: ok([index('PK_orders', ['id'], { kind: 'CLUSTERED', primary: true, unique: true, indexId: 1 })]),
    tables: ok([{ schema: 'sales', table: 'orders', rowsEstimate: 100, hasPrimary: 1, heap: 0 }]),
    missing: ok([]), fragmentation: ok([]), statistics: ok([]), identities: ok([]),
    ...overrides,
  };
}

test('a healthy database has no findings', () => {
  const report = evaluateMssqlAdvisor({ facts: facts() });
  assert.deepEqual(report.findings, []);
  for (const id of ['redundant_index', 'mssql_unused_index', 'mssql_missing_index', 'mssql_fragmented_index', 'mssql_no_primary_key', 'mssql_stale_statistics', 'mssql_identity_near_max', 'mssql_auto_shrink', 'mssql_auto_close', 'mssql_page_verify', 'mssql_query_store_off', 'mssql_log_full', 'mssql_sa_enabled']) {
    assert.ok(report.passed.includes(id), id);
  }
  assert.deepEqual(report.sources, [{ id: 'workload', reason: 'not_recorded' }]);
});

test('indexes: redundant and unused nonclustered ones, never keys, INCLUDE or filtered ones; missing ones with their CREATE', () => {
  const report = evaluateMssqlAdvisor({ facts: facts({
    indexes: ok([
      index('PK_orders', ['id'], { kind: 'CLUSTERED', primary: true, unique: true }),
      index('IX_customer', ['customer_id']),
      index('IX_customer_date', ['customer_id', 'at']),
      index('IX_customer_inc', ['customer_id'], { included: 2 }),
      index('IX_status', ['status'], { reads: 0, writes: 900 }),
      index('UQ_code', ['code'], { unique: true, constraint: true, reads: 0 }),
    ]),
    missing: ok([{ schema: 'sales', table: 'orders', equality: '[status]', inequality: '[at]', included: '[total]', seeks: 5000, cost: 3, impact: 95, gain: 14250 }]),
  }) });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual(byId.redundant_index.items.map(item => item.index), ['IX_customer']);
  assert.equal(byId.redundant_index.suggestions[0], 'DROP INDEX [IX_customer] ON [sales].[orders]');
  assert.deepEqual(byId.mssql_unused_index.items.map(item => item.index), ['IX_status']);
  assert.equal(byId.mssql_missing_index.suggestions[0], 'CREATE INDEX [IX_orders_status_at] ON [sales].[orders] ([status], [at]) INCLUDE ([total])');
});

test('usage counted for less than a week is not judged', () => {
  const report = evaluateMssqlAdvisor({ facts: facts({ database: { ...facts().database, uptime: 3600 } }) });
  assert.ok(report.sources.some(item => item.id === 'unused_index' && item.reason === 'uptime_short'));
});

test('configuration: auto shrink and close, page verify, sa, query store, a full log waiting for a backup', () => {
  const report = evaluateMssqlAdvisor({ production: true, facts: facts({
    database: { ...facts().database, autoShrink: true, autoClose: true, pageVerify: 'TORN_PAGE_DETECTION', logReuseWait: 'LOG_BACKUP' },
    sa: ok({ name: 'sa', disabled: false }),
    queryStore: ok('OFF'),
    log: ok({ usedPercent: 97, sizeBytes: 5e9 }),
  }) });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual(byId.mssql_auto_shrink.suggestions, ['ALTER DATABASE [shop] SET AUTO_SHRINK OFF']);
  assert.ok(byId.mssql_auto_close);
  assert.equal(byId.mssql_page_verify.severity, 'high');
  assert.equal(byId.mssql_sa_enabled.severity, 'high');
  assert.ok(byId.mssql_query_store_off);
  assert.equal(byId.mssql_log_full.severity, 'high');
  assert.equal(byId.mssql_log_full.params.waiting, 'LOG_BACKUP');
  // Azure SQL Database has no sa login to judge.
  const azure = evaluateMssqlAdvisor({ facts: facts({ server: { ...facts().server, flavor: 'azure-sql' }, sa: ok({ name: 'admin', disabled: false }) }) });
  assert.ok(!azure.findings.some(item => item.id === 'mssql_sa_enabled'));
});

test('tables: no primary key, stale statistics, identity near its limit; an agent sees its schemas only', () => {
  const input = facts({
    tables: ok([{ schema: 'sales', table: 'log', rowsEstimate: 5000, hasPrimary: 0, heap: 1 }, { schema: 'hr', table: 'secret', rowsEstimate: 5, hasPrimary: 0, heap: 1 }]),
    statistics: ok([{ schema: 'sales', table: 'orders', statistic: 'IX_status', rows: 10000, modified: 5000, lastUpdated: '2026-01-01T00:00:00Z' }]),
    identities: ok([{ schema: 'sales', table: 'orders', column: 'id', type: 'int', lastValue: '2000000000', increment: '1' }]),
  });
  const report = evaluateMssqlAdvisor({ facts: input, schemas: ['sales'] });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual(byId.mssql_no_primary_key.items.map(item => item.table), ['log']);
  assert.deepEqual(byId.mssql_stale_statistics.suggestions, ['UPDATE STATISTICS [sales].[orders]']);
  assert.equal(byId.mssql_identity_near_max.severity, 'high');
  assert.deepEqual(byId.mssql_identity_near_max.suggestions, ['ALTER TABLE [sales].[orders] ALTER COLUMN [id] bigint NOT NULL']);
});

test('a section the user cannot read is listed as a source, not a pass', () => {
  const report = evaluateMssqlAdvisor({ facts: facts({ missing: { available: false, reason: 'forbidden' } }) });
  assert.ok(report.sources.some(item => item.id === 'missing_index' && item.reason === 'forbidden'));
});

test('workload: counters of dm_os_performance_counters, deadlocks and spills over a window', () => {
  const rows = [
    { object: 'SQLServer:SQL Statistics', counter: 'Batch Requests/sec', instance: '', value: 100 },
    { object: 'SQLServer:Locks', counter: 'Number of Deadlocks/sec', instance: 'Object', value: 99 },
    { object: 'SQLServer:Locks', counter: 'Number of Deadlocks/sec', instance: '_Total', value: 2 },
    { object: 'SQLServer:Databases', counter: 'Transactions/sec', instance: 'other', value: 1 },
    { object: 'SQLServer:Databases', counter: 'Transactions/sec', instance: 'shop', value: 40 },
  ];
  const status = countersOf(rows, 'shop');
  assert.equal(status.questions, '100');
  assert.equal(status.deadlocks, '2');
  assert.equal(status.transactions, '40');
  assert.equal(status.full_scans, null);
  const sample = (takenAt, deadlocks, spills) => ({
    takenAt, status: { ...status, deadlocks: String(deadlocks), uptime: String(takenAt / 1000) }, variables: {}, server: {},
    digests: [{ digest: '0x1', schema: null, text: 'SELECT * FROM t WHERE a = ?', calls: takenAt / 1000, totalPs: takenAt * 1e9, rowsExamined: 0, rowsSent: 0, noIndex: 0, tmpDisk: spills }],
    tables: [],
  });
  const workload = summarizeWorkload({ samples: [1, 2, 3].map(n => ({ takenAt: n * 300000, uptime: n * 300, status: sample(n * 300000, n * 3, n).status })), digests: [1, 2, 3].flatMap(n => sample(n * 300000, 0, n).digests.map(item => ({ ...item, takenAt: n * 300000 }))), tables: [] }, { counters: MSSQL_COUNTERS });
  const report = evaluateMssqlAdvisor({ facts: facts(), workload });
  const ids = report.findings.map(item => item.id);
  assert.ok(ids.includes('mssql_deadlocks'), ids.join());
  assert.ok(ids.includes('mssql_tempdb_spills'), ids.join());
});
