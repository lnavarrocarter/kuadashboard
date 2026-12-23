'use strict';
/**
 * routes/mysql.js
 * /api/cloud/mysql: MySQL / MariaDB structure and health, read-only (#531). Mounted behind the
 * MySQL plugin guard (server.js), so while the plugin is off every route answers PLUGIN_DISABLED.
 *
 *   GET /test                 X-Profile-Id → server version and engine, and the agent policy
 *   GET /overview             schemas and tables with sizes, 30 s cache, ?refresh=1 reads again
 *   GET /schemas/:schema      columns, indexes and foreign keys of one schema, 30 s cache
 *   GET /health               status, processes, lock waits and slowest digests, 10 s cache
 *
 * Profile keys (Env Manager, provider "mysql"): MYSQL_HOST, MYSQL_PORT, MYSQL_USER,
 * MYSQL_PASSWORD, MYSQL_TLS ("verify" by default, "verify-ca" or "off"), MYSQL_CA_PEM, MYSQL_AI_LEVEL (0-3)
 * and MYSQL_ENVIRONMENT. The password never leaves this module: not in answers, logs or errors.
 * None of these routes reads the rows of a user table.
 */

const express = require('express');
const { getStore } = require('../lib/credentialStore');
const { createMysqlClient } = require('../lib/mysql/client');
const { connectionPolicy } = require('../lib/mysql/policy');
const { readHealth, readOverview, readSchema } = require('../lib/mysql/structure');

const STRUCTURE_CACHE_MS = 30 * 1000;
const HEALTH_CACHE_MS = 10 * 1000;
const STATUS_BY_KIND = {
  invalid_profile: 400, invalid_schema: 400, not_found: 404, invalid_credentials: 401, forbidden: 403,
  policy: 403, tls: 502, unreachable: 502, timeout: 504, failed: 502,
};

async function resolveMysqlProfile(profileId, store = getStore()) {
  if (!profileId) throw Object.assign(new Error('X-Profile-Id header is required'), { kind: 'invalid_profile' });
  const keys = await store.getRawKeys(profileId);
  if (!keys) throw Object.assign(new Error('Credential profile not found'), { kind: 'not_found' });
  if (!keys.MYSQL_HOST || !keys.MYSQL_USER) {
    throw Object.assign(new Error('The profile needs MYSQL_HOST and MYSQL_USER'), { kind: 'invalid_profile' });
  }
  const tls = String(keys.MYSQL_TLS || 'verify').toLowerCase();
  if (!['verify', 'verify-ca', 'off'].includes(tls)) throw Object.assign(new Error('MYSQL_TLS must be "verify", "verify-ca" or "off"'), { kind: 'invalid_profile' });
  return {
    host: keys.MYSQL_HOST,
    port: keys.MYSQL_PORT ? Number(keys.MYSQL_PORT) : undefined,
    user: keys.MYSQL_USER,
    password: keys.MYSQL_PASSWORD || '',
    tls,
    ca: keys.MYSQL_CA_PEM || null,
    policy: connectionPolicy(keys),
  };
}

function createMysqlRouter({
  resolveProfile = resolveMysqlProfile,
  createClient = createMysqlClient,
  overview = readOverview,
  schema = readSchema,
  health = readHealth,
  now = () => Date.now(),
} = {}) {
  const router = express.Router();
  const cache = new Map();

  const fail = (res, error) => res.status(STATUS_BY_KIND[error.kind] || 500).json({
    error: error.message || 'MySQL request failed',
    ...(error.kind ? { code: error.kind } : {}),
  });

  // One cached read per profile and key; ?refresh=1 reads again.
  const cached = (key, ttl, read) => async (req, res) => {
    const profileId = req.get('X-Profile-Id') || '';
    const cacheKey = `${profileId}\u0000${key(req)}`;
    try {
      // The profile is read on every request, so a changed agent level shows at once.
      const profile = await resolveProfile(profileId);
      const hit = cache.get(cacheKey);
      if (hit && req.query.refresh !== '1' && now() - hit.at < ttl) return res.json({ ...hit.body, policy: profile.policy, cached: true });
      const body = { ...(await read(createClient(profile), req)), readAt: new Date(now()).toISOString() };
      cache.set(cacheKey, { at: now(), body });
      res.json({ ...body, policy: profile.policy });
    } catch (error) { fail(res, error); }
  };

  router.get('/test', async (req, res) => {
    try {
      const profile = await resolveProfile(req.get('X-Profile-Id') || '');
      res.json({ ...(await createClient(profile).testConnection()), tls: profile.tls, policy: profile.policy });
    } catch (error) { fail(res, error); }
  });

  router.get('/overview', cached(() => 'overview', STRUCTURE_CACHE_MS, client => overview(client.session)));
  router.get('/schemas/:schema', cached(req => `schema:${req.params.schema}`, STRUCTURE_CACHE_MS, (client, req) => schema(client.session, req.params.schema)));
  router.get('/health', cached(() => 'health', HEALTH_CACHE_MS, client => health(client.session)));

  return router;
}

module.exports = { createMysqlRouter, resolveMysqlProfile };
