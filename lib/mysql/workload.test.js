'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { ApmDatabase } = require('../apm/database');
const { createWorkloadStore, summarizeWorkload } = require('./workload');
const { createWorkloadSampler } = require('./workloadSampler');

const MIN = 60 * 1000;
const sampleAt = ({ uptime, questions, digestCalls, digestPs, tmp = 0, tmpDisk = 0 }) => ({
  server: { engine: 'mysql', version: '8.4.3' },
  status: { uptime: String(uptime), questions: String(questions), created_tmp_tables: String(tmp), created_tmp_disk_tables: String(tmpDisk), threads_connected: '4', threads_running: '1' },
  variables: { max_connections: '151', tmp_table_size: '16777216' },
  digests: [{ digest: 'd1', schema: 'shop', text: 'SELECT * FROM `orders` WHERE `status` = ?', calls: digestCalls, totalPs: digestPs, rowsExamined: digestCalls * 1000, rowsSent: digestCalls, noIndex: digestCalls, tmpDisk: 0 }],
  digestsReason: null,
  tables: [{ schema: 'shop', name: 'orders', dataBytes: 1000, indexBytes: 200, freeBytes: 0, rowsEstimate: 10 }],
});

async function withStore(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-workload-'));
  const database = new ApmDatabase({ filePath: path.join(dir, 'apm.sqlite3') });
  try { return await fn(createWorkloadStore(database.db)); } finally { database.close(); fs.rmSync(dir, { recursive: true, force: true }); }
}

test('deltas over the window; a restart starts the counters again, never negative', () => withStore(store => {
  const t0 = Date.UTC(2026, 11, 24, 10);
  store.save('p1', sampleAt({ uptime: 1000, questions: 5000, digestCalls: 100, digestPs: 1e12 }), t0);
  store.save('p1', sampleAt({ uptime: 1300, questions: 8000, digestCalls: 160, digestPs: 1.6e12 }), t0 + 5 * MIN);
  // The server restarted: counters begin again from zero.
  store.save('p1', sampleAt({ uptime: 60, questions: 600, digestCalls: 10, digestPs: 1e11 }), t0 + 10 * MIN);
  store.save('p2', sampleAt({ uptime: 1, questions: 1, digestCalls: 1, digestPs: 1 }), t0);
  const summary = summarizeWorkload(store.read('p1', { from: t0 - MIN, to: t0 + 11 * MIN }));
  assert.equal(summary.samples, 3);
  assert.equal(summary.restarts, 1);
  assert.equal(summary.counters.questions, 3000 + 600);
  assert.equal(summary.rates.qps, Math.round((3600 / 600) * 100) / 100);
  const [digest] = summary.digests;
  assert.equal(digest.calls, 60 + 10, 'the first sample is the baseline; after the restart, the new value');
  assert.equal(digest.examinedPerSent, 1000);
  assert.equal(digest.noIndexCalls, 70);
  assert.equal(digest.share, 1);
  assert.deepEqual(summary.tables, [{ schema: 'shop', name: 'orders', dataBytes: 1000, indexBytes: 200, freeBytes: 0, rowsEstimate: 10 }]);
  assert.deepEqual(store.coverage('p1'), { since: t0, samples: 3 });
  // A statement that appears between two samples is new load in the window.
  const fresh = sampleAt({ uptime: 1600, questions: 9000, digestCalls: 160, digestPs: 1.6e12 });
  fresh.digests.push({ digest: 'd2', schema: 'shop', text: 'SELECT ?', calls: 7, totalPs: 7e9, rowsExamined: 0, rowsSent: 7, noIndex: 0, tmpDisk: 0 });
  store.save('p3', sampleAt({ uptime: 1300, questions: 8000, digestCalls: 160, digestPs: 1.6e12 }), t0);
  store.save('p3', fresh, t0 + 5 * MIN);
  assert.equal(summarizeWorkload(store.read('p3', { from: t0, to: t0 + 5 * MIN })).digests.find(item => item.digest === 'd2').calls, 7);
  store.forget('p1');
  assert.equal(store.coverage('p1').samples, 0);
  assert.equal(store.coverage('p2').samples, 1, 'other connections keep theirs');
  assert.equal(summarizeWorkload(store.read('p2', { from: 0, to: t0 + MIN })).enough, false);
}));

test('the sampler samples connections that record, at most every 5 minutes, and keeps the last error', async () => withStore(async store => {
  let clock = Date.UTC(2026, 11, 24, 10);
  const sampled = [];
  const sampler = createWorkloadSampler({
    listTargets: async () => ['p1', 'bad'],
    resolveProfile: async id => ({ id }),
    createClient: profile => ({ session: profile.id }),
    store,
    now: () => clock,
    sample: async session => {
      sampled.push(session);
      if (session === 'bad') throw Object.assign(new Error("Access denied for user 'ro'@'x'"), { code: 'ER_ACCESS_DENIED_ERROR' });
      return sampleAt({ uptime: 1, questions: 1, digestCalls: 1, digestPs: 1 });
    },
  });
  await sampler.tick();
  await sampler.tick();
  assert.deepEqual(sampled, ['p1', 'bad', 'bad'], 'p1 waits 5 minutes; a failed one tries again');
  assert.ok(sampler.lastError('bad').message);
  assert.equal(sampler.lastError('p1'), null);
  clock += 5 * MIN;
  await sampler.tick();
  assert.equal(sampled.filter(id => id === 'p1').length, 2);
  const off = createWorkloadSampler({ listTargets: async () => ['p1'], resolveProfile: async () => ({}), createClient: () => ({}), store, active: () => false, sample: async () => assert.fail('plugin off') });
  await off.tick();
}));
