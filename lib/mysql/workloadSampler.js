'use strict';
/**
 * lib/mysql/workloadSampler.js
 * Samples the workload of the MySQL, PostgreSQL, Redis/Valkey and MongoDB connections that record it (MYSQL_WORKLOAD=on) every 5 minutes
 * while KUA runs (#541): nothing samples when KUA is closed. One connection at a time, each sample
 * in one short read-only session of the read user, so a slow server never piles up sessions.
 */

const { SAMPLE_EVERY_MS, readWorkloadSample } = require('./workload');
const { readPostgresWorkloadSample } = require('../postgres/workload');
const { readMssqlWorkloadSample } = require('../mssql/workload');

const { readRedisWorkloadSample } = require('../redis/workload');
const { readMongoWorkloadSample } = require('../mongo/workload');

// Each engine samples its own counters into the same store (#546; Redis, Valkey and MongoDB #603).
const SAMPLERS = { mssql: readMssqlWorkloadSample, postgres: readPostgresWorkloadSample, redis: readRedisWorkloadSample, mongo: readMongoWorkloadSample };
const sampleFor = (session, profile) => (SAMPLERS[profile?.engine] || readWorkloadSample)(session);
const { safeError } = require('./safeError');

const TICK_MS = 60 * 1000;
const FIRST_TICK_MS = 20 * 1000;

/**
 * @param listTargets   async () → [profileId] of connections that record their workload
 * @param resolveProfile  async (profileId) → profile (routes/mysql.js resolveMysqlProfile)
 * @param createClient  (profile) → MySQL client
 * @param store         createWorkloadStore(...)
 * @param active        () → the MySQL plugin is on
 */
function createWorkloadSampler({ listTargets, resolveProfile, createClient, store, active = () => true, everyMs = SAMPLE_EVERY_MS, now = () => Date.now(), sample = sampleFor }) {
  const errors = new Map();
  let timer = null;
  let running = null;

  async function sampleOne(profileId) {
    try {
      const profile = await resolveProfile(profileId);
      const taken = await sample(createClient(profile).session, profile);
      store.save(profileId, taken, now());
      errors.delete(profileId);
      return { ok: true, digestsReason: taken.digestsReason };
    } catch (error) {
      const shown = safeError(error);
      errors.set(profileId, { at: new Date(now()).toISOString(), message: shown.message, kind: shown.kind || 'failed' });
      return { ok: false, error: shown.message };
    }
  }

  async function tick() {
    if (running || !active()) return running;
    running = (async () => {
      for (const profileId of await listTargets().catch(() => [])) {
        const last = store.lastSampleAt(profileId);
        if (last != null && now() - last < everyMs - 5000) continue;
        await sampleOne(profileId);
      }
    })().finally(() => { running = null; });
    return running;
  }

  return {
    start() {
      if (timer) return;
      timer = setTimeout(function next() {
        tick().finally(() => { if (timer) timer = setTimeout(next, TICK_MS); });
      }, FIRST_TICK_MS);
      timer.unref?.();
    },
    stop() { clearTimeout(timer); timer = null; },
    tick,
    sampleNow: sampleOne,
    lastError: profileId => errors.get(profileId) || null,
  };
}

module.exports = { createWorkloadSampler };
