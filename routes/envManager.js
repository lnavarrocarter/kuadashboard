'use strict';
/**
 * routes/envManager.js
 * REST API for managing cloud credential profiles.
 *
 * Base path: /api/cloud/envs
 *
 * GET    /profiles              → list all profiles (metadata + masked keys)
 * POST   /profiles              → create profile
 * GET    /profiles/:id          → get profile (masked keys)
 * PUT    /profiles/:id          → update name / category / merge keys+meta
 * DELETE /profiles/:id          → delete profile + all its keys
 * POST   /profiles/:id/export   → download as .env file
 * POST   /import                → parse a .env file and create a profile
 *
 * Security: raw key values are returned only by the export, which needs the
 * KUA desktop app (lib/desktopGate.js); every other endpoint sends masked
 * values. Raw values are consumed internally by the route adapters that call
 * store.getRawKeys(id). Raising the MySQL agent policy of a profile (level,
 * DDL, schemas, masks, connection) also needs the desktop app (#539).
 */

const express = require('express');
const { getStore } = require('../lib/credentialStore');
const auditLog     = require('../lib/auditLog');
const { providerIds } = require('../lib/providers');
const { desktopGate, guardMysqlPolicy } = require('../lib/desktopGate');
const { profileDeleted } = require('../lib/profileEvents');

const router = express.Router();

// ─── Helpers ──────────────────────────────────────────────────────────────────

function handleErr(res, err) {
  console.error('[envManager]', err.message);
  res.status(500).json({ error: err.message });
}

/** Validate that `provider` is one of the accepted values */
function validateProvider(provider) {
  // Providers with stored credentials (lib/providers.js), plus free-form generic profiles.
  return [...providerIds('cloudApi'), 'generic'].includes(provider);
}

/**
 * Sanitize profile metadata.
 * - Generic keys keep the existing { tags: string[] } shape.
 * - Reserved key "__sso" persists structured AWS SSO session info.
 */
function sanitizeMeta(meta = {}) {
  const sanitizedMeta = {};
  for (const [k, v] of Object.entries(meta || {})) {
    if (k === '__sso') {
      if (!v || typeof v !== 'object') continue;
      const startUrl  = typeof v.startUrl === 'string' ? v.startUrl.trim() : '';
      if (!startUrl) continue;
      const ssoRegion = typeof v.ssoRegion === 'string' && v.ssoRegion.trim() ? v.ssoRegion.trim() : 'us-east-1';
      const accountId = typeof v.accountId === 'string' ? v.accountId.trim() : '';
      const roleName  = typeof v.roleName === 'string' ? v.roleName.trim() : '';
      const expNum    = Number(v.expiresAt);
      const expiresAt = Number.isFinite(expNum) ? Math.max(0, Math.trunc(expNum)) : null;
      sanitizedMeta.__sso = { startUrl, ssoRegion, accountId, roleName, expiresAt };
      continue;
    }
    if (!/^[A-Z0-9_]+$/i.test(k)) continue;
    sanitizedMeta[k] = { tags: Array.isArray(v?.tags) ? v.tags.map(String) : [] };
  }
  return sanitizedMeta;
}

// ─── GET /profiles ────────────────────────────────────────────────────────────

router.get('/profiles', async (_req, res) => {
  try {
    const store    = getStore();
    const profiles = await store.listProfiles();
    res.json(profiles);
  } catch (err) { handleErr(res, err); }
});

// ─── POST /profiles ───────────────────────────────────────────────────────────

router.post('/profiles', async (req, res) => {
  try {
    const { name, provider, category, keys, meta } = req.body;
    if (!name || typeof name !== 'string' || !name.trim())
      return res.status(400).json({ error: '`name` is required' });
    if (!validateProvider(provider))
      return res.status(400).json({ error: `\`provider\` must be ${[...providerIds('cloudApi'), 'generic'].join(' | ')}` });

    // Sanitize key names: only allow alphanumeric + underscores
    const sanitizedKeys = {};
    for (const [k, v] of Object.entries(keys || {})) {
      if (!/^[A-Z0-9_]+$/i.test(k))
        return res.status(400).json({ error: `Invalid key name: ${k}` });
      if (typeof v !== 'string')
        return res.status(400).json({ error: `Key value must be a string: ${k}` });
      sanitizedKeys[k] = v;
    }

    const sanitizedMeta = sanitizeMeta(meta);
    if (!guardMysqlPolicy(req, res, null, sanitizedKeys)) return;

    const store   = getStore();
    const profile = await store.createProfile({
      name: name.trim(), provider, category: (category || '').trim(), keys: sanitizedKeys, meta: sanitizedMeta,
    });
    auditLog.log({
      category: 'envManager', action: 'Credential profile created',
      resource: name.trim(), details: { provider, category: (category || '').trim() },
    });
    res.status(201).json(profile);
  } catch (err) { handleErr(res, err); }
});

// ─── GET /profiles/:id ────────────────────────────────────────────────────────

router.get('/profiles/:id', async (req, res) => {
  try {
    const store   = getStore();
    const profile = await store.getProfile(req.params.id);
    if (!profile) return res.status(404).json({ error: 'Profile not found' });
    res.json(profile);
  } catch (err) { handleErr(res, err); }
});

// ─── PUT /profiles/:id ────────────────────────────────────────────────────────

router.put('/profiles/:id', async (req, res) => {
  try {
    const { name, category, keys, meta } = req.body;

    const sanitizedKeys = {};
    for (const [k, v] of Object.entries(keys || {})) {
      if (!/^[A-Z0-9_]+$/i.test(k))
        return res.status(400).json({ error: `Invalid key name: ${k}` });
      if (typeof v !== 'string')
        return res.status(400).json({ error: `Key value must be a string: ${k}` });
      sanitizedKeys[k] = v;
    }

    const sanitizedMeta = sanitizeMeta(meta);

    const store   = getStore();
    const before  = await store.getRawKeys(req.params.id);
    if (!before) return res.status(404).json({ error: 'Profile not found' });
    if (!guardMysqlPolicy(req, res, before, sanitizedKeys)) return;
    const updated = await store.updateProfile(req.params.id, {
      name,
      category: category !== undefined ? (category || '').trim() : undefined,
      keys: sanitizedKeys,
      meta: sanitizedMeta,
    });
    if (!updated) return res.status(404).json({ error: 'Profile not found' });
    auditLog.log({
      category: 'envManager', action: 'Credential profile updated',
      resource: req.params.id, details: { name },
    });
    res.json(updated);
  } catch (err) { handleErr(res, err); }
});

// ─── DELETE /profiles/:id ─────────────────────────────────────────────────────

router.delete('/profiles/:id', async (req, res) => {
  try {
    const store  = getStore();
    const profile = await store.getProfile(req.params.id);
    const result = await store.deleteProfile(req.params.id);
    if (!result) return res.status(404).json({ error: 'Profile not found' });
    auditLog.log({
      category: 'envManager', action: 'Credential profile deleted',
      resource: req.params.id, level: 'warning',
    });
    // What is kept apart from the vault goes with it: a database connection's requests are cancelled (#556).
    const cleanup = profileDeleted({ id: req.params.id, provider: profile?.provider || null });
    res.json({ success: true, ...(cleanup.cancelled ? { cancelledRequests: cleanup.cancelled } : {}) });
  } catch (err) { handleErr(res, err); }
});

// ─── POST /profiles/:id/export ────────────────────────────────────────────────

router.post('/profiles/:id/export', async (req, res) => {
  try {
    if (!desktopGate.require(req, res, 'export a profile with its secrets')) return;
    const store  = getStore();
    const dotenv = await store.exportEnv(req.params.id);
    if (dotenv === null) return res.status(404).json({ error: 'Profile not found' });
    res
      .set('Content-Type', 'text/plain; charset=utf-8')
      .set('Content-Disposition', `attachment; filename="kuadashboard-${req.params.id}.env"`)
      .send(dotenv);
  } catch (err) { handleErr(res, err); }
});

// ─── POST /import ─────────────────────────────────────────────────────────────
// Body: { content: string, name: string, category?: string, meta?: { KEY: { tags: string[] } } }
// Parses the .env content and creates a new profile with provider = 'generic'.

/**
 * Parse a .env file string into { key: value } pairs.
 * Supports:
 *   KEY=value
 *   KEY="quoted value"
 *   KEY='single quoted'
 *   # comment lines (ignored)
 *   Blank lines (ignored)
 */
function parseDotenv(content) {
  const result = {};
  for (const raw of content.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Z0-9_]+$/i.test(key)) continue;
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    result[key] = val;
  }
  return result;
}

router.post('/import', async (req, res) => {
  try {
    const { content, name, category, meta } = req.body;
    if (!content || typeof content !== 'string')
      return res.status(400).json({ error: '`content` (.env text) is required' });
    if (!name || typeof name !== 'string' || !name.trim())
      return res.status(400).json({ error: '`name` is required' });

    const keys = parseDotenv(content);
    if (!Object.keys(keys).length)
      return res.status(400).json({ error: 'No valid KEY=value pairs found in the provided .env content' });

    const sanitizedMeta = sanitizeMeta(meta);
    if (!guardMysqlPolicy(req, res, null, keys)) return;

    const store   = getStore();
    const profile = await store.createProfile({
      name:     name.trim(),
      provider: 'generic',
      category: (category || '').trim(),
      keys,
      meta: sanitizedMeta,
    });
    auditLog.log({
      category: 'envManager', action: 'Credential profile imported from .env',
      resource: name.trim(), details: { keys: Object.keys(keys).length },
    });
    res.status(201).json(profile);
  } catch (err) { handleErr(res, err); }
});

module.exports = router;
module.exports.validateProvider = validateProvider;
