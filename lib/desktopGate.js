'use strict';
/**
 * lib/desktopGate.js
 * Actions only the KUA desktop app may take (#539): those that widen what AI agents may do on
 * this computer (the MySQL agent policy and connection, the agent access switch, KUApps changes
 * by agents) and those that hand out secrets (profile export).
 *
 * The local API has no other sign-in: any program running as the user can call it. The desktop
 * app makes a random token at each launch and gives it to the server over the fork IPC channel
 * (never in the environment, which other programs of the user can read) and to its own window
 * through the preload. Requests carry it in X-KUA-Desktop-Token. Without the desktop app (the
 * browser build, curl, an agent with a shell) these actions are refused; lowering what agents may
 * do never needs it.
 */

const crypto = require('crypto');

const HEADER = 'x-kua-desktop-token';

function createDesktopGate() {
  let token = null;
  return {
    /** The first token the desktop app sends is kept for the life of the server. */
    setToken(value) {
      if (token || typeof value !== 'string' || value.length < 32) return false;
      token = Buffer.from(value);
      return true;
    },
    available: () => Boolean(token),
    allows(req) {
      const sent = req.get?.(HEADER) ?? req.headers?.[HEADER];
      if (!token || typeof sent !== 'string') return false;
      const given = Buffer.from(sent);
      return given.length === token.length && crypto.timingSafeEqual(given, token);
    },
    /** Sends 403 DESKTOP_REQUIRED and returns false when the request lacks the token. */
    require(req, res, what) {
      if (this.allows(req)) return true;
      res.set('Cache-Control', 'no-store');
      res.status(403).json({
        error: `Only the KUA desktop app can ${what}: it widens what AI agents may do on this computer or hands out secrets. Open KUA and do it there`,
        code: 'DESKTOP_REQUIRED',
      });
      return false;
    },
  };
}

// The same readings of the keys as routes/mysql.js and lib/mysql/policy.js.
const { connectionPolicy } = require('./mysql/policy');
const { agentSchemas, maskFragments } = require('./mysql/readQuery');
const allowsDdl = keys => ['1', 'true', 'yes'].includes(String(keys.MYSQL_ALLOW_DDL || '').toLowerCase());
const CONNECTION_KEYS = ['MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_USER', 'MYSQL_PASSWORD', 'MYSQL_WRITE_USER', 'MYSQL_WRITE_PASSWORD', 'MYSQL_TLS', 'MYSQL_CA_PEM', 'MYSQL_SOCKET', 'MYSQL_DATABASE', 'DB_ENGINE',
  'DB_TRANSPORT', 'DB_SSH_HOST', 'DB_SSH_PORT', 'DB_SSH_USER', 'DB_SSH_PASSWORD', 'DB_SSH_PRIVATE_KEY', 'DB_SSH_PASSPHRASE', 'DB_SSH_HOST_KEY',
  'DB_PROXY_HOST', 'DB_PROXY_PORT', 'DB_PROXY_USER', 'DB_PROXY_PASSWORD'];

/**
 * What a profile change widens for AI agents on a MySQL connection: [] when nothing. `before` is
 * the stored keys (null for a new profile), `sent` the keys of the request (merged over them).
 * Any profile counts, whatever its provider: the MySQL routes read the keys of any profile.
 */
function mysqlWidening(before, sent) {
  const old = before || {};
  const next = { ...old, ...sent };
  const was = connectionPolicy(old);
  const now = connectionPolicy(next);
  const reasons = [];
  // Some keychains (Windows) compare names without case: mysql_ai_level could replace MYSQL_AI_LEVEL.
  if (Object.keys(sent).some(key => key !== key.toUpperCase() && key.toUpperCase().startsWith('MYSQL_'))) reasons.push('key name case');
  if (now.level > was.level) reasons.push('agent level');
  if (now.level === 0) return reasons;
  if (allowsDdl(next) && !allowsDdl(old)) reasons.push('DDL in production');
  if (before && was.production && !now.production) reasons.push('environment');
  const oldSchemas = agentSchemas(old.MYSQL_AGENT_SCHEMAS);
  const newSchemas = agentSchemas(next.MYSQL_AGENT_SCHEMAS);
  if (before && oldSchemas && (!newSchemas || newSchemas.some(schema => !oldSchemas.includes(schema)))) reasons.push('agent schemas');
  const newMasks = maskFragments(next.MYSQL_MASK_COLUMNS);
  if (maskFragments(old.MYSQL_MASK_COLUMNS).some(mask => !newMasks.includes(mask))) reasons.push('masked columns');
  if (before && CONNECTION_KEYS.some(key => key in sent && String(sent[key] ?? '') !== String(old[key] ?? ''))) reasons.push('connection');
  return reasons;
}

// Docker hosts (#198): what AI agents may do on a host, from least to most.
const DOCKER_AI_RANK = { off: 0, inventory: 1, logs: 2, actions: 3 };
const dockerRank = keys => DOCKER_AI_RANK[keys?.DOCKER_AI_ACCESS] ?? DOCKER_AI_RANK.inventory;

/** What a profile change widens for AI agents on a Docker host: [] when nothing. */
function dockerWidening(before, sent) {
  const reasons = [];
  if (Object.keys(sent).some(key => key !== key.toUpperCase() && key.toUpperCase() === 'DOCKER_AI_ACCESS')) reasons.push('key name case');
  if (dockerRank({ ...(before || {}), ...sent }) > dockerRank(before || {})) reasons.push('Docker agent access');
  return reasons;
}

// The server's gate: server.js gives it the token, the routes ask it.
const desktopGate = createDesktopGate();

/**
 * For every route that writes profile keys (the profile form, .env import, secret imports): refuses
 * with 403 DESKTOP_REQUIRED a change that widens what agents may do on MySQL. False when refused.
 */
function guardMysqlPolicy(req, res, before, keys, gate = desktopGate) {
  const widened = mysqlWidening(before, keys || {});
  const docker = dockerWidening(before, keys || {});
  if (!widened.length && !docker.length) return true;
  if (!widened.length) return gate.require(req, res, `widen what AI agents may read of a Docker host (${docker.join(', ')})`);
  return gate.require(req, res, `widen what AI agents may do on a MySQL connection (${[...widened, ...docker].join(', ')})`);
}

module.exports = { HEADER, createDesktopGate, desktopGate, dockerWidening, guardMysqlPolicy, mysqlWidening };
