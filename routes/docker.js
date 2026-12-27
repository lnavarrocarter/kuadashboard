'use strict';
/**
 * routes/docker.js
 * /api/cloud/docker: Docker hosts (#197) and their actions (#198). Mounted behind the Docker plugin guard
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
 * Actions (#198, lib/docker/actions.js): start, stop, restart, remove a container; cleanup of stopped
 * containers, untagged images and unused volumes.
 *   GET  /actions/preview           ?action=&container=&kinds= what it would do now (person)
 *   POST /actions/run               { action, container?, items?, confirm? } runs it now: the person,
 *                                   in the desktop app only (its token)
 *   POST /actions                   { action, container?, kinds?, reason } an AI agent's request, kept
 *                                   pending; needs the host's DOCKER_AI_ACCESS "actions"
 *   GET  /actions                   ?status= the requests (an agent: those of its host)
 *   GET  /actions/:id               one request and its outcome
 *   POST /actions/:id/approve       runs a pending request: the person, in the desktop app only
 *   POST /actions/:id/reject        closes it without running it (person)
 *
 * Log intelligence (lib/docker/logClient.js on the shared log cache): X-Profile-Id "docker:<host>"
 * or the host id; a group is a container's name.
 *   GET  /logs/containers           the host's containers, and which are cached
 *   /logs/log-cache, /logs/log-scans, /logs/log-intelligence…, /logs/log-groups/query
 *                                   the same routes as every log source (lib/logSources/cachedLogRouter.js)
 * AI agents reach them only when the host allows "logs" or "actions".
 *
 * AI agents (X-KUA-Actor: mcp) read a host within its DOCKER_AI_ACCESS, set by the person in the
 * connect dialog: "off", "inventory" (default: host, lists, configuration masked, Advisor) or
 * "logs" (also container logs and stats, which may carry data the masking by name does not catch)
 * or "actions" (also request actions, which the person approves). Each level includes the ones before.
 *
 * Profile keys: lib/docker/client.js. Passwords, keys and certificates never leave this module.
 */

const express = require('express');
const { getStore } = require('../lib/credentialStore');
const { createDockerClient, hostFromKeys } = require('../lib/docker/client');
const { detectSockets } = require('../lib/docker/detect');
const { deniedMessage } = require('../lib/docker/access');
const { readContainer, readDockerInventory, readLogs, readStats } = require('../lib/docker/inventory');
const { adviseDocker, collectDocker } = require('../lib/advisor/docker');
const { finalizeAdvisor, getPostureStore, scopeKeys } = require('../lib/advisor/posture');
const { createDockerActions } = require('../lib/docker/actions');
const { desktopGate: defaultGate } = require('../lib/desktopGate');
const { createDockerLogClient, isContainerGroup, PROFILE_PREFIX: LOG_PREFIX, REGION: LOG_REGION } = require('../lib/docker/logClient');
const { createCachedLogRouter } = require('../lib/logSources/cachedLogRouter');
const { registerLogSource } = require('../lib/logScanRunner');
const { getLogCache } = require('../lib/awsLogCache');

const CACHE_MS = 15 * 1000;
const ADVISOR_CACHE_MS = 5 * 60 * 1000;
const AI_ACCESS = ['off', 'inventory', 'logs', 'actions'];
const accessRank = access => AI_ACCESS.indexOf(access);
const aiAccessOf = keys => (AI_ACCESS.includes(keys?.DOCKER_AI_ACCESS) ? keys.DOCKER_AI_ACCESS : 'inventory');
const SECRETS = ['DOCKER_SSH_PASSWORD', 'DOCKER_SSH_PRIVATE_KEY', 'DOCKER_SSH_PASSPHRASE', 'DOCKER_TLS_KEY'];
const STATUS_BY_KIND = {
  invalid_profile: 400, invalid_request: 400, confirm_required: 400, nothing_to_do: 400, conflict: 409, changed: 409, too_many: 429, policy: 403, forbidden: 403, not_found: 404, ssh_auth: 401,
  host_key_unknown: 409, host_key_changed: 409, unreachable: 502, tls: 502, ssh_failed: 502, failed: 502, timeout: 504,
};
const isAgent = req => String(req.get('X-KUA-Actor') || '').toLowerCase() === 'mcp';
// The log routes take the cache profile ("docker:<host>"); the others the host id. Both work everywhere.
const hostIdOf = req => String(req.get('X-Profile-Id') || '').replace(/^docker:/, '');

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

/** A host from its keys; a local one left to detection takes the first socket that answers. */
async function resolveHost(keys, detect = detectSockets) {
  const host = hostFromKeys(keys);
  if (host.transport !== 'local' || host.socket) return host;
  const sockets = await detect();
  const found = sockets.find(socket => socket.state === 'ok');
  if (found) return { ...host, socket: found.socket };
  const denied = sockets.find(socket => socket.state === 'denied');
  throw Object.assign(new Error(denied
    ? deniedMessage(denied.socket, denied.access)
    : 'No Docker socket answers on this computer: start Docker Desktop, Docker Engine, Colima or Podman (podman system service), or give the socket\'s path'), { kind: denied ? 'forbidden' : 'unreachable', ...(denied?.access ? { access: denied.access } : {}) });
}

/** A client of a stored host, for the terminal (lib/docker/exec.js). */
async function openDockerHost(hostId, { store, detect = detectSockets, createClient = createDockerClient } = {}) {
  return createClient(await resolveHost(await readDockerKeys(hostId, store), detect));
}

function createDockerRouter({
  readKeys = readDockerKeys,
  listHosts = listDockerHosts,
  posture = postureStore,
  createClient = createDockerClient,
  detect = detectSockets,
  gate = defaultGate,
  actionStore,
  audit = null,
  logCache = getLogCache,
  now = () => Date.now(),
} = {}) {
  const router = express.Router();
  const cache = new Map();
  const advisorCache = new Map();

  const fail = (res, error) => res.status(STATUS_BY_KIND[error.kind] || 500).json({
    error: error.message || 'The Docker request failed',
    ...(error.kind ? { code: error.kind } : {}),
    ...(error.fingerprint ? { fingerprint: error.fingerprint } : {}),
    ...(error.access ? { access: error.access } : {}),
  });

  const hostOf = keys => resolveHost(keys, detect);

  /** The host of the request's profile; an AI agent only within the host's DOCKER_AI_ACCESS. */
  async function allowed(req, need = 'inventory') {
    const keys = await readKeys(hostIdOf(req));
    if (isAgent(req)) {
      const access = aiAccessOf(keys);
      if (accessRank(access) < accessRank(need)) {
        const what = { inventory: 'read this Docker host', logs: 'read container logs or stats on this host', actions: 'request actions on this host' }[need];
        throw Object.assign(new Error(`The user has not allowed AI agents to ${what} (they allow: ${access}). They can change it in KUA → Docker → edit the host; raising it needs the KUA desktop app.`), { kind: 'policy' });
      }
    }
    return keys;
  }

  const actions = createDockerActions({
    open: async profileId => {
      const keys = await readKeys(profileId);
      const hostName = (await listHosts().catch(() => [])).find(host => host.id === profileId)?.name || profileId;
      return { client: createClient(await hostOf(keys)), hostName };
    },
    ...(actionStore ? { store: actionStore } : {}),
    audit,
    now,
  });
  const personOnly = (req, res, what) => {
    if (!isAgent(req)) return true;
    res.status(403).json({ error: `Only the user can ${what}, in KUA → Docker`, code: 'policy' });
    return false;
  };
  const touched = profileId => { cache.delete(profileId); advisorCache.delete(profileId); };
  const kindsOf = value => String(value || '').split(',').map(kind => kind.trim()).filter(Boolean);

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

  router.get('/actions/preview', async (req, res) => {
    if (!personOnly(req, res, 'preview an action; agents request one with POST /actions')) return;
    try {
      res.json(await actions.preview({ profileId: req.get('X-Profile-Id') || '', action: String(req.query.action || ''), container: req.query.container, kinds: kindsOf(req.query.kinds) }));
    } catch (error) { fail(res, error); }
  });

  router.post('/actions/run', async (req, res) => {
    if (!personOnly(req, res, 'run an action')) return;
    if (!gate.require(req, res, 'run an action on a Docker host')) return;
    const profileId = req.get('X-Profile-Id') || '';
    try {
      const body = req.body || {};
      const plan = await actions.run({ profileId, action: String(body.action || ''), container: body.container, items: body.items, confirm: body.confirm });
      touched(profileId);
      res.json(plan);
    } catch (error) { fail(res, error); }
  });

  router.post('/actions', async (req, res) => {
    if (!isAgent(req)) return res.status(400).json({ error: 'Requests are how AI agents ask for an action; in KUA, run it from the Docker view', code: 'invalid_request' });
    const profileId = req.get('X-Profile-Id') || '';
    try {
      await allowed(req, 'actions');
      const body = req.body || {};
      res.status(201).json(await actions.propose({ profileId, action: String(body.action || ''), container: body.container, kinds: Array.isArray(body.kinds) ? body.kinds.map(String) : kindsOf(body.kinds), reason: body.reason }));
    } catch (error) { fail(res, error); }
  });

  router.get('/actions', async (req, res) => {
    try {
      const status = req.query.status ? String(req.query.status) : undefined;
      if (isAgent(req)) {
        await allowed(req, 'actions');
        return res.json({ actions: actions.list({ status, profileId: req.get('X-Profile-Id') || '' }) });
      }
      // Requests of hosts that were deleted while the server was off are cancelled here.
      const hosts = new Set((await listHosts().catch(() => null))?.map(host => host.id) || []);
      if (hosts.size) for (const plan of actions.list({ status: 'pending' })) if (!hosts.has(plan.profileId)) actions.forgetHost(plan.profileId);
      res.json({ actions: actions.list({ status, profileId: req.query.host ? String(req.query.host) : undefined }) });
    } catch (error) { fail(res, error); }
  });

  router.get('/actions/:id', async (req, res) => {
    try {
      const plan = actions.get(req.params.id);
      if (isAgent(req)) {
        if (plan.profileId !== (req.get('X-Profile-Id') || '')) throw Object.assign(new Error('There is no Docker request with that id on this host'), { kind: 'not_found' });
        await allowed(req, 'actions');
      }
      res.json(plan);
    } catch (error) { fail(res, error); }
  });

  router.post('/actions/:id/approve', async (req, res) => {
    if (!personOnly(req, res, 'approve a request')) return;
    if (!gate.require(req, res, 'approve an AI agent\'s action on a Docker host')) return;
    try {
      const plan = await actions.approve(req.params.id, { by: 'desktop' });
      touched(plan.profileId);
      res.json(plan);
    } catch (error) { fail(res, error); }
  });

  router.post('/actions/:id/reject', async (req, res) => {
    if (!personOnly(req, res, 'reject a request')) return;
    try { res.json(actions.reject(req.params.id, { by: 'ui' })); } catch (error) { fail(res, error); }
  });

  // ── Log intelligence ──

  const openHost = async hostId => createClient(await hostOf(await readKeys(hostId)));
  const logClientFor = profileId => createDockerLogClient(() => openHost(String(profileId).slice(LOG_PREFIX.length)));
  // Background scans and auto-refresh of Docker containers run on the shared runner with this client.
  registerLogSource(LOG_PREFIX, async profileId => logClientFor(profileId));

  router.get('/logs/containers', async (req, res) => {
    try {
      const hostId = hostIdOf(req);
      const inventory = await withHost(req, read => readDockerInventory(read), 'logs');
      await logCache().ready();
      const cached = new Set(logCache().summary({ profileId: `${LOG_PREFIX}${hostId}` }).groups.map(group => group.logGroup));
      const containers = (inventory.containers.items || []).map(container => ({
        name: container.name, image: container.image, state: container.state, status: container.status, compose: container.compose, cached: cached.has(container.name),
      }));
      res.json({ profileId: `${LOG_PREFIX}${hostId}`, host: inventory.server?.name || null, containers });
    } catch (error) { fail(res, error); }
  });

  router.use('/logs', async (req, res, next) => {
    if (!hostIdOf(req)) return res.status(400).json({ error: 'X-Profile-Id header is required', code: 'invalid_profile' });
    if (!isAgent(req)) return next();
    try { await allowed(req, 'logs'); next(); } catch (error) { fail(res, error); }
  }, createCachedLogRouter({
    label: 'Container',
    profileOf: req => `${LOG_PREFIX}${hostIdOf(req)}`,
    parseGroup: value => (isContainerGroup(value) ? { region: LOG_REGION, logGroup: String(value) } : null),
    groupHint: 'group is a container name',
    clientFor: logClientFor,
    syncPages: 30,
    livePages: 30,
    tag: 'docker-logs',
    cache: logCache,
  }));

  router.forget = profileId => {
    touched(profileId);
    actions.forgetHost(profileId);
    // A deleted host takes its cached container logs with it.
    try {
      const scope = { profileId: `${LOG_PREFIX}${profileId}` };
      for (const group of logCache().summary(scope).groups) logCache().disable({ ...scope, region: group.region, logGroup: group.logGroup });
    } catch { /* the cache may not be open */ }
  };
  return router;
}

module.exports = { AI_ACCESS, STATUS_BY_KIND, aiAccessOf, createDockerRouter, listDockerHosts, openDockerHost, readDockerKeys, resolveHost };
