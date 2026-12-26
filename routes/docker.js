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
 *
 * Profile keys: lib/docker/client.js. Passwords, keys and certificates never leave this module.
 */

const express = require('express');
const { getStore } = require('../lib/credentialStore');
const { createDockerClient, hostFromKeys } = require('../lib/docker/client');
const { detectSockets } = require('../lib/docker/detect');
const { readContainer, readDockerInventory, readLogs, readStats } = require('../lib/docker/inventory');

const CACHE_MS = 15 * 1000;
const SECRETS = ['DOCKER_SSH_PASSWORD', 'DOCKER_SSH_PRIVATE_KEY', 'DOCKER_SSH_PASSPHRASE', 'DOCKER_TLS_KEY'];
const STATUS_BY_KIND = {
  invalid_profile: 400, invalid_request: 400, policy: 403, forbidden: 403, not_found: 404, ssh_auth: 401,
  host_key_unknown: 409, host_key_changed: 409, unreachable: 502, tls: 502, ssh_failed: 502, failed: 502, timeout: 504,
};
const isAgent = req => String(req.get('X-KUA-Actor') || '').toLowerCase() === 'mcp';

async function readDockerKeys(profileId, store = getStore()) {
  if (!profileId) throw Object.assign(new Error('X-Profile-Id header is required'), { kind: 'invalid_profile' });
  const profile = (await store.listProfiles()).find(item => item.id === profileId);
  if (!profile || profile.provider !== 'docker') throw Object.assign(new Error('Docker host not found'), { kind: 'not_found' });
  return store.getRawKeys(profileId);
}

function createDockerRouter({
  readKeys = readDockerKeys,
  createClient = createDockerClient,
  detect = detectSockets,
  now = () => Date.now(),
} = {}) {
  const router = express.Router();
  const cache = new Map();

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

  async function withHost(req, fn) {
    const client = createClient(await hostOf(await readKeys(req.get('X-Profile-Id') || '')));
    return client.session(fn);
  }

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
    try { res.json(await withHost(req, read => readLogs(read, req.params.id, { tail: req.query.tail, since: req.query.since }))); } catch (error) { fail(res, error); }
  });

  router.get('/containers/:id/stats', async (req, res) => {
    try { res.json(await withHost(req, read => readStats(read, req.params.id))); } catch (error) { fail(res, error); }
  });

  router.forget = profileId => cache.delete(profileId);
  return router;
}

module.exports = { STATUS_BY_KIND, createDockerRouter, readDockerKeys };
