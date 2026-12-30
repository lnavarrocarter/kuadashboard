'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateAdvisor, redundantIndexes, groupIndexes } = require('./advisor');

const DAY = 24 * 60 * 60;
const index = (schemaName, tableName, indexName, columns, nonUnique = 1) => columns.map((columnName, position) => ({ schemaName, tableName, indexName, nonUnique, seq: position + 1, columnName, subPart: null, indexType: 'BTREE' }));
const facts = (extra = {}) => ({
  server: { engine: 'mysql', version: '8.4.3' },
  status: { uptime: String(30 * DAY), max_used_connections: '20' },
  variables: { max_connections: '151', performance_schema: 'ON', slow_query_log: 'ON', long_query_time: '1', innodb_file_per_table: 'ON', innodb_flush_log_at_trx_commit: '1', sync_binlog: '1', log_bin: 'ON' },
  indexes: { available: true, value: [...index('shop', 'orders', 'PRIMARY', ['id'], 0), ...index('shop', 'orders', 'by_customer', ['customer_id']), ...index('shop', 'orders', 'by_customer_date', ['customer_id', 'created']), ...index('hr', 'staff', 'PRIMARY', ['id'], 0)] },
  tables: { available: true, value: [
    { schemaName: 'shop', tableName: 'orders', engine: 'InnoDB', rowsEstimate: '1000', dataBytes: '1000', indexBytes: '10', freeBytes: '0', autoIncrement: '2000000000' },
    { schemaName: 'shop', tableName: 'logs', engine: 'InnoDB', rowsEstimate: '10', dataBytes: String(200 * 1024 * 1024), indexBytes: '0', freeBytes: String(150 * 1024 * 1024), autoIncrement: null },
    { schemaName: 'hr', tableName: 'staff', engine: 'MyISAM', rowsEstimate: '3', dataBytes: '10', indexBytes: '10', freeBytes: '0', autoIncrement: null },
  ] },
  autoColumns: { available: true, value: [{ schemaName: 'shop', tableName: 'orders', columnName: 'id', dataType: 'int', columnType: 'int' }] },
  indexUsage: { available: true, value: [{ schemaName: 'shop', tableName: 'orders', indexName: 'by_customer_date', uses: '0' }, { schemaName: 'shop', tableName: 'orders', indexName: 'PRIMARY', uses: '0' }] },
  ...extra,
});
const ids = report => report.findings.map(item => item.id);

test('structure checks: redundant and unused indexes, no primary key, fragmentation, AUTO_INCREMENT', () => {
  const report = evaluateAdvisor({ facts: facts() });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual(byId.redundant_index.items.map(item => [item.index, item.coveredBy]), [['by_customer', 'by_customer_date']]);
  assert.deepEqual(byId.redundant_index.suggestions, ['ALTER TABLE `shop`.`orders` DROP INDEX `by_customer`, ALGORITHM=INPLACE, LOCK=NONE']);
  assert.deepEqual(byId.unused_index.items.map(item => item.index), ['by_customer_date'], 'never a primary key');
  assert.deepEqual(byId.no_primary_key.items.map(item => item.table), ['logs']);
  assert.deepEqual(byId.fragmented_table.suggestions, ['OPTIMIZE TABLE `shop`.`logs`']);
  assert.equal(byId.auto_increment_near_max.severity, 'high');
  assert.deepEqual(byId.non_innodb.items.map(item => item.engine), ['MyISAM']);
  assert.ok(report.sources.some(source => source.id === 'workload' && source.reason === 'not_recorded'));
  assert.ok(!ids(report).includes('connections_near_max'));
});

test('an agent sees only the schemas it may use; a short uptime does not call an index unused', () => {
  const report = evaluateAdvisor({ facts: facts({ status: { uptime: String(2 * DAY), max_used_connections: '140' } }), schemas: ['hr'] });
  assert.ok(!JSON.stringify(report.findings).includes('orders'));
  assert.ok(report.sources.some(source => source.id === 'unused_index' && source.reason === 'uptime_short'));
  assert.equal(report.findings.find(item => item.id === 'connections_near_max').severity, 'high');
});

test('configuration: slow log, performance_schema and durability in production', () => {
  const loose = facts({ variables: { ...facts().variables, slow_query_log: 'OFF', long_query_time: '10', innodb_flush_log_at_trx_commit: '2', sync_binlog: '0', performance_schema: 'OFF' }, indexUsage: { available: false, reason: 'performance_schema_off' } });
  const report = evaluateAdvisor({ facts: loose, production: true });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual(byId.slow_log_off.suggestions, ['SET PERSIST slow_query_log = ON', 'SET PERSIST long_query_time = 1']);
  assert.deepEqual(byId.durability_relaxed.suggestions, ['SET PERSIST innodb_flush_log_at_trx_commit = 1', 'SET PERSIST sync_binlog = 1']);
  assert.ok(byId.performance_schema_off);
  assert.ok(!ids(evaluateAdvisor({ facts: loose, production: false })).includes('durability_relaxed'));
});

test('workload checks: scans without an index, temporary tables on disk, buffer pool, row locks', () => {
  const workload = {
    enough: true, restarts: 0,
    latest: { variables: { tmp_table_size: '16777216', max_heap_table_size: '16777216', innodb_buffer_pool_size: '134217728' } },
    counters: { created_tmp_tables: 1000, created_tmp_disk_tables: 400, innodb_buffer_pool_read_requests: 100000, innodb_buffer_pool_reads: 8000, innodb_row_lock_waits: 150, innodb_row_lock_time: 30000, select_full_join: 5 },
    digests: [
      { digest: 'd1', schema: 'shop', text: 'SELECT * FROM `orders` WHERE `status` = ?', calls: 500, avgMs: 40, totalMs: 20000, share: 0.6, examinedPerSent: 5000, noIndexCalls: 500, tmpDiskTables: 0 },
      { digest: 'd2', schema: 'shop', text: 'SELECT `id` FROM `orders` ORDER BY `created` DESC LIMIT ?', calls: 50, avgMs: 200, totalMs: 10000, share: 0.3, examinedPerSent: 2, noIndexCalls: 0, tmpDiskTables: 50 },
      { digest: 'd3', schema: 'hr', text: 'SELECT ?', calls: 5, avgMs: 1, totalMs: 5, share: 0.1, examinedPerSent: 1, noIndexCalls: 0, tmpDiskTables: 0 },
    ],
    tables: [{ schema: 'shop', name: 'orders', dataBytes: 300 * 1024 * 1024, indexBytes: 0 }],
  };
  const report = evaluateAdvisor({ facts: facts(), workload });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual(byId.full_scan_query.items.map(item => item.digest), ['d1']);
  assert.equal(byId.full_scan_query.severity, 'high');
  assert.deepEqual(byId.heavy_query.items.map(item => item.digest), ['d2']);
  assert.equal(byId.tmp_tables_on_disk.params.percent, 40);
  assert.equal(byId.buffer_pool_misses.params.hitPercent, 92);
  assert.equal(byId.buffer_pool_misses.severity, 'high');
  assert.match(byId.buffer_pool_misses.suggestions[0], /^SET PERSIST innodb_buffer_pool_size = \d+$/);
  assert.deepEqual(byId.row_lock_waits.params, { waits: 150, avgMs: 200 });
  assert.equal(report.findings[0].severity, 'high', 'ranked by severity');
});

test('an index that only repeats another with the same columns is redundant once', () => {
  const rows = [...index('s', 't', 'a', ['x']), ...index('s', 't', 'b', ['x'])];
  assert.deepEqual(redundantIndexes(groupIndexes(rows)).map(item => item.index), ['b']);
});

test('servers without SET PERSIST get SET GLOBAL; old statistics are analyzed', () => {
  const report = evaluateAdvisor({ facts: facts({ server: { engine: 'mariadb', version: '11.4.2-MariaDB' }, variables: { ...facts().variables, slow_query_log: 'OFF' },
    staleStatistics: { available: true, value: [{ schemaName: 'shop', tableName: 'orders', rowsEstimate: '5000', ageDays: '45' }] } }) });
  const byId = Object.fromEntries(report.findings.map(item => [item.id, item]));
  assert.deepEqual(byId.slow_log_off.suggestions, ['SET GLOBAL slow_query_log = ON']);
  assert.deepEqual(byId.stale_statistics.suggestions, ['ANALYZE TABLE `shop`.`orders`']);
});
