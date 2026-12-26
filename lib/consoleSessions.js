'use strict';

const { randomUUID } = require('crypto');
const localRequestGuard = require('./localRequestGuard').createLocalRequestGuard();
const contract = import('../frontend/src/shared/consoleSession.mjs');

async function resolveSession(input, { store, kubeConfig, resolveAwsConfig, resolveGcpAuth, resolveVercelAuth, readDockerHost, dockerActive } = {}) {
  const { validateSession } = await contract;
  const { session, capability } = validateSession(input);
  let authority = {};
  if (session.provider === 'kubernetes') {
    if (!kubeConfig) throw new Error('Missing Kubernetes context');
    const name = session.kubeContext || kubeConfig.getCurrentContext();
    const matches = kubeConfig.getContexts().filter(c => c.name === name);
    if (!name || matches.length !== 1) throw new Error(matches.length > 1 ? 'Ambiguous Kubernetes context' : 'Missing Kubernetes context');
    if (!kubeConfig.getClusters().some(c => c.name === matches[0].cluster)
      || !kubeConfig.getUsers().some(u => u.name === matches[0].user)) throw new Error('Invalid Kubernetes authority');
    session.kubeContext = name;
    // Snapshot the config, not the mutable global current-context selection.
    const snapshot = new kubeConfig.constructor();
    snapshot.loadFromString(kubeConfig.exportConfig());
    snapshot.setCurrentContext(name);
    authority = { kubeConfig: snapshot };
  } else if (session.provider === 'aws' && session.transport === 'ssm') {
    // SSM is a real AWS API call (StartSession/TerminateSession), not a raw socket like
    // SSH/RDP — resolve through the same generic AWS credential path every other AWS
    // route already uses, not the credential store's raw SSH/RDP secret branch below.
    resolveAwsConfig ||= require('./awsProfileResolver').resolveAwsConfig;
    authority.ssm = await resolveAwsConfig(session.profileId);
  } else if (session.provider === 'aws') {
    store ||= require('./credentialStore').getStore();
    const profiles = await store.listProfiles();
    const matches = profiles.filter(p => p.id === session.profileId && ['aws', 'generic'].includes(p.provider));
    if (matches.length !== 1) throw new Error(matches.length > 1 ? 'Ambiguous credential profile' : 'Missing credential profile');
    const keys = await store.getRawKeys(matches[0].id);
    if (session.transport === 'ssh') {
      if (!keys?.SSH_PRIVATE_KEY && !keys?.SSH_PASSWORD) throw new Error('Missing SSH credentials');
      authority.ssh = keys.SSH_PRIVATE_KEY
        ? { privateKey: keys.SSH_PRIVATE_KEY, passphrase: keys.SSH_PASSPHRASE || undefined }
        : { password: keys.SSH_PASSWORD };
    } else {
      if (!keys?.RDP_PASSWORD) throw new Error('Missing RDP credentials');
      authority.rdp = { password: keys.RDP_PASSWORD };
    }
  } else if (session.provider === 'gcp') {
    // Cloud Logging is a real GCP API call — resolve through the same generic GCP
    // credential path every routes/gcp.js endpoint already uses, mirroring the SSM branch.
    resolveGcpAuth ||= require('../routes/gcp').resolveGcpAuth;
    authority.gcp = await resolveGcpAuth(session.profileId);
  } else if (session.provider === 'docker') {
    // A shell in a container of a stored Docker host (#197). The host must exist and the plugin be on;
    // the client opens at 'start' (lib/docker/exec.js), so the ticket holds only the host id.
    if (dockerActive && !dockerActive()) throw new Error('The Docker plugin is off');
    readDockerHost ||= id => require('../routes/docker').readDockerKeys(id, store);
    await readDockerHost(session.profileId);
    authority.docker = { hostId: session.profileId };
  } else if (session.provider === 'vercel') {
    resolveVercelAuth ||= require('../routes/vercel').resolveVercelAuth;
    authority.vercel = await resolveVercelAuth(session.profileId);
  }
  return { session, capability, authority };
}

function auditSession(audit, action, session) {
  // Explicit allowlist: never log input, raw errors, transport frames, or authority.
  audit.log({
    category: 'console', action: `session.${action}`,
    resource: session.target?.instanceId || session.target?.name || session.target?.host || 'local',
    context: session.kubeContext || '',
    details: { provider: session.provider, environment: session.environment, applicationId: session.applicationId, transport: session.transport },
    level: action === 'error' ? 'error' : 'info',
  });
}

function createConsoleSessions({ audit, getKubeConfig, store, providerActive, now = Date.now } = {}) {
  const tickets = new Map();
  function prune() {
    for (const [id, item] of tickets) if (item.expires <= now()) tickets.delete(id);
  }
  return {
    async prepare(input) {
      prune();
      let resolved;
      try {
        resolved = await resolveSession(input, { store, kubeConfig: getKubeConfig?.(), dockerActive: providerActive ? () => providerActive('docker') : undefined });
      } catch (error) {
        const { sessionDescriptor } = await contract;
        auditSession(audit, 'error', sessionDescriptor(input));
        throw error;
      }
      if (tickets.size >= 256) throw new Error('Too many pending sessions');
      const ticket = randomUUID();
      tickets.set(ticket, { ...resolved, expires: now() + 30000 });
      const expiry = setTimeout(() => tickets.delete(ticket), 30000);
      expiry.unref();
      return { ticket, path: resolved.capability.path, session: resolved.session };
    },
    consume(ticket, path) {
      prune();
      const item = tickets.get(ticket);
      if (!item || item.capability.path !== path) throw new Error('Invalid session ticket');
      tickets.delete(ticket);
      return item;
    },
    attach(ws, resolved) {
      auditSession(audit, 'open', resolved.session);
      ws.on('close', () => auditSession(audit, 'close', resolved.session));
      ws.on('error', () => auditSession(audit, 'error', resolved.session));
      const send = ws.send.bind(ws);
      ws.send = (data, ...args) => {
        try {
          if (JSON.parse(data).type === 'error') auditSession(audit, 'error', resolved.session);
        } catch (_) {}
        return send(data, ...args);
      };
    },
  };
}

function mountConsoleRoutes(app, sessions) {
  app.get('/api/console/capabilities', async (_req, res) => {
    res.json((await contract).capabilityRegistry);
  });
  app.post('/api/console/sessions', async (req, res) => {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) || !localRequestGuard.allows(req)) {
      return res.status(403).json({ error: 'Local same-origin requests only' });
    }
    res.set('Cache-Control', 'no-store');
    try {
      res.json(await sessions.prepare(req.body));
    } catch (_) {
      res.status(400).json({ error: 'Invalid console context or credentials' });
    }
  });
}

function admitConsoleUpgrade(sessions, request, socket) {
  if (!localRequestGuard.admitUpgrade(request, socket)) return null;
  try {
    const { pathname, searchParams } = new URL(request.url, 'http://localhost');
    request.consoleSession = sessions.consume(searchParams.get('ticket'), pathname);
    return pathname;
  } catch (_) {
    socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
    return null;
  }
}

module.exports = { resolveSession, createConsoleSessions, auditSession, mountConsoleRoutes, admitConsoleUpgrade };
