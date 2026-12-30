'use strict';
/**
 * lib/mysql/trends.js
 * What changed in the recorded workload of a MySQL / MariaDB server (#541, stage 2). Plain,
 * explainable statistics on this computer, with no model and nothing sent anywhere:
 *
 *   load        queries per second of each hour against the median of the same hour of the week
 *               (or of the day, until there are three weeks of it); hours far above it are spikes
 *   regressions statements whose average time in the last 24 h is at least twice what that hour
 *               usually takes, and above the 95th percentile of their own history
 *   planChanges statements that began to scan without an index, or to read ten times the rows per
 *               call. KUA keeps no literals, so it cannot EXPLAIN them: it sees the effect.
 *   growth      a straight line through each table's daily size, projected 30 and 90 days
 *   quietHour   the hour of the day with the least load among those KUA has seen three times
 *
 * The rows come from createWorkloadStore(...).trendRows: one sample per hour and one table size per day.
 */

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const RECENT_MS = DAY_MS;
const MAX_LOAD_GAP_MS = 1.5 * HOUR_MS;
// KUA samples only while open: a step over a long pause mixes too many hours to say anything.
const MAX_DIGEST_GAP_MS = 6 * HOUR_MS;
const MIN_DAYS = 3;
const MIN_GROWTH_DAYS = 7;
const MIN_FIT = 0.6;
const MIB = 1024 * 1024;
const MAX_ITEMS = 20;

const num = value => (value == null || value === '' ? null : Number(value));
const round = (value, places = 2) => Math.round(value * 10 ** places) / 10 ** places;
const dayOf = at => Math.floor(at / DAY_MS);

function percentile(values, share) {
  const sorted = [...values].sort((a, b) => a - b);
  const position = (sorted.length - 1) * share;
  const low = Math.floor(position);
  return sorted[low] + ((sorted[low + 1] ?? sorted[low]) - sorted[low]) * (position - low);
}
const median = values => percentile(values, 0.5);

/** The server started again between two samples when it has been up for less than the time between them. */
const restarted = (uptime, elapsedMs) => uptime != null && uptime * 1000 < elapsedMs - 1000;

function push(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value); else map.set(key, [value]);
}

function loadSteps(samples) {
  const steps = [];
  for (let index = 1; index < samples.length; index++) {
    const before = samples[index - 1];
    const after = samples[index];
    const elapsed = after.takenAt - before.takenAt;
    const now = num(after.status.questions);
    const then = num(before.status.questions);
    if (elapsed <= 0 || elapsed > MAX_LOAD_GAP_MS || now == null || then == null || restarted(after.uptime, elapsed) || now < then) continue;
    const middle = new Date(before.takenAt + elapsed / 2);
    steps.push({ at: after.takenAt, hour: middle.getHours(), slot: middle.getDay() * 24 + middle.getHours(), qps: (now - then) / (elapsed / 1000) });
  }
  return steps;
}

function loadTrends(samples, recentFrom) {
  const steps = loadSteps(samples);
  const bySlot = new Map();
  const byHour = new Map();
  for (const step of steps) {
    if (step.at > recentFrom) continue;
    push(bySlot, step.slot, step.qps);
    push(byHour, step.hour, step.qps);
  }
  const spikes = [];
  for (const step of steps) {
    if (step.at <= recentFrom) continue;
    const week = bySlot.get(step.slot);
    const basis = week?.length >= 3 ? 'week' : 'day';
    const usual = basis === 'week' ? week : byHour.get(step.hour);
    if (!usual || usual.length < 3) continue;
    const expected = median(usual);
    const spread = 1.4826 * median(usual.map(value => Math.abs(value - expected)));
    if (step.qps >= 3 * expected && step.qps >= expected + 5 * spread && step.qps - expected >= 5) {
      spikes.push({ at: step.at, qps: round(step.qps), expectedQps: round(expected), basis });
    }
  }
  const allByHour = new Map();
  for (const step of steps) push(allByHour, step.hour, step.qps);
  const seen = [...allByHour].filter(([, values]) => values.length >= 3).map(([hour, values]) => ({ hour, qps: round(median(values)) }));
  const quiet = [...seen].sort((a, b) => a.qps - b.qps || a.hour - b.hour)[0];
  return {
    spikes: spikes.sort((a, b) => b.qps - a.qps).slice(0, MAX_ITEMS),
    // With only a few hours seen, "the quietest" would only say when KUA was open.
    quietHour: seen.length >= 6 ? { ...quiet, hoursObserved: seen.length } : null,
  };
}

function digestSteps(digests, uptimes) {
  const byDigest = new Map();
  for (const row of digests) push(byDigest, `${row.schema ?? ''}\u0000${row.digest}`, row);
  const series = [];
  for (const rows of byDigest.values()) {
    const steps = [];
    for (let index = 1; index < rows.length; index++) {
      const before = rows[index - 1];
      const after = rows[index];
      const elapsed = after.takenAt - before.takenAt;
      if (elapsed <= 0 || elapsed > MAX_DIGEST_GAP_MS) continue;
      const reset = restarted(uptimes.get(after.takenAt), elapsed) || after.calls < before.calls;
      const delta = name => Math.max(0, reset ? after[name] : after[name] - before[name]);
      const calls = delta('calls');
      if (!calls) continue;
      steps.push({ at: after.takenAt, hour: new Date(before.takenAt + elapsed / 2).getHours(), calls, ms: delta('totalPs') / 1e9, examined: delta('rowsExamined'), noIndex: delta('noIndex') });
    }
    if (steps.length) series.push({ digest: rows[0].digest, schema: rows[0].schema || null, steps });
  }
  return series;
}

const total = (steps, name) => steps.reduce((sum, step) => sum + step[name], 0);

function digestTrends(series, recentFrom) {
  const recentMs = series.reduce((sum, item) => sum + total(item.steps.filter(step => step.at > recentFrom), 'ms'), 0);
  const regressions = [];
  const planChanges = [];
  for (const { digest, schema, steps } of series) {
    const recent = steps.filter(step => step.at > recentFrom);
    const history = steps.filter(step => step.at <= recentFrom);
    const calls = total(recent, 'calls');
    const solid = history.filter(step => step.calls >= 3);
    if (calls < 20 || solid.length < 12 || new Set(solid.map(step => dayOf(step.at))).size < MIN_DAYS) continue;

    const averages = solid.map(step => step.ms / step.calls);
    const usual = median(averages);
    const byHour = new Map();
    for (const step of solid) push(byHour, step.hour, step.ms / step.calls);
    // A nightly job that is slow every night is not a regression: each hour has its own usual time.
    const expected = recent.reduce((sum, step) => {
      const same = byHour.get(step.hour);
      return sum + (same?.length >= 3 ? median(same) : usual) * step.calls;
    }, 0) / calls;
    const average = total(recent, 'ms') / calls;
    const share = recentMs ? round(total(recent, 'ms') / recentMs, 3) : 0;
    if (average >= 2 * expected && average - expected >= 5 && average > percentile(averages, 0.95)) {
      regressions.push({ digest, schema, calls, usualMs: round(expected, 3), recentMs: round(average, 3), factor: expected > 0 ? round(average / expected, 1) : null, share });
    }

    const oldCalls = total(history, 'calls');
    const scansBefore = total(history, 'noIndex') / oldCalls;
    const scansNow = total(recent, 'noIndex') / calls;
    const rowsBefore = total(history, 'examined') / oldCalls;
    const rowsNow = total(recent, 'examined') / calls;
    if ((scansBefore <= 0.1 && scansNow >= 0.5 && rowsNow >= 100) || (rowsNow >= 10 * Math.max(1, rowsBefore) && rowsNow - rowsBefore >= 1000)) {
      planChanges.push({ digest, schema, calls, usualRows: Math.round(rowsBefore), recentRows: Math.round(rowsNow), noIndexShare: round(scansNow, 3), share });
    }
  }
  return {
    regressions: regressions.sort((a, b) => b.share - a.share || b.recentMs - a.recentMs).slice(0, MAX_ITEMS),
    planChanges: planChanges.sort((a, b) => b.share - a.share || b.recentRows - a.recentRows).slice(0, MAX_ITEMS),
  };
}

/** The least-squares line through [day, bytes] points: bytes a day and how well it fits (0–1). */
function line(points) {
  const n = points.length;
  const meanX = points.reduce((sum, [x]) => sum + x, 0) / n;
  const meanY = points.reduce((sum, [, y]) => sum + y, 0) / n;
  let xx = 0; let xy = 0; let yy = 0;
  for (const [x, y] of points) { xx += (x - meanX) ** 2; xy += (x - meanX) * (y - meanY); yy += (y - meanY) ** 2; }
  return { perDay: xx ? xy / xx : 0, fit: xx && yy ? (xy * xy) / (xx * yy) : 0 };
}

function project(points) {
  if (points.length < MIN_GROWTH_DAYS) return null;
  const { perDay, fit } = line(points);
  const bytes = points.at(-1)[1];
  if (perDay < MIB || fit < MIN_FIT) return null;
  return { bytes, perDayBytes: Math.round(perDay), in30DaysBytes: Math.round(bytes + 30 * perDay), in90DaysBytes: Math.round(bytes + 90 * perDay), daysToDouble: Math.ceil(bytes / perDay) };
}

function growthTrends(tables) {
  const lastDay = tables.length ? dayOf(tables.at(-1).takenAt) : null;
  const byTable = new Map();
  const totals = new Map();
  for (const row of tables) {
    const day = dayOf(row.takenAt);
    const bytes = (row.dataBytes || 0) + (row.indexBytes || 0);
    push(byTable, `${row.schema}\u0000${row.name}`, [day, bytes]);
    totals.set(day, (totals.get(day) || 0) + bytes);
  }
  const growing = [];
  for (const [key, points] of byTable) {
    if (points.at(-1)[0] !== lastDay) continue; // Dropped or renamed since.
    const projected = project(points);
    const [schema, table] = key.split('\u0000');
    if (projected) growing.push({ schema, table, ...projected });
  }
  return { days: totals.size, tables: growing.sort((a, b) => b.perDayBytes - a.perDayBytes).slice(0, MAX_ITEMS), total: project([...totals]) };
}

/**
 * @param rows    { samples, digests, tables }, each ordered by takenAt (store.trendRows)
 * @param textOf  (schema, digest) → the statement's normalized text
 */
function buildTrends({ samples, digests, tables }, { textOf = () => '' } = {}) {
  const days = new Set(samples.map(sample => dayOf(sample.takenAt))).size;
  if (days <= MIN_DAYS) return { enough: false, days, needDays: MIN_DAYS + 1 };
  const recentFrom = samples.at(-1).takenAt - RECENT_MS;
  const { regressions, planChanges } = digestTrends(digestSteps(digests, new Map(samples.map(sample => [sample.takenAt, sample.uptime]))), recentFrom);
  const withText = item => ({ ...item, text: textOf(item.schema, item.digest) });
  return {
    enough: true, days, since: samples[0].takenAt, recentFrom,
    ...loadTrends(samples, recentFrom),
    regressions: regressions.map(withText),
    planChanges: planChanges.map(withText),
    growth: { ...growthTrends(tables), needDays: MIN_GROWTH_DAYS },
  };
}

/** Only what an agent limited to some schemas may see. The total covers every schema: left out. */
function scopeTrends(trends, schemas) {
  if (!trends?.enough || !schemas) return trends;
  const allowed = schema => schemas.includes(String(schema || '').toLowerCase());
  const digests = list => list.filter(item => !item.schema || allowed(item.schema));
  return {
    ...trends, regressions: digests(trends.regressions), planChanges: digests(trends.planChanges),
    growth: { ...trends.growth, tables: trends.growth.tables.filter(item => allowed(item.schema)), total: null },
  };
}

module.exports = { MIN_DAYS, MIN_GROWTH_DAYS, buildTrends, scopeTrends };
