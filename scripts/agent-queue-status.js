'use strict';

// CI helper for the native host agent (#376, #380). Reads the agent's queue.json
// on stdin and checks the newest buffered batch that reports an integration:
//   node scripts/agent-queue-status.js <integration[/instance]> <status> [metric | req:<requirement> ...]
// exits 0 when that batch reports the integration (and database instance) with
// that coverage status, contains every listed metric and every listed
// requirement; `--print` prints the statuses and metric names of each batch.
// Database integrations report only every `everySeconds`, so older batches are
// searched too.

let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  let batches = [];
  try { batches = JSON.parse(input.replace(/^﻿/, '')).batches || []; } catch { /* reported below */ }
  const summaries = batches.map(batch => {
    const metrics = batch?.payload?.resourceMetrics?.[0]?.scopeMetrics?.[0]?.metrics || [];
    const statuses = {};
    const requirements = {};
    for (const metric of metrics) {
      for (const point of metric.gauge?.dataPoints || []) {
        const attrs = Object.fromEntries((point.attributes || []).map(a => [a.key, a.value?.stringValue]));
        const key = attrs['db.instance'] ? `${attrs['kua.integration']}/${attrs['db.instance']}` : attrs['kua.integration'];
        if (metric.name === 'kua.integration.status') statuses[key] = attrs.status;
        if (metric.name === 'kua.integration.requirement') (requirements[key] ||= []).push(attrs['kua.requirement']);
      }
    }
    return { statuses, requirements, names: new Set(metrics.map(item => item.name)) };
  });
  if (args[0] === '--print') {
    for (const s of summaries) console.log(JSON.stringify({ statuses: s.statuses, requirements: s.requirements, metrics: [...s.names].sort() }));
    return;
  }
  const [integration, status, ...expected] = args;
  const latest = [...summaries].reverse().find(s => integration in s.statuses);
  const ok = Boolean(latest) && latest.statuses[integration] === status && expected.every(item => item.startsWith('req:')
    ? (latest.requirements[integration] || []).includes(item.slice(4))
    : latest.names.has(item));
  process.exitCode = ok ? 0 : 1;
});
