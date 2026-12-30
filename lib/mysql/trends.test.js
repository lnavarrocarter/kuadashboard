'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ApmDatabase } = require('../apm/database');
const { createWorkloadStore } = require('./workload');
const { buildTrends, scopeTrends } = require('./trends');
const { evaluateAdvisor } = require('./advisor');

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const MIB = 1024 * 1024;
const START = new Date(2026, 10, 2, 0, 0).getTime();

/** A server sampled every hour for `days`: `step(hourIndex)` says what happened in that hour. */
function history(days, step, { sizes = () => [], restartAt = -1 } = {}) {
  const samples = []; const digests = []; const tables = [];
  let questions = 0; let uptime = 1e6;
  const counters = new Map();
  for (let hour = 0; hour <= days * 24; hour++) {
    const takenAt = START + hour * HOUR;
    const happened = hour ? step(hour) : { qps: 0, digests: [] };
    if (hour === restartAt) { questions = 0; uptime = 60; counters.clear(); }
    questions += happened.qps * 3600; uptime += 3600;
    samples.push({ takenAt, uptime: hour === restartAt ? 60 : uptime, status: { questions: String(questions) } });
    for (const item of happened.digests) {
      const key = `${item.schema}.${item.digest}`;
      const total = counters.get(key) || { calls: 0, totalPs: 0, rowsExamined: 0, noIndex: 0 };
      total.calls += item.calls; total.totalPs += item.calls * item.ms * 1e9; total.rowsExamined += item.calls * item.rows; total.noIndex += item.noIndex ? item.calls : 0;
      counters.set(key, total);
      digests.push({ takenAt, digest: item.digest, schema: item.schema, ...total });
    }
    if (hour % 24 === 23) for (const table of sizes(Math.floor(hour / 24))) tables.push({ takenAt, ...table });
  }
  return { samples, digests, tables };
}
const steady = { qps: 10, digests: [{ digest: 'a', schema: 'shop', calls: 100, ms: 2, rows: 1 }] };

test('a steady server has no regressions, plan changes or spikes; few days say so', () => {
  const trends = buildTrends(history(10, () => steady));
  assert.equal(trends.enough, true);
  assert.deepEqual([trends.regressions, trends.planChanges, trends.spikes], [[], [], []]);
  const short = buildTrends(history(1, () => steady));
  assert.deepEqual([short.enough, short.needDays], [false, 4]);
  assert.equal(buildTrends({ samples: [], digests: [], tables: [] }).enough, false);
});

test('a statement from 2 ms to 200 ms is a regression; one that is slow every night is not', () => {
  const days = 10;
  const trends = buildTrends(history(days, hour => ({ qps: 10, digests: [
    { digest: 'slow', schema: 'shop', calls: 100, ms: hour > (days - 1) * 24 ? 200 : 2, rows: 1 },
    { digest: 'nightly', schema: 'shop', calls: 100, ms: hour % 24 === 3 ? 900 : 2, rows: 1 },
  ] })), { textOf: (schema, digest) => `SELECT ${schema} ${digest}` });
  assert.deepEqual(trends.regressions.map(item => [item.digest, item.usualMs, item.recentMs, item.factor, item.text]), [['slow', 2, 200, 100, 'SELECT shop slow']]);
});

test('a statement that begins to scan shows as a plan change', () => {
  const trends = buildTrends(history(8, hour => ({ qps: 10, digests: [{ digest: 'p', schema: 'hr', calls: 50, ms: 2, rows: hour > 7 * 24 ? 5000 : 3, noIndex: hour > 7 * 24 }] })));
  assert.deepEqual(trends.planChanges.map(item => [item.digest, item.usualRows, item.recentRows, item.noIndexShare]), [['p', 3, 5000, 1]]);
  assert.deepEqual(scopeTrends(trends, ['shop']).planChanges, []);
  assert.equal(scopeTrends(trends, ['shop']).growth.total, null);
});

test('load: a spike is against the same hour; the quiet hour is the least loaded', () => {
  const busyAtNoon = hour => ({ qps: hour % 24 === 13 ? 500 : hour % 24 === 5 ? 1 : 20, digests: [] });
  const usual = buildTrends(history(28, busyAtNoon));
  assert.deepEqual(usual.spikes, [], 'busy every day at noon is usual');
  assert.equal(usual.quietHour.hour, new Date(START + 4.5 * HOUR).getHours());
  const spiked = buildTrends(history(28, hour => (hour === 28 * 24 - 2 ? { qps: 400, digests: [] } : busyAtNoon(hour))));
  assert.deepEqual(spiked.spikes.map(item => [item.qps, item.expectedQps, item.basis]), [[400, 20, 'week']]);
});

test('a restart does not invent load or time', () => {
  const trends = buildTrends(history(10, () => steady, { restartAt: 9 * 24 + 5 }));
  assert.deepEqual([trends.regressions, trends.spikes], [[], []]);
});

test('growth is projected from daily sizes; a dropped or flat table is not', () => {
  const trends = buildTrends(history(20, () => steady, { sizes: day => [
    { schema: 'shop', name: 'events', dataBytes: (1000 + day * 100) * MIB, indexBytes: 0 },
    { schema: 'shop', name: 'flat', dataBytes: 500 * MIB, indexBytes: 0 },
    ...(day < 15 ? [{ schema: 'shop', name: 'dropped', dataBytes: day * 100 * MIB, indexBytes: 0 }] : []),
  ] }));
  assert.deepEqual(trends.growth.tables.map(item => [item.table, item.perDayBytes / MIB, (item.in30DaysBytes - item.bytes) / MIB]), [['events', 100, 3000]]);
});

test('the store reads one sample per hour, and the advisor turns trends into findings', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-trends-'));
  const database = new ApmDatabase({ filePath: path.join(dir, 'apm.sqlite3') });
  try {
    const store = createWorkloadStore(database.db);
    const days = 6;
    let calls = 0; let totalPs = 0; let rowsExamined = 0; let noIndex = 0;
    for (let half = 0; half <= days * 48; half++) {
      const recent = half > (days - 1) * 48;
      calls += 50; totalPs += 50 * (recent ? 80 : 2) * 1e9; rowsExamined += 50 * (recent ? 9000 : 1); noIndex += recent ? 50 : 0;
      store.save('p', {
        server: { engine: 'mysql', version: '8.4.3' }, status: { uptime: String(1e6 + half * 1800), questions: String(half * 9000) }, variables: {},
        digests: [{ digest: 'd', schema: 'shop', text: 'SELECT * FROM `orders` WHERE `email` = ?', calls, totalPs, rowsExamined, rowsSent: calls, noIndex, tmpDisk: 0 }],
        tables: [{ schema: 'shop', name: 'orders', dataBytes: MIB, indexBytes: 0, freeBytes: 0, rowsEstimate: 1 }],
      }, START + half * 30 * 60 * 1000);
    }
    const rows = store.trendRows('p', { from: START, to: START + 30 * DAY });
    assert.ok(rows.samples.length <= days * 24 + 1 && rows.digests.length === rows.samples.length);
    assert.ok(rows.tables.length <= days + 1);
    assert.deepEqual(store.trendRows('other', { from: 0, to: START + 30 * DAY }), { samples: [], digests: [], tables: [] });
    const trends = buildTrends(rows, { textOf: (schema, digest) => store.digestText('p', schema, digest) });
    const none = { available: true, value: [] };
    const facts = { server: { engine: 'mysql', version: '8.4.3' }, status: { uptime: '100' }, variables: { slow_query_log: 'ON', performance_schema: 'ON' }, indexes: none, autoColumns: none, indexUsage: none, tables: { available: true, value: [{ schemaName: 'shop', tableName: 'orders', engine: 'InnoDB' }] } };
    const byId = Object.fromEntries(evaluateAdvisor({ facts, trends }).findings.map(item => [item.id, item]));
    assert.equal(byId.query_regression.severity, 'high');
    assert.equal(byId.query_regression.items[0].text, 'SELECT * FROM `orders` WHERE `email` = ?');
    assert.deepEqual(byId.plan_changed.suggestions, ['ANALYZE TABLE `shop`.`orders`']);
    assert.ok(evaluateAdvisor({ facts, trends: { enough: false, days: 2, needDays: 4 } }).sources.some(source => source.id === 'trends' && source.needDays === 4));
  } finally { database.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
