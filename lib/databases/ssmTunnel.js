'use strict';
/**
 * lib/databases/ssmTunnel.js
 * A tunnel through AWS Systems Manager Session Manager (#551): a private RDS, Aurora or any
 * database in a VPC is reached through an EC2 instance (or a managed node) that runs the SSM
 * agent, with no SSH key, no bastion port and no inbound rule. KUA starts a port-forwarding
 * session (document AWS-StartPortForwardingSessionToRemoteHost) with an AWS profile it already
 * has and hands the data channel to AWS's own session-manager-plugin, the binary `aws ssm
 * start-session` uses (there is no SDK for that protocol; see lib/awsSsmBroker.js). The plugin
 * listens on 127.0.0.1 at a free port; the database client connects there and keeps checking TLS
 * (and signing IAM tokens) against the database's own host name.
 *
 * Profile keys: DB_TRANSPORT=ssm, DB_SSM_TARGET (i-… or mi-…), DB_AWS_PROFILE, DB_AWS_REGION.
 * Cost: Session Manager has no charge per session; traffic leaving the VPC is billed as usual.
 */

const net = require('net');
const { resolveAwsConfig: defaultResolveAwsConfig } = require('../awsProfileResolver');

const READY_TIMEOUT_MS = 20 * 1000;
const IDLE_CLOSE_MS = 60 * 1000;
const DOCUMENT = 'AWS-StartPortForwardingSessionToRemoteHost';
const TARGET = /^(i-[0-9a-f]{8,17}|mi-[0-9a-f]{17})$/;

const tunnelError = (message, kind, extra = {}) => Object.assign(new Error(message), { kind, hop: 'ssm', ...extra });

/** A free port on 127.0.0.1, for the plugin to listen on. */
function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const { port } = server.address(); server.close(() => resolve(port)); });
  });
}

/** Resolves once 127.0.0.1:port accepts a connection, or rejects at the deadline. */
async function waitForPort(port, { deadline, isDead }) {
  while (Date.now() < deadline) {
    if (isDead()) return false;
    const ok = await new Promise(resolve => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('error', () => resolve(false));
    });
    if (ok) return true;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  return false;
}

function ssmError(error, transport) {
  if (error?.kind) return error;
  const name = String(error?.name || '');
  if (error?.code === 'ENOENT') return tunnelError('The SSM tunnel needs AWS session-manager-plugin on this computer: install it (KUA → Settings → System tools lists it)', 'unsupported');
  if (name === 'TargetNotConnected') return tunnelError(`${transport.target} is not connected to Systems Manager: check that the SSM agent runs and the instance has the AmazonSSMManagedInstanceCore role`, 'unreachable');
  if (/AccessDenied/.test(name) || error?.$metadata?.httpStatusCode === 403) return tunnelError(`The AWS profile may not start the session: it needs ssm:StartSession on ${transport.target} and on the document ${DOCUMENT}`, 'forbidden');
  if (/InvalidClientTokenId|UnrecognizedClient|ExpiredToken|SignatureDoesNotMatch/.test(name)) return tunnelError(`AWS refused the profile's credentials (${name})`, 'invalid_credentials');
  if (name === 'InvalidDocument' || name === 'InvalidParameters') return tunnelError(`Systems Manager refused the port-forwarding session: ${error.message}`, 'failed');
  return tunnelError(`The SSM tunnel failed: ${String(error?.message || error).slice(0, 300)}`, 'failed');
}

/** The SSM transport of a profile from its keys (lib/databases/transport.js calls it). */
function ssmTransportFromKeys(keys) {
  const target = String(keys.DB_SSM_TARGET || '').trim();
  if (!TARGET.test(target)) throw tunnelError('The SSM tunnel needs DB_SSM_TARGET, the id of an instance with the SSM agent (i-… or mi-…)', 'invalid_profile');
  const profile = String(keys.DB_AWS_PROFILE || '').trim();
  if (!profile) throw tunnelError('The SSM tunnel needs DB_AWS_PROFILE, the AWS profile that starts the session', 'invalid_profile');
  const region = String(keys.DB_AWS_REGION || '').trim() || null;
  if (region && !/^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/.test(region)) throw tunnelError('That is not an AWS region', 'invalid_profile');
  return { kind: 'ssm', target, profile, region };
}

/**
 * A shared SSM tunnel to target ({ host, port }): one session and one plugin while in use,
 * closed (plugin stopped, session terminated) after a minute idle.
 */
function createSsmTunnel(transport, target, {
  resolveAwsConfig = defaultResolveAwsConfig,
  sdk = () => require('@aws-sdk/client-ssm'),
  spawn = require('child_process').spawn,
  pluginBinary = 'session-manager-plugin',
  idleMs = IDLE_CLOSE_MS,
  readyMs = READY_TIMEOUT_MS,
  onClose = () => {},
} = {}) {
  let listening = null;
  let state = null; // { child, client, sessionId, library }
  let users = 0;
  let idleTimer = null;

  function close() {
    clearTimeout(idleTimer);
    const current = state;
    state = null;
    listening = null;
    if (current) {
      try { current.child.kill(); } catch { /* already gone */ }
      if (current.sessionId) current.client.send(new current.library.TerminateSessionCommand({ SessionId: current.sessionId })).catch(() => {}).finally(() => current.client.destroy?.());
      else current.client.destroy?.();
    }
    onClose();
  }

  const scheduleIdle = () => {
    clearTimeout(idleTimer);
    if (users === 0) { idleTimer = setTimeout(close, idleMs); idleTimer.unref?.(); }
  };

  async function start() {
    let config;
    try { config = await resolveAwsConfig(transport.profile); } catch (error) {
      throw tunnelError(`The AWS profile of the SSM tunnel: ${error.message}`, 'invalid_profile');
    }
    const region = transport.region || config.region;
    if (!region) throw tunnelError('The SSM tunnel needs the region of the instance', 'invalid_profile');
    const library = sdk();
    const client = new library.SSMClient({ credentials: config.credentials, region, maxAttempts: 2 });
    const localPort = await freePort();
    const request = { Target: transport.target, DocumentName: DOCUMENT, Parameters: { host: [String(target.host)], portNumber: [String(target.port)], localPortNumber: [String(localPort)] } };
    let response;
    try { response = await client.send(new library.StartSessionCommand(request)); } catch (error) { client.destroy?.(); throw ssmError(error, transport); }
    const env = { ...process.env, AWS_ACCESS_KEY_ID: config.credentials?.accessKeyId || '', AWS_SECRET_ACCESS_KEY: config.credentials?.secretAccessKey || '' };
    if (config.credentials?.sessionToken) env.AWS_SESSION_TOKEN = config.credentials.sessionToken;
    // The plugin's arguments, as `aws ssm start-session` passes them; the session token is in the
    // response, never in a log. stdout and stderr are drained and dropped.
    const child = spawn(pluginBinary, [JSON.stringify(response), region, 'StartSession', '', JSON.stringify(request), `https://ssm.${region}.amazonaws.com`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    state = { child, client, sessionId: response.SessionId, library };
    let dead = null;
    child.on('error', error => { dead = error; });
    child.on('exit', code => { dead ||= new Error(`session-manager-plugin exited (${code})`); if (state?.child === child) close(); });
    child.stdout?.resume();
    child.stderr?.resume();
    const ready = await waitForPort(localPort, { deadline: Date.now() + readyMs, isDead: () => Boolean(dead) });
    if (!ready) {
      const reason = dead;
      close();
      throw reason ? ssmError(reason, transport) : tunnelError(`The SSM tunnel through ${transport.target} did not open in ${Math.round(readyMs / 1000)} s`, 'timeout');
    }
    return { host: '127.0.0.1', port: localPort };
  }

  async function acquire() {
    users++;
    clearTimeout(idleTimer);
    try {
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

  return { acquire, release, close, get open() { return Boolean(state); } };
}

module.exports = { DOCUMENT, createSsmTunnel, freePort, ssmTransportFromKeys, waitForPort };
