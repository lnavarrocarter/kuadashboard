'use strict';
/**
 * lib/databases/cloudSqlProxy.js
 * Cloud SQL through Google's Auth Proxy (#551): `cloud-sql-proxy` (v2) opens an encrypted,
 * IAM-authorized channel to an instance by its connection name (project:region:instance) and
 * listens on 127.0.0.1 at a free port; the database client connects there in plain text, since
 * the proxy encrypts the hop to Cloud SQL. No authorized network, no client certificate, no CA.
 *
 * Credentials: the GCP profile's OAuth access token, passed in the environment
 * (CSQL_PROXY_TOKEN) so it never shows in the process list. A token lasts about an hour, so a
 * proxy older than 45 minutes is restarted with a fresh token before its next use. With IAM
 * sign-in the proxy signs in for the client (--auto-iam-authn) and the client sends no password.
 *
 * Profile keys: DB_TRANSPORT=cloudsql-proxy, DB_CLOUDSQL_INSTANCE, DB_GCP_PROFILE and
 * DB_CLOUDSQL_PRIVATE_IP (true to use the instance's private IP from inside its VPC).
 * Cost: the proxy is free; the instance's own network egress is billed as usual.
 */

const { freePort, waitForPort } = require('./ssmTunnel');
const { cloudSqlToken } = require('./cloudSql');

const READY_TIMEOUT_MS = 20 * 1000;
const IDLE_CLOSE_MS = 60 * 1000;
const MAX_AGE_MS = 45 * 60 * 1000;
const CONNECTION_NAME = /^([a-z0-9.-]+:)?[a-z][a-z0-9-]{4,61}[a-z0-9]:[a-z]+-[a-z]+\d+:[a-z][a-z0-9-]{0,97}$/;

const proxyError = (message, kind) => Object.assign(new Error(message), { kind, hop: 'cloudsql-proxy' });

/** The transport of a profile from its keys (lib/databases/transport.js calls it). */
function cloudSqlProxyFromKeys(keys) {
  const instance = String(keys.DB_CLOUDSQL_INSTANCE || '').trim();
  if (!CONNECTION_NAME.test(instance)) throw proxyError('The Cloud SQL Auth Proxy needs DB_CLOUDSQL_INSTANCE, the connection name project:region:instance', 'invalid_profile');
  const profile = String(keys.DB_GCP_PROFILE || '').trim();
  if (!/^[\w:.@-]{1,200}$/.test(profile)) throw proxyError('The Cloud SQL Auth Proxy needs DB_GCP_PROFILE, the GCP profile it authorizes with', 'invalid_profile');
  return {
    kind: 'cloudsql-proxy',
    instance,
    profile,
    privateIp: ['1', 'true', 'yes', 'on'].includes(String(keys.DB_CLOUDSQL_PRIVATE_IP || '').toLowerCase()),
    // The proxy signs in as the profile's account when the connection uses GCP IAM.
    autoIam: String(keys.DB_AUTH || '').toLowerCase() === 'gcp-iam',
  };
}

/** A shared proxy for one instance: started on first use, stopped after a minute idle. */
function createCloudSqlProxyTunnel(transport, {
  token = args => cloudSqlToken(args),
  spawn = require('child_process').spawn,
  binary = 'cloud-sql-proxy',
  idleMs = IDLE_CLOSE_MS,
  readyMs = READY_TIMEOUT_MS,
  maxAgeMs = MAX_AGE_MS,
  now = Date.now,
  onClose = () => {},
} = {}) {
  let listening = null;
  let child = null;
  let startedAt = 0;
  let users = 0;
  let idleTimer = null;

  function stop() {
    clearTimeout(idleTimer);
    const current = child;
    child = null;
    listening = null;
    if (current) { try { current.kill(); } catch { /* already gone */ } }
  }
  function close() { stop(); onClose(); }

  const scheduleIdle = () => {
    clearTimeout(idleTimer);
    if (users === 0) { idleTimer = setTimeout(close, idleMs); idleTimer.unref?.(); }
  };

  async function start() {
    const accessToken = await token({ iam: { provider: 'gcp', profile: transport.profile } });
    const port = await freePort();
    const args = [transport.instance, '--address', '127.0.0.1', '--port', String(port), ...(transport.privateIp ? ['--private-ip'] : []), ...(transport.autoIam ? ['--auto-iam-authn'] : [])];
    const process_ = spawn(binary, args, { env: { ...process.env, CSQL_PROXY_TOKEN: accessToken }, stdio: ['ignore', 'pipe', 'pipe'] });
    child = process_;
    startedAt = now();
    let dead = null;
    let lastLine = '';
    process_.on('error', error => { dead = error; });
    process_.on('exit', code => { dead ||= new Error(`cloud-sql-proxy exited (${code})`); if (child === process_) close(); });
    // The proxy's last line says why it stopped; it names the instance, never the token.
    process_.stderr?.on('data', chunk => { lastLine = String(chunk).trim().split('\n').pop().slice(0, 300); });
    process_.stdout?.resume();
    const ready = await waitForPort(port, { deadline: Date.now() + readyMs, isDead: () => Boolean(dead) });
    if (!ready) {
      const reason = dead;
      close();
      if (reason?.code === 'ENOENT') throw proxyError('The Cloud SQL Auth Proxy (cloud-sql-proxy v2) is not installed on this computer: KUA → Settings → System tools links to it', 'unsupported');
      if (/403|NOT_AUTHORIZED|permission/i.test(lastLine)) throw proxyError(`The GCP profile may not connect to ${transport.instance}: it needs roles/cloudsql.client (${lastLine})`, 'forbidden');
      if (reason) throw proxyError(`The Cloud SQL Auth Proxy stopped: ${lastLine || reason.message}`, 'unreachable');
      throw proxyError(`The Cloud SQL Auth Proxy did not open in ${Math.round(readyMs / 1000)} s`, 'timeout');
    }
    return { host: '127.0.0.1', port };
  }

  async function acquire() {
    users++;
    clearTimeout(idleTimer);
    try {
      // A proxy started with a token about to expire is restarted while no session uses it.
      if (listening && users === 1 && now() - startedAt > maxAgeMs) stop();
      listening ||= start().catch(error => { listening = null; throw error; });
      return await listening;
    } catch (error) {
      users = Math.max(0, users - 1);
      throw error;
    }
  }

  function release() {
    users = Math.max(0, users - 1);
    scheduleIdle();
  }

  return { acquire, release, close, get open() { return Boolean(child); } };
}

module.exports = { MAX_AGE_MS, cloudSqlProxyFromKeys, createCloudSqlProxyTunnel };
