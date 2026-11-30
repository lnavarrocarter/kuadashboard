'use strict';

// CI helper for the native host agent (#376). Reads the agent's queue.json on
// stdin and checks the newest buffered batch:
//   node scripts/agent-queue-status.js <integration> <status> [metric ...]
// exits 0 when that batch reports the integration with that coverage status and
// contains every listed metric; `--print` prints the statuses and metric names.

let input = '';
process.stdin.on('data', chunk => { input += chunk; });
process.stdin.on('end', () => {
  const args = process.argv.slice(2);
  let batches = [];
  try { batches = JSON.parse(input.replace(/^﻿/, '')).batches || []; } catch { /* reported below */ }
  const latest = batches.at(-1)?.payload?.resourceMetrics?.[0]?.scopeMetrics?.[0]?.metrics || [];
  const statuses = {};
  for (const metric of latest.filter(item => item.name === 'kua.integration.status')) {
    for (const point of metric.gauge?.dataPoints || []) {
      const attrs = Object.fromEntries((point.attributes || []).map(a => [a.key, a.value?.stringValue]));
      statuses[attrs['kua.integration']] = attrs.status;
    }
  }
  const names = new Set(latest.map(item => item.name));
  if (args[0] === '--print') {
    console.log(JSON.stringify({ batches: batches.length, statuses, metrics: [...names].sort() }));
    return;
  }
  const [integration, status, ...metrics] = args;
  const ok = statuses[integration] === status && metrics.every(name => names.has(name));
  process.exitCode = ok ? 0 : 1;
});
