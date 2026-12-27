'use strict';
/**
 * lib/docker/client.js
 * Docker hosts (#197): the Docker Engine API of this computer or of a remote host, without the
 * Docker CLI. Podman's Docker-compatible API works the same.
 *
 * Profile keys (Env Manager, provider "docker"):
 *   DOCKER_TRANSPORT   'local' (default), 'ssh' or 'tcp'
 *   local  DOCKER_SOCKET           a Unix socket or a Windows named pipe; empty: the first one found
 *                                  (lib/docker/detect.js)
 *   ssh    DOCKER_SSH_HOST, DOCKER_SSH_PORT (22), DOCKER_SSH_USER, DOCKER_SSH_PASSWORD or
 *          DOCKER_SSH_PRIVATE_KEY (+ DOCKER_SSH_PASSPHRASE), DOCKER_SSH_HOST_KEY (pinned,
 *          "SHA256:…") and DOCKER_SSH_SOCKET (/var/run/docker.sock): KUA forwards to the remote
 *          socket over SSH (direct-streamlocal), so no port is opened on the host
 *   tcp    DOCKER_HOST_URL (https://host:2376 or tcp://host:2376) with DOCKER_TLS_CA, DOCKER_TLS_CERT
 *          and DOCKER_TLS_KEY (mutual TLS). Plain TCP only to this computer.
 *
 * A client sends only the GETs of READS and, through write(), the calls of WRITES (#198): start,
 * stop, restart and remove one container, remove one image or one volume. Access to a Docker socket
 * is root on that host, so nothing else is ever sent: no create, pull, build or prune endpoint (a
 * cleanup removes the items a person saw, one by one: lib/docker/actions.js). The one exception is
 * shell(): a shell in a running container for the person at KUA's terminal (lib/docker/exec.js),
 * opened only through a console ticket of the KUA window, never by an AI agent.
 */

const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { hostKeyFingerprint, sshSession } = require('../databases/transport');
const { deniedMessage, socketAccess } = require('./access');

const CALL_TIMEOUT_MS = 15 * 1000;
// Stopping waits up to STOP_GRACE_S for the process before Docker kills it.
const WRITE_TIMEOUT_MS = 60 * 1000;
const STOP_GRACE_S = 10;
const MAX_BODY_BYTES = 32 * 1024 * 1024;
const TRANSPORTS = ['local', 'ssh', 'tcp'];
const ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
// The reads a client may send, by name: a path builder and its query.
const READS = Object.freeze({
  ping: () => '/_ping',
  version: () => '/version',
  info: () => '/info',
  containers: () => '/containers/json?all=1&size=0',
  container: ({ id }) => `/containers/${checkId(id)}/json`,
  logs: ({ id, tail = 200, since = 0, timestamps = true }) => `/containers/${checkId(id)}/logs?stdout=1&stderr=1&tail=${Math.min(Math.max(Number.parseInt(tail, 10) || 200, 1), 5000)}&since=${Math.max(Number.parseInt(since, 10) || 0, 0)}&timestamps=${timestamps ? 1 : 0}`,
  // A time range of a container's logs for log intelligence (lib/docker/logClient.js): every line
  // between since and until (unix seconds), as many as the body limit allows.
  logsRange: ({ id, since = 0, until = 0 }) => `/containers/${checkId(id)}/logs?stdout=1&stderr=1&timestamps=1&tail=all&since=${Math.max(Number.parseInt(since, 10) || 0, 0)}${Number(until) > 0 ? `&until=${Number.parseInt(until, 10)}` : ''}`,
  stats: ({ id }) => `/containers/${checkId(id)}/stats?stream=0&one-shot=1`,
  top: ({ id }) => `/containers/${checkId(id)}/top`,
  images: () => '/images/json?all=0',
  volumes: () => '/volumes',
  networks: () => '/networks',
  df: () => '/system/df',
});

const IMAGE_ID = /^(sha256:)?[a-f0-9]{12,64}$/;
// The writes a client may send, by name: method and path. Nothing forces: removing a running
// container, an image a container uses or a volume in use is refused by the engine itself.
const WRITES = Object.freeze({
  start: ({ id }) => ['POST', `/containers/${checkId(id)}/start`],
  stop: ({ id }) => ['POST', `/containers/${checkId(id)}/stop?t=${STOP_GRACE_S}`],
  restart: ({ id }) => ['POST', `/containers/${checkId(id)}/restart?t=${STOP_GRACE_S}`],
  removeContainer: ({ id }) => ['DELETE', `/containers/${checkId(id)}?v=0&force=0`],
  removeImage: ({ id }) => {
    if (typeof id !== 'string' || !IMAGE_ID.test(id)) throw refuse('That is not an image id', 'invalid_request');
    return ['DELETE', `/images/${encodeURIComponent(id)}?force=0`];
  },
  removeVolume: ({ name }) => ['DELETE', `/volumes/${checkId(name)}?force=0`],
});

const refuse = (message, kind = 'invalid_profile', extra = {}) => Object.assign(new Error(message), { kind, ...extra });

function checkId(id) {
  if (typeof id !== 'string' || !ID.test(id)) throw refuse('That is not a container id or name', 'invalid_request');
  return encodeURIComponent(id);
}

const port = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > 65535) throw refuse('The port must be between 1 and 65535');
  return number;
};

/** A socket path or a Windows named pipe. */
function checkSocket(value, what) {
  const text = String(value || '').trim();
  if (/^(\\\\|\/\/)\.[\\/]pipe[\\/][\w.-]{1,200}$/.test(text)) return text;
  if (!path.posix.isAbsolute(text) || text.length > 500 || /\0/.test(text)) throw refuse(`${what} is the absolute path of a Unix socket, or a Windows named pipe (//./pipe/docker_engine)`);
  return text;
}

/** A Docker host from its keys; the local socket may be left to detection. */
function hostFromKeys(keys = {}) {
  const transport = String(keys.DOCKER_TRANSPORT || 'local').toLowerCase();
  if (!TRANSPORTS.includes(transport)) throw refuse('DOCKER_TRANSPORT must be "local", "ssh" or "tcp"');
  if (transport === 'local') return { transport, socket: keys.DOCKER_SOCKET ? checkSocket(keys.DOCKER_SOCKET, 'DOCKER_SOCKET') : null };
  if (transport === 'ssh') {
    if (!keys.DOCKER_SSH_HOST || !keys.DOCKER_SSH_USER) throw refuse('An SSH host needs DOCKER_SSH_HOST and DOCKER_SSH_USER');
    if (!keys.DOCKER_SSH_PASSWORD && !keys.DOCKER_SSH_PRIVATE_KEY) throw refuse('An SSH host needs a password or a private key');
    return {
      transport,
      ssh: {
        kind: 'ssh', host: String(keys.DOCKER_SSH_HOST).trim(), port: port(keys.DOCKER_SSH_PORT, 22), user: String(keys.DOCKER_SSH_USER).trim(),
        password: keys.DOCKER_SSH_PASSWORD || null, privateKey: keys.DOCKER_SSH_PRIVATE_KEY || null, passphrase: keys.DOCKER_SSH_PASSPHRASE || null,
        hostKey: keys.DOCKER_SSH_HOST_KEY || null,
      },
      socket: checkSocket(keys.DOCKER_SSH_SOCKET || '/var/run/docker.sock', 'DOCKER_SSH_SOCKET'),
    };
  }
  let url;
  try { url = new URL(String(keys.DOCKER_HOST_URL || '').trim().replace(/^tcp:\/\//, keys.DOCKER_TLS_CERT || keys.DOCKER_TLS_CA ? 'https://' : 'http://')); } catch { throw refuse('DOCKER_HOST_URL is a URL such as https://docker.example.lan:2376'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (url.pathname && url.pathname !== '/') || url.search) throw refuse('DOCKER_HOST_URL is https://host:port only');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol === 'http:' && !loopback) throw refuse('A remote Docker host over TCP needs TLS (https:// with its CA, certificate and key): plain TCP would let anyone on the network run containers as root');
  if (url.protocol === 'https:' && Boolean(keys.DOCKER_TLS_CERT) !== Boolean(keys.DOCKER_TLS_KEY)) throw refuse('Mutual TLS needs both DOCKER_TLS_CERT and DOCKER_TLS_KEY');
  return {
    transport,
    url: `${url.protocol}//${url.host}`,
    tls: url.protocol === 'https:' ? { ca: keys.DOCKER_TLS_CA || undefined, cert: keys.DOCKER_TLS_CERT || undefined, key: keys.DOCKER_TLS_KEY || undefined } : null,
  };
}

/**
 * A Docker error as KUA's kinds; messages never carry a key or a password. A local socket this user
 * may not open is named, with its group and how to get access (#619).
 */
function dockerError(error, host = null, { access = socketAccess } = {}) {
  if (error?.kind) return error;
  const code = String(error?.code || '');
  const status = Number(error?.status) || 0;
  if (status === 404) return refuse(error.message || 'Not found', 'not_found');
  // A running container, an image in use, a volume in use: the engine refuses without force.
  if (status === 409) return refuse(`The Docker host refused: ${error.message}`, 'conflict');
  if (status === 401 || status === 403) return refuse(`The Docker host refused the request: ${error.message}`, 'forbidden');
  if (code === 'EACCES' || code === 'EPERM') {
    if (host?.transport === 'local' && host.socket) {
      const help = access(host.socket);
      return refuse(deniedMessage(host.socket, help), 'forbidden', { access: help });
    }
    return refuse('KUA may not open the Docker socket: this user needs access to it (on Linux, the docker group, or a rootless/Podman socket)', 'forbidden');
  }
  if (code === 'ENOENT') return refuse('There is no Docker socket at that path: is Docker (or Podman\'s API service) running?', 'unreachable');
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EAI_AGAIN', 'EPIPE'].includes(code)) return refuse(`The Docker host cannot be reached (${code})`, 'unreachable');
  if (/certificate|SSL|TLS|self.signed|UNABLE_TO_VERIFY/i.test(`${code} ${error?.message}`)) return refuse(`The TLS connection to the Docker host failed: ${error.message}`, 'tls');
  if (error?.name === 'AbortError' || code === 'ETIMEDOUT') return refuse('The Docker host did not answer in time', 'timeout');
  return refuse(String(error?.message || 'The Docker request failed').slice(0, 300), 'failed');
}

/**
 * A Docker Engine API client for one host. `socket` (local) is resolved by the caller when it was
 * left to detection. session(fn) gives fn a read(name, input) for the reads above.
 */
function createDockerClient(host, { Client, timeoutMs = CALL_TIMEOUT_MS } = {}) {
  const ssh = host.transport === 'ssh' ? sshSession(host.ssh, Client ? { Client } : {}) : null;

  function request(target, { raw = false, method = 'GET', timeout = timeoutMs, body = null, upgrade = false } = {}) {
    return new Promise((resolve, reject) => {
      const done = (error, value) => (error ? reject(dockerError(error, host)) : resolve(value));
      const payload = body ? Buffer.from(JSON.stringify(body)) : null;
      const headers = { host: 'docker', accept: 'application/json',
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        // Docker answers 101 and hands the connection over: the exec's stdin and output.
        ...(upgrade ? { connection: 'Upgrade', upgrade: 'tcp' } : {}) };
      const options = { method, path: target, headers, timeout };
      const start = (connection) => {
        const lib = host.transport === 'tcp' && host.tls ? https : http;
        const base = host.transport === 'tcp' ? new URL(host.url) : null;
        const req = lib.request({
          ...options,
          ...(base ? { hostname: base.hostname.replace(/^\[|\]$/g, ''), port: base.port || (host.tls ? 2376 : 2375), headers: { ...options.headers, host: base.host } } : {}),
          ...(host.transport === 'local' ? { socketPath: host.socket } : {}),
          // Without an agent Node uses createConnection; agent:false would open a TCP socket instead.
          ...(connection ? { createConnection: () => connection } : {}),
          ...(host.tls ? { ...host.tls, agent: false } : {}),
        }, response => {
          const chunks = [];
          let size = 0;
          response.on('data', chunk => {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) { req.destroy(Object.assign(new Error('The Docker host answered more than KUA reads'), { kind: 'failed' })); return; }
            chunks.push(chunk);
          });
          response.on('end', () => {
            const body = Buffer.concat(chunks);
            if (response.statusCode >= 400) {
              let message = body.toString('utf8').slice(0, 300);
              try { message = JSON.parse(message).message || message; } catch { /* text */ }
              return done(Object.assign(new Error(message), { status: response.statusCode }));
            }
            if (raw) return done(null, { body, headers: response.headers });
            const text = body.toString('utf8');
            try { done(null, text && /json/.test(response.headers['content-type'] || '') ? JSON.parse(text) : text); } catch { done(Object.assign(new Error('The Docker host answered something that is not JSON'), { kind: 'failed' })); }
          });
          response.on('error', error => done(error));
        });
        if (upgrade) {
          req.on('upgrade', (response, socket, head) => {
            req.setTimeout(0);
            socket.setTimeout(0);
            done(null, { socket, head });
          });
        }
        req.on('timeout', () => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })));
        req.on('error', error => done(error));
        req.end(payload || undefined);
      };
      if (ssh) ssh.streamLocal(host.socket).then(start, done);
      else start(null);
    });
  }

  async function read(name, input = {}) {
    const build = READS[name];
    if (!build) throw refuse(`${String(name).slice(0, 40)} is not a read KUA makes`, 'policy');
    return request(build(input), { raw: name === 'logs' || name === 'logsRange' });
  }

  /** One of WRITES. Only lib/docker/actions.js calls it, for an action a person confirmed. */
  async function write(name, input = {}) {
    const build = WRITES[name];
    if (!build) throw refuse(`${String(name).slice(0, 40)} is not an action KUA takes`, 'policy');
    const [method, target] = build(input);
    return request(target, { method, timeout: WRITE_TIMEOUT_MS });
  }

  async function session(fn) {
    try { return await fn(read, write); } finally { ssh?.close(); }
  }

  /**
   * A shell in a running container, without a TTY (KUA's terminal is line based): the raw
   * connection carries stdin one way and Docker's framed stdout/stderr the other. exitCode()
   * reads how it ended. The caller closes the client when the shell ends.
   */
  async function shell(id, cmd = ['/bin/sh']) {
    const created = await request(`/containers/${checkId(id)}/exec`, {
      method: 'POST', timeout: WRITE_TIMEOUT_MS,
      body: { AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: false, Cmd: cmd, Env: ['TERM=dumb'] },
    });
    if (!created?.Id || !ID.test(created.Id)) throw refuse('The Docker host did not create the shell', 'failed');
    const { socket, head } = await request(`/exec/${created.Id}/start`, { method: 'POST', body: { Detach: false, Tty: false }, upgrade: true }) || {};
    if (!socket) throw refuse('The Docker host did not hand over the shell connection', 'failed');
    return {
      socket, head,
      exitCode: async () => (await request(`/exec/${created.Id}/json`))?.ExitCode ?? null,
    };
  }

  return { session, read, write, shell, close: () => ssh?.close() };
}

/**
 * Container logs as lines: without a TTY Docker frames stdout and stderr (an 8-byte header per
 * frame); with one it sends plain text. Colours are taken out.
 */
function parseLogs(body, { tty = false, maxLines = 5000 } = {}) {
  const lines = [];
  const push = (text, stream) => {
    for (const line of text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').split(/\r?\n/)) {
      if (!line) continue;
      const match = /^(\d{4}-\d\d-\d\dT[\d:.]+(?:Z|[+-]\d\d:\d\d)) (.*)$/.exec(line);
      lines.push({ stream, at: match ? match[1] : null, text: (match ? match[2] : line).slice(0, 4000) });
    }
  };
  if (tty || body.length < 8 || ![0, 1, 2].includes(body[0]) || body[1] || body[2] || body[3]) {
    push(body.toString('utf8'), 'stdout');
  } else {
    let offset = 0;
    while (offset + 8 <= body.length) {
      const stream = body[offset] === 2 ? 'stderr' : 'stdout';
      const size = body.readUInt32BE(offset + 4);
      push(body.subarray(offset + 8, offset + 8 + size).toString('utf8'), stream);
      offset += 8 + size;
    }
  }
  return lines.slice(-maxLines);
}

module.exports = { CALL_TIMEOUT_MS, READS, WRITES, TRANSPORTS, checkSocket, createDockerClient, dockerError, hostFromKeys, hostKeyFingerprint, parseLogs };
