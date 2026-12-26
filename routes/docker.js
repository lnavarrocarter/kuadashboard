'use strict';
/**
 * routes/docker.js
 * /api/cloud/docker: Docker hosts (#197), read-only. Mounted behind the Docker plugin guard
 * (server.js), so while the plugin is off every route answers PLUGIN_DISABLED.
 *
 *   GET  /detect                    the Docker sockets of this computer and whether they answer
 *   POST /test                      { keys, profileId? } → the host's version, or why it fails
 *                                   (an unknown SSH host key comes with its fingerprint, to pin it)
 *   GET  /inventory                 X-Profile-Id → host, containers, images, volumes, networks,
 *                                   Compose projects; 15 s cache, ?refresh=1 reads again
 *   GET  /containers/:id            its configuration, environment values masked by name
 *   GET  /containers/:id/logs       ?tail=200&since=<unix s>: lines without colours or framing
 *   GET  /containers/:id/stats      one sample: CPU, memory, network, block I/O
 *   GET  /advisor                   good-practice findings (#198), 5 min cache, ?refresh=1 scans again
 *   GET  /connection                X-Profile-Id → the host's settings without secrets, to edit it (person-only)
 *   GET  /hosts                     the Docker hosts by id, name, transport and what AI agents may read
 *
 * AI agents (X-KUA-Actor: mcp) read a host within its DOCKER_AI_ACCESS, set by the person in the
 * connect dialog: "off", "inventory" (default: host, lists, configuration masked, Advisor) or
 * "logs" (also container logs and stats, which may carry data the masking by name does not catch).
 *
 * Profile keys: lib/docker/client.js. Passwords, keys and certificates never leave this module.
 */

const express = require('express');
const { getStore } = require('../lib/credentialStore');
const { createDockerClient, hostFromKeys } = require('../lib/docker/client');
const { detectSockets } = require('../lib/docker/detect');
const { readContainer, readDockerInventory, readLogs, readStats } = require('../lib/docker/inventory');
const { adviseDocker, collectDocker } = require('../lib/advisor/docker');
const { finalizeAdvisor, getPostureStore, scopeKeys } = require('../lib/advisor/posture');

const CACHE_MS = 15 * 1000;
const ADVISOR_CACHE_MS = 5 * 60 * 1000;
const AI_ACCESS = ['off', 'inventory', 'logs'];
const aiAccessOf = keys => (AI_ACCESS.includes(keys?.DOCKER_AI_ACCESS) ? keys.DOCKER_AI_ACCESS : 'inventory');
const SECRETS = ['DOCKER_SSH_PASSWORD', 'DOCKER_SSH_PRIVATE_KEY', 'DOCKER_SSH_PASSPHRASE', 'DOCKER_TLS_KEY'];
const STATUS_BY_KIND = {
  invalid_profile: 400, invalid_request: 400, policy: 403, forbidden: 403, not_found: 404, ssh_auth: 401,
  host_key_unknown: 409, host_key_changed: 409, unreachable: 502, tls: 502, ssh_failed: 502, failed: 502, timeout: 504,
};
const isAgent = req => String(req.get('X-KUA-Actor') || '').toLowerCase() === 'mcp';

async function listDockerHosts(store = getStore()) {
  const profiles = (await store.listProfiles()).filter(profile => profile.provider === 'docker');
  return Promise.all(profiles.map(async profile => {
    const keys = await store.getRawKeys(profile.id).catch(() => ({}));
    return { id: profile.id, name: profile.name, transport: String(keys?.DOCKER_TRANSPORT || 'local'), ...(keys?.DOCKER_SSH_HOST ? { host: keys.DOCKER_SSH_HOST } : {}), aiAccess: aiAccessOf(keys) };
  }));
}

function postureStore() {
  try { return getPostureStore(); } catch (error) { console.warn('[advisor] posture:', error.message); return null; }
}

async function readDockerKeys(profileId, store = getStore()) {
  if (!profileId) throw Object.assign(new Error('X-Profile-Id header is required'), { kind: 'invalid_profile' });
  const profile = (await store.listProfiles()).find(item => item.id === profileId);
  if (!profile || profile.provider !== 'docker') throw Object.assign(new Error('Docker host not found'), { kind: 'not_found' });
  return store.getRawKeys(profileId);
}

function createDockerRouter({
  readKeys = readDockerKeys,
  listHosts = listDockerHosts,
  posture = postureStore,
  createClient = createDockerClient,
  detect = detectSockets,
  now = () => Date.now(),
} = {}) {
  const router = express.Router();
  const cache = new Map();
  const advisorCache = new Map();

  const fail = (res, error) => res.status(STATUS_BY_KIND[error.kind] || 500).json({
    error: error.message || 'The Docker request failed',
    ...(error.kind ? { code: error.kind } : {}),
    ...(error.fingerprint ? { fingerprint: error.fingerprint } : {}),
  });

  /** A host from its keys; a local one left to detection takes the first socket that answers. */
  async function hostOf(keys) {
    const host = hostFromKeys(keys);
    if (host.transport !== 'local' || host.socket) return host;
    const sockets = await detect();
    const found = sockets.find(socket => socket.state === 'ok');
    if (found) return { ...host, socket: found.socket };
    const denied = sockets.find(socket => socket.state === 'denied');
    throw Object.assign(new Error(denied
      ? `KUA may not open ${denied.socket}: this user needs access to it (on Linux, the docker group), or point the host at a rootless or Podman socket`
      : 'No Docker socket answers on this computer: start Docker Desktop, Docker Engine, Colima or Podman (podman system service), or give the socket\'s path'), { kind: denied ? 'forbidden' : 'unreachable' });
  }

  /** The host of the request's profile; an AI agent only within the host's DOCKER_AI_ACCESS. */
  async function allowed(req, need = 'inventory') {
    const keys = await readKeys(req.get('X-Profile-Id') || '');
    if (isAgent(req)) {
      const access = aiAccessOf(keys);
      if (access === 'off' || (need === 'logs' && access !== 'logs')) {
        throw Object.assign(new Error(access === 'off'
          ? 'The user has not allowed AI agents to read this Docker host. They can allow it in KUA → Docker → edit the host.'
          : 'The user allows AI agents to read this host\'s inventory, but not container logs or stats. They can allow it in KUA → Docker → edit the host.'), { kind: 'policy' });
      }
    }
    return keys;
  }

  async function withHost(req, fn, need = 'inventory') {
    const client = createClient(await hostOf(await allowed(req, need)));
    return client.session(fn);
  }

  router.get('/connection', async (req, res) => {
    if (isAgent(req)) return res.status(403).json({ error: 'Only the person configures Docker hosts in KUA', code: 'forbidden' });
    try {
      const keys = await readKeys(req.get('X-Profile-Id') || '');
      const settings = Object.fromEntries(Object.entries(keys || {}).filter(([key, value]) => /^DOCKER_[A-Z_]+$/.test(key) && !SECRETS.includes(key) && typeof value === 'string'));
      res.json({ settings, secrets: SECRETS.filter(key => Boolean(keys?.[key])) });
    } catch (error) { fail(res, error); }
  });

  router.get('/hosts', async (req, res) => {
    try { res.json({ hosts: await listHosts() }); } catch (error) { fail(res, error); }
  });

  router.get('/advisor', async (req, res) => {
    const profileId = req.get('X-Profile-Id') || '';
    try {
      if (isAgent(req)) await allowed(req);
      const cached = advisorCache.get(profileId);
      const fresh = !(cached && req.query.refresh !== '1' && now() - cached.at < ADVISOR_CACHE_MS);
      const report = fresh
        ? adviseDocker(await withHost(req, read => collectDocker(read)), { scope: { profileId }, now: now() })
        : cached.report;
      if (fresh) advisorCache.set(profileId, { at: now(), report });
      res.json({ ...finalizeAdvisor(report, { scopes: scopeKeys('docker', { profileId }), store: posture(), fresh }), fromCache: !fresh });
    } catch (error) { fail(res, error); }
  });

  router.get('/detect', async (req, res) => {
    try { res.json({ sockets: await detect() }); } catch (error) { fail(res, error); }
  });

  router.post('/test', async (req, res) => {
    if (isAgent(req)) return res.status(403).json({ error: 'Only the person configures Docker hosts in KUA', code: 'forbidden' });
    const typed = Object.fromEntries(Object.entries(req.body?.keys || {}).filter(([key, value]) => /^DOCKER_[A-Z_]+$/.test(key) && typeof value === 'string'));
    try {
      let keys = typed;
      if (req.body?.profileId) {
        const stored = await readKeys(String(req.body.profileId));
        // An empty secret in the dialog keeps the stored one.
        keys = { ...stored, ...Object.fromEntries(Object.entries(typed).filter(([key, value]) => !(SECRETS.includes(key) && value === ''))) };
      }
      const host = await hostOf(keys);
      const started = now();
      const version = await createClient(host).session(read => read('version'));
      const podman = (version.Components || []).some(component => /podman/i.test(component.Name || ''));
      res.json({ ok: true, engine: podman ? 'podman' : 'docker', version: version.Version || null, apiVersion: version.ApiVersion || null, os: version.Os || null, latencyMs: now() - started, ...(host.socket && host.transport === 'local' ? { socket: host.socket } : {}) });
    } catch (error) { fail(res, error); }
  });

  router.get('/inventory', async (req, res) => {
    const profileId = req.get('X-Profile-Id') || '';
    try {
      if (isAgent(req)) await allowed(req);
      const cached = cache.get(profileId);
      if (cached && req.query.refresh !== '1' && now() - cached.at < CACHE_MS) return res.json({ ...cached.inventory, cached: true });
      const inventory = { ...(await withHost(req, read => readDockerInventory(read))), readAt: new Date(now()).toISOString() };
      cache.set(profileId, { at: now(), inventory });
      res.json(inventory);
    } catch (error) { fail(res, error); }
  });

  router.get('/containers/:id', async (req, res) => {
    try { res.json(await withHost(req, read => readContainer(read, req.params.id))); } catch (error) { fail(res, error); }
  });

  router.get('/containers/:id/logs', async (req, res) => {
    try { res.json(await withHost(req, read => readLogs(read, req.params.id, { tail: req.query.tail, since: req.query.since }), 'logs')); } catch (error) { fail(res, error); }
  });

  router.get('/containers/:id/stats', async (req, res) => {
    try { res.json(await withHost(req, read => readStats(read, req.params.id), 'logs')); } catch (error) { fail(res, error); }
  });

  router.forget = profileId => { cache.delete(profileId); advisorCache.delete(profileId); };
  return router;
}

module.exports = { AI_ACCESS, STATUS_BY_KIND, aiAccessOf, createDockerRouter, listDockerHosts, readDockerKeys };
