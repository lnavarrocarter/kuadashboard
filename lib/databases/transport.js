'use strict';

/**
 * Transports to a database that is not exposed (#545, epic #552): an SSH tunnel, a SOCKS5 proxy
 * or an HTTP CONNECT proxy. Each opens an ephemeral port on 127.0.0.1 only; every connection to
 * that port is carried to the database's host and port through the hop. The engine's client
 * connects to the local port and keeps checking TLS against the database's own host name.
 *
 * Profile keys (any engine): DB_TRANSPORT ('direct' by default, 'ssh', 'socks', 'http' or 'ssm',
 * lib/databases/ssmTunnel.js);
 * DB_SSH_HOST, DB_SSH_PORT (22), DB_SSH_USER, DB_SSH_PASSWORD, DB_SSH_PRIVATE_KEY,
 * DB_SSH_PASSPHRASE and DB_SSH_HOST_KEY (the pinned host key, "SHA256:<base64>");
 * DB_PROXY_HOST, DB_PROXY_PORT (1080 SOCKS, 3128 HTTP), DB_PROXY_USER and DB_PROXY_PASSWORD.
 *
 * The SSH host key is never trusted silently: an unknown key fails with `host_key_unknown` and its
 * fingerprint, so the person pins it from the connect dialog; a different key fails with
 * `host_key_changed`. Secrets never appear in an error message.
 */

const crypto = require('crypto');
const net = require('net');
const { createSsmTunnel, ssmTransportFromKeys } = require('./ssmTunnel');
const { cloudSqlProxyFromKeys, createCloudSqlProxyTunnel } = require('./cloudSqlProxy');

const CONNECT_TIMEOUT_MS = 10 * 1000;
const IDLE_CLOSE_MS = 60 * 1000;
const TRANSPORTS = ['direct', 'ssh', 'socks', 'http', 'ssm', 'cloudsql-proxy'];

function transportError(message, kind, extra = {}) {
  return Object.assign(new Error(message), { kind, ...extra });
}

const truthyPort = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw transportError('The port of the tunnel or proxy must be between 1 and 65535', 'invalid_profile');
  return port;
};

/** The transport of a profile from its keys; null when it connects directly. */
function transportFromKeys(keys = {}) {
  const kind = String(keys.DB_TRANSPORT || 'direct').toLowerCase();
  if (!TRANSPORTS.includes(kind)) throw transportError('DB_TRANSPORT must be "direct", "ssh", "socks", "http", "ssm" or "cloudsql-proxy"', 'invalid_profile');
  if (kind === 'direct') return null;
  // AWS Systems Manager port forwarding through an instance with the SSM agent (#551).
  if (kind === 'ssm') return ssmTransportFromKeys(keys);
  // Google's Cloud SQL Auth Proxy, by the instance's connection name (#551).
  if (kind === 'cloudsql-proxy') return cloudSqlProxyFromKeys(keys);
  if (kind === 'ssh') {
    if (!keys.DB_SSH_HOST || !keys.DB_SSH_USER) throw transportError('The SSH tunnel needs DB_SSH_HOST and DB_SSH_USER', 'invalid_profile');
    if (!keys.DB_SSH_PASSWORD && !keys.DB_SSH_PRIVATE_KEY) throw transportError('The SSH tunnel needs a password or a private key', 'invalid_profile');
    return {
      kind,
      host: keys.DB_SSH_HOST,
      port: truthyPort(keys.DB_SSH_PORT, 22),
      user: keys.DB_SSH_USER,
      password: keys.DB_SSH_PASSWORD || null,
      privateKey: keys.DB_SSH_PRIVATE_KEY || null,
      passphrase: keys.DB_SSH_PASSPHRASE || null,
      hostKey: keys.DB_SSH_HOST_KEY || null,
    };
  }
  if (!keys.DB_PROXY_HOST) throw transportError('The proxy needs DB_PROXY_HOST', 'invalid_profile');
  return {
    kind,
    host: keys.DB_PROXY_HOST,
    port: truthyPort(keys.DB_PROXY_PORT, kind === 'socks' ? 1080 : 3128),
    user: keys.DB_PROXY_USER || null,
    password: keys.DB_PROXY_PASSWORD || null,
  };
}

/** "SHA256:<base64 without padding>", as OpenSSH prints it. */
function hostKeyFingerprint(key) {
  return `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
}

// ── Hops: each answers a connected duplex stream to target ({ host, port }) ──────

function withTimeout(promise, ms, onTimeout) {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => { timer = setTimeout(() => reject(onTimeout()), ms); }),
  ]);
}

function tcpConnect(host, port, hop) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const fail = error => { socket.destroy(); reject(transportError(`The ${hop} at ${host}:${port} cannot be reached (${error.code || error.message})`, 'unreachable', { hop })); };
    socket.setTimeout(CONNECT_TIMEOUT_MS, () => fail(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
    socket.once('error', fail);
    socket.once('connect', () => { socket.setTimeout(0); socket.removeListener('error', fail); resolve(socket); });
  });
}

/** Reads exactly n bytes, or rejects when the socket ends first. */
function readBytes(socket, n) {
  return new Promise((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const onData = chunk => {
      buffered = Buffer.concat([buffered, chunk]);
      if (buffered.length >= n) {
        cleanup();
        if (buffered.length > n) socket.unshift(buffered.subarray(n));
        resolve(buffered.subarray(0, n));
      }
    };
    const onEnd = () => { cleanup(); reject(new Error('closed')); };
    // Paused before anything is pushed back: a flowing socket with no listener drops what unshift() returns.
    const cleanup = () => { socket.pause(); socket.removeListener('data', onData); socket.removeListener('end', onEnd); socket.removeListener('error', onEnd); };
    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('error', onEnd);
    // A socket paused by an earlier read does not resume by itself when a listener is added.
    socket.resume();
  });
}

const SOCKS_REPLIES = { 1: 'general failure', 2: 'not allowed by the ruleset', 3: 'network unreachable', 4: 'host unreachable', 5: 'connection refused', 6: 'TTL expired', 7: 'command not supported', 8: 'address type not supported' };

/** SOCKS5 (RFC 1928) with optional user and password (RFC 1929); the proxy resolves the name. */
async function socksStream(proxy, target) {
  const socket = await tcpConnect(proxy.host, proxy.port, 'SOCKS proxy');
  const fail = (message, kind = 'proxy_failed') => { socket.destroy(); return transportError(message, kind, { hop: 'proxy' }); };
  try {
    const methods = proxy.user ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));
    const [version, method] = await readBytes(socket, 2);
    if (version !== 0x05) throw fail('The proxy is not a SOCKS5 proxy');
    if (method === 0x02) {
      if (!proxy.user) throw fail('The SOCKS proxy asks for a user and a password', 'proxy_auth');
      const user = Buffer.from(proxy.user);
      const password = Buffer.from(proxy.password || '');
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([password.length]), password]));
      const [, status] = await readBytes(socket, 2);
      if (status !== 0x00) throw fail('The SOCKS proxy refused the user or the password', 'proxy_auth');
    } else if (method !== 0x00) {
      throw fail('The SOCKS proxy accepts none of the authentication methods KUA offers', 'proxy_auth');
    }
    const ip = net.isIP(target.host);
    const address = ip === 4 ? Buffer.from([0x01, ...target.host.split('.').map(Number)])
      : ip === 6 ? Buffer.concat([Buffer.from([0x04]), ipv6Bytes(target.host)])
        : Buffer.concat([Buffer.from([0x03, Buffer.byteLength(target.host)]), Buffer.from(target.host)]);
    const port = Buffer.alloc(2); port.writeUInt16BE(target.port);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), address, port]));
    const [, reply, , type] = await readBytes(socket, 4);
    if (reply !== 0x00) throw fail(`The SOCKS proxy could not reach ${target.host}:${target.port} (${SOCKS_REPLIES[reply] || `code ${reply}`})`, reply === 2 ? 'proxy_failed' : 'unreachable');
    const rest = type === 0x01 ? 4 : type === 0x04 ? 16 : (await readBytes(socket, 1))[0];
    await readBytes(socket, rest + 2);
    return socket;
  } catch (error) {
    socket.destroy();
    if (error.kind) throw error;
    throw transportError('The SOCKS proxy closed the connection', 'proxy_failed', { hop: 'proxy' });
  }
}

function ipv6Bytes(address) {
  const [head, tail = ''] = address.split('::');
  const parts = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const groups = [...parts, ...Array(8 - parts.length - end.length).fill('0'), ...end];
  return Buffer.from(groups.flatMap(group => { const value = Number.parseInt(group || '0', 16); return [value >> 8, value & 0xff]; }));
}

/** HTTP CONNECT with optional Basic authentication. */
async function httpStream(proxy, target) {
  const socket = await tcpConnect(proxy.host, proxy.port, 'HTTP proxy');
  const authority = `${net.isIP(target.host) === 6 ? `[${target.host}]` : target.host}:${target.port}`;
  const auth = proxy.user ? `Proxy-Authorization: Basic ${Buffer.from(`${proxy.user}:${proxy.password || ''}`).toString('base64')}\r\n` : '';
  socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${auth}\r\n`);
  return new Promise((resolve, reject) => {
    let head = Buffer.alloc(0);
    const fail = (message, kind) => { cleanup(); socket.destroy(); reject(transportError(message, kind, { hop: 'proxy' })); };
    const onData = chunk => {
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf('\r\n\r\n');
      if (end === -1) { if (head.length > 16 * 1024) fail('The HTTP proxy answered an oversized header', 'proxy_failed'); return; }
      cleanup();
      const status = Number((/^HTTP\/1\.[01] (\d{3})/.exec(head.toString('latin1')) || [])[1]);
      if (status === 200) {
        if (head.length > end + 4) socket.unshift(head.subarray(end + 4));
        resolve(socket);
      } else if (status === 407) fail('The HTTP proxy refused the user or the password', 'proxy_auth');
      else fail(`The HTTP proxy did not open the tunnel to ${authority} (HTTP ${status || 'unknown'})`, status === 403 ? 'proxy_failed' : 'unreachable');
    };
    const onEnd = () => fail('The HTTP proxy closed the connection', 'proxy_failed');
    const cleanup = () => { socket.pause(); socket.removeListener('data', onData); socket.removeListener('end', onEnd); socket.removeListener('error', onEnd); };
    socket.on('data', onData);
    socket.once('end', onEnd);
    socket.once('error', onEnd);
  });
}

/** An SSH session that forwards connections; one per tunnel, opened on first use. */
function sshSession(ssh, { Client = require('ssh2').Client } = {}) {
  let ready = null;
  let client = null;
  function connect() {
    if (ready) return ready;
    client = new Client();
    let hostKeyProblem = null;
    ready = withTimeout(new Promise((resolve, reject) => {
      client.once('ready', () => resolve(client));
      // Always listened: an error after ready (a dropped link) must not crash KUA; reject is then a no-op.
      client.on('error', error => {
        if (hostKeyProblem) return reject(hostKeyProblem);
        const level = error.level || '';
        if (level === 'client-authentication') return reject(transportError('The SSH server refused the user, the password or the key', 'ssh_auth', { hop: 'ssh' }));
        if (/ENOTFOUND|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT/.test(error.code || error.message)) return reject(transportError(`The SSH server at ${ssh.host}:${ssh.port} cannot be reached (${error.code || 'unreachable'})`, 'unreachable', { hop: 'ssh' }));
        if (/private key|passphrase|Unsupported key/i.test(error.message)) return reject(transportError('The SSH private key cannot be read: check the key and its passphrase', 'invalid_profile', { hop: 'ssh' }));
        reject(transportError(`The SSH connection failed (${error.code || error.level || 'error'})`, 'ssh_failed', { hop: 'ssh' }));
      });
      client.once('close', () => { ready = null; client = null; });
      try {
        client.connect({
          host: ssh.host,
          port: ssh.port,
          username: ssh.user,
          ...(ssh.password ? { password: ssh.password } : {}),
          ...(ssh.privateKey ? { privateKey: ssh.privateKey, ...(ssh.passphrase ? { passphrase: ssh.passphrase } : {}) } : {}),
          readyTimeout: CONNECT_TIMEOUT_MS,
          keepaliveInterval: 15 * 1000,
          hostVerifier: key => {
            const seenKey = hostKeyFingerprint(key);
            if (ssh.hostKey && ssh.hostKey === seenKey) return true;
            // ssh2 reports a refused host key as a generic error; the 'error' handler answers ours.
            hostKeyProblem = ssh.hostKey
              ? transportError(`The SSH host key of ${ssh.host} changed: it was ${ssh.hostKey} and now is ${seenKey}. If the server was reinstalled, pin the new key in the connect dialog; otherwise someone may be intercepting the connection.`, 'host_key_changed', { hop: 'ssh', fingerprint: seenKey })
              : transportError(`The SSH host key of ${ssh.host} is not pinned yet (${seenKey}). Test the connection in the connect dialog to see it and save it.`, 'host_key_unknown', { hop: 'ssh', fingerprint: seenKey });
            return false;
          },
        });
      } catch (error) {
        reject(transportError(/private key|passphrase|Unsupported key|Cannot parse/i.test(error.message) ? 'The SSH private key cannot be read: check the key and its passphrase' : 'The SSH settings are not valid', 'invalid_profile', { hop: 'ssh' }));
      }
    }), CONNECT_TIMEOUT_MS + 2000, () => transportError(`The SSH server at ${ssh.host}:${ssh.port} did not answer in time`, 'timeout', { hop: 'ssh' }))
      .catch(error => { try { client?.end(); } catch { /* already closed */ } ready = null; client = null; throw error; });
    return ready;
  }
  return {
    async stream(target) {
      const session = await connect();
      return new Promise((resolve, reject) => {
        session.forwardOut('127.0.0.1', 0, target.host, target.port, (error, channel) => {
          if (error) return reject(transportError(`The SSH server could not reach ${target.host}:${target.port} (${error.reason || error.message})`, 'unreachable', { hop: 'ssh' }));
          resolve(channel);
        });
      });
    },
    /** A stream to a Unix socket on the SSH server (Docker hosts, #197): direct-streamlocal. */
    async streamLocal(socketPath) {
      const session = await connect();
      return new Promise((resolve, reject) => {
        session.openssh_forwardOutStreamLocal(socketPath, (error, channel) => {
          if (error) return reject(transportError(`The SSH server could not open ${socketPath} (${error.reason || error.message}): the user needs access to it, and sshd must allow stream forwarding`, 'unreachable', { hop: 'ssh' }));
          resolve(channel);
        });
      });
    },
    close() { try { client?.end(); } catch { /* already closed */ } ready = null; client = null; },
  };
}

/**
 * A local forwarder: 127.0.0.1:<ephemeral> → hop → target. open() answers { host, port } once
 * the hop answered (so a wrong password fails here, not in the database driver); close() ends it.
 */
function createTunnel(transport, target, { Client, idleMs = IDLE_CLOSE_MS, onClose = () => {} } = {}) {
  const ssh = transport.kind === 'ssh' ? sshSession(transport, Client ? { Client } : {}) : null;
  const open = () => (ssh ? ssh.stream(target) : transport.kind === 'socks' ? socksStream(transport, target) : httpStream(transport, target));
  const sockets = new Set();
  let server = null;
  let listening = null;
  let idleTimer = null;
  let users = 0;

  const scheduleIdle = () => {
    clearTimeout(idleTimer);
    if (users === 0 && sockets.size === 0) idleTimer = setTimeout(close, idleMs);
    idleTimer?.unref?.();
  };

  function close() {
    clearTimeout(idleTimer);
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    ssh?.close();
    if (server) { server.close(); server = null; }
    listening = null;
    onClose();
  }

  async function acquire() {
    users++;
    clearTimeout(idleTimer);
    try {
      if (!listening) {
        listening = (async () => {
          // The first hop is checked before the port opens: its error is clearer than the driver's.
          const probe = await open();
          probe.destroy();
          server = net.createServer(local => {
            sockets.add(local);
            local.on('error', () => {});
            local.once('close', () => { sockets.delete(local); scheduleIdle(); });
            open().then(remote => {
              sockets.add(remote);
              remote.on('error', () => local.destroy());
              remote.once('close', () => { sockets.delete(remote); local.destroy(); scheduleIdle(); });
              local.once('close', () => remote.destroy());
              local.pipe(remote).pipe(local);
            }, () => local.destroy());
          });
          await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
          return { host: '127.0.0.1', port: server.address().port };
        })().catch(error => { close(); throw error; });
      }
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

  return { acquire, release, close, get open() { return Boolean(server); } };
}

/**
 * Tunnels shared by connection: the same settings reuse one SSH session and one local port while
 * they are in use, and close after a minute idle.
 */
function createTunnelRegistry(options = {}) {
  const tunnels = new Map();
  // Keyed by the settings themselves, kept only in this process's memory: nothing derived from a
  // password is computed or stored.
  const keyOf = (transport, target) => JSON.stringify([transport, target]);
  return {
    /** Runs fn({ host, port }) through the transport; without one, with the target itself. */
    async through(transport, target, fn) {
      if (!transport) return fn(target);
      const key = keyOf(transport, target);
      if (!tunnels.has(key)) {
        const onClose = () => tunnels.delete(key);
        // SSM (#551): session-manager-plugin listens itself; the other hops are forwarded here.
        tunnels.set(key, transport.kind === 'ssm' ? createSsmTunnel(transport, target, { ...(options.ssm || {}), onClose })
          : transport.kind === 'cloudsql-proxy' ? createCloudSqlProxyTunnel(transport, { ...(options.cloudSqlProxy || {}), onClose })
            : createTunnel(transport, target, { ...options, onClose }));
      }
      const tunnel = tunnels.get(key);
      const endpoint = await tunnel.acquire();
      try { return await fn(endpoint); } finally { tunnel.release(); }
    },
    closeAll() { for (const tunnel of [...tunnels.values()]) tunnel.close(); tunnels.clear(); },
    get size() { return tunnels.size; },
  };
}

const defaultRegistry = createTunnelRegistry();

module.exports = { CONNECT_TIMEOUT_MS, createTunnel, createTunnelRegistry, defaultRegistry, hostKeyFingerprint, httpStream, socksStream, sshSession, transportFromKeys };
