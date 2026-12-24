'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const http = require('http');
const net = require('net');
const { Server: SshServer, utils: sshUtils } = require('ssh2');
const { createTunnel, createTunnelRegistry, hostKeyFingerprint, transportFromKeys } = require('./transport');

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const close = server => new Promise(resolve => server.close(() => resolve()));

/** The "database": answers every line with "echo:<line>". */
async function echoServer() {
  const server = net.createServer(socket => socket.on('data', data => socket.write(`echo:${data}`)));
  return { server, port: await listen(server) };
}

/** Sends one line through { host, port } and answers the reply. */
function roundTrip({ host, port }, line = 'ping') {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port }, () => socket.write(line));
    socket.once('data', data => { resolve(String(data)); socket.end(); });
    socket.once('error', reject);
  });
}

const rsa = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });

/** An SSH server that accepts user "kua" with password "pw" or the given public key, and forwards. */
async function sshServer({ clientPublicKey } = {}) {
  const hostKey = rsa().privateKey;
  const allowed = clientPublicKey ? sshUtils.parseKey(clientPublicKey) : null; // ssh2 reads PEM private keys, not SPKI public ones
  const forwarded = [];
  const server = new SshServer({ hostKeys: [hostKey] }, client => {
    client.on('error', () => {});
    client.on('authentication', context => {
      if (context.username !== 'kua') return context.reject();
      if (context.method === 'password' && context.password === 'pw') return context.accept();
      if (context.method === 'publickey' && allowed && context.key.data.equals(allowed.getPublicSSH())) {
        if (!context.signature) return context.accept();
        return allowed.verify(context.blob, context.signature, context.hashAlgo) === true ? context.accept() : context.reject();
      }
      return context.reject();
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        forwarded.push(`${info.destIP}:${info.destPort}`);
        const upstream = net.connect(info.destPort, info.destIP, () => {
          const channel = accept();
          channel.pipe(upstream).pipe(channel);
        });
        upstream.on('error', () => reject());
      });
    });
  });
  const port = await listen(server);
  // The fingerprint KUA computes from the key the server presents.
  const fingerprint = hostKeyFingerprint(sshUtils.parseKey(hostKey).getPublicSSH());
  return { server, port, fingerprint, forwarded };
}

test('transport keys: direct by default, each hop with its required fields and default port', () => {
  assert.equal(transportFromKeys({}), null);
  assert.equal(transportFromKeys({ DB_TRANSPORT: 'direct' }), null);
  assert.throws(() => transportFromKeys({ DB_TRANSPORT: 'vpn' }), { kind: 'invalid_profile' });
  assert.throws(() => transportFromKeys({ DB_TRANSPORT: 'ssh', DB_SSH_HOST: 'h' }), /DB_SSH_USER/);
  assert.throws(() => transportFromKeys({ DB_TRANSPORT: 'ssh', DB_SSH_HOST: 'h', DB_SSH_USER: 'u' }), /password or a private key/);
  assert.equal(transportFromKeys({ DB_TRANSPORT: 'ssh', DB_SSH_HOST: 'h', DB_SSH_USER: 'u', DB_SSH_PASSWORD: 'p' }).port, 22);
  assert.equal(transportFromKeys({ DB_TRANSPORT: 'socks', DB_PROXY_HOST: 'p' }).port, 1080);
  assert.equal(transportFromKeys({ DB_TRANSPORT: 'HTTP', DB_PROXY_HOST: 'p' }).port, 3128);
  assert.throws(() => transportFromKeys({ DB_TRANSPORT: 'socks' }), /DB_PROXY_HOST/);
  assert.throws(() => transportFromKeys({ DB_TRANSPORT: 'socks', DB_PROXY_HOST: 'p', DB_PROXY_PORT: '70000' }), { kind: 'invalid_profile' });
});

test('SSH: an unknown host key is refused with its fingerprint, a pinned one forwards, a changed one is refused', async () => {
  const database = await echoServer();
  const ssh = await sshServer();
  const target = { host: '127.0.0.1', port: database.port };
  const base = { kind: 'ssh', host: '127.0.0.1', port: ssh.port, user: 'kua', password: 'pw' };
  try {
    const unknown = createTunnel({ ...base, hostKey: null }, target);
    await assert.rejects(unknown.acquire(), error => error.kind === 'host_key_unknown' && error.fingerprint === ssh.fingerprint && error.hop === 'ssh');

    const changed = createTunnel({ ...base, hostKey: 'SHA256:somethingelse' }, target);
    await assert.rejects(changed.acquire(), error => error.kind === 'host_key_changed' && /changed/.test(error.message) && error.fingerprint === ssh.fingerprint);

    const pinned = createTunnel({ ...base, hostKey: ssh.fingerprint }, target);
    const endpoint = await pinned.acquire();
    assert.equal(endpoint.host, '127.0.0.1');
    assert.notEqual(endpoint.port, database.port);
    assert.equal(await roundTrip(endpoint, 'select 1'), 'echo:select 1');
    assert.equal(await roundTrip(endpoint, 'again'), 'echo:again');
    assert.ok(ssh.forwarded.every(destination => destination === `127.0.0.1:${database.port}`));
    pinned.release();
    pinned.close();
    assert.equal(pinned.open, false);
  } finally { await close(ssh.server); await close(database.server); }
});

test('SSH: a wrong password, an unreachable server and a private key, without secrets in the messages', async () => {
  const database = await echoServer();
  const key = rsa();
  const ssh = await sshServer({ clientPublicKey: key.privateKey });
  const target = { host: '127.0.0.1', port: database.port };
  try {
    const wrong = createTunnel({ kind: 'ssh', host: '127.0.0.1', port: ssh.port, user: 'kua', password: 'not-the-password', hostKey: ssh.fingerprint }, target);
    await assert.rejects(wrong.acquire(), error => error.kind === 'ssh_auth' && !error.message.includes('not-the-password'));

    const withKey = createTunnel({ kind: 'ssh', host: '127.0.0.1', port: ssh.port, user: 'kua', privateKey: key.privateKey, hostKey: ssh.fingerprint }, target);
    try { assert.equal(await roundTrip(await withKey.acquire()), 'echo:ping'); } finally { withKey.close(); }

    const badKey = createTunnel({ kind: 'ssh', host: '127.0.0.1', port: ssh.port, user: 'kua', privateKey: 'not a key', hostKey: ssh.fingerprint }, target);
    await assert.rejects(badKey.acquire(), { kind: 'invalid_profile' });

    const free = net.createServer(); const freePort = await listen(free); await close(free);
    const nowhere = createTunnel({ kind: 'ssh', host: '127.0.0.1', port: freePort, user: 'kua', password: 'pw' }, target);
    await assert.rejects(nowhere.acquire(), { kind: 'unreachable', hop: 'ssh' });
  } finally { await close(ssh.server); await close(database.server); }
});

/** A SOCKS5 proxy (RFC 1928/1929) that requires user "kua" and password "pw" when auth is on. */
async function socksProxy({ auth = true } = {}) {
  const requests = [];
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', greeting => {
      const methods = [...greeting.subarray(2)];
      if (auth && !methods.includes(0x02)) return socket.end(Buffer.from([0x05, 0xff]));
      socket.write(Buffer.from([0x05, auth ? 0x02 : 0x00]));
      const onRequest = request => {
        const type = request[3];
        let host; let offset;
        if (type === 0x01) { host = [...request.subarray(4, 8)].join('.'); offset = 8; } else if (type === 0x03) { host = String(request.subarray(5, 5 + request[4])); offset = 5 + request[4]; } else return socket.end();
        const port = request.readUInt16BE(offset);
        requests.push(`${host}:${port}`);
        const upstream = net.connect(port, host === 'localhost' ? '127.0.0.1' : host, () => {
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0]));
          socket.pipe(upstream).pipe(socket);
        });
        upstream.on('error', () => socket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])));
      };
      if (!auth) return socket.once('data', onRequest);
      socket.once('data', credentials => {
        const user = String(credentials.subarray(2, 2 + credentials[1]));
        const passwordLength = credentials[2 + credentials[1]];
        const password = String(credentials.subarray(3 + credentials[1], 3 + credentials[1] + passwordLength));
        const ok = user === 'kua' && password === 'pw';
        socket.write(Buffer.from([0x01, ok ? 0x00 : 0x01]));
        if (!ok) return socket.end();
        socket.once('data', onRequest);
      });
    });
  });
  return { server, port: await listen(server), requests };
}

test('SOCKS5: user and password, the proxy resolves the name, refusals are classified', async () => {
  const database = await echoServer();
  const proxy = await socksProxy();
  const open = await socksProxy({ auth: false });
  try {
    const tunnel = createTunnel({ kind: 'socks', host: '127.0.0.1', port: proxy.port, user: 'kua', password: 'pw' }, { host: 'localhost', port: database.port });
    assert.equal(await roundTrip(await tunnel.acquire(), 'hi'), 'echo:hi');
    assert.ok(proxy.requests.includes(`localhost:${database.port}`));
    tunnel.close();

    const anonymous = createTunnel({ kind: 'socks', host: '127.0.0.1', port: open.port }, { host: '127.0.0.1', port: database.port });
    assert.equal(await roundTrip(await anonymous.acquire()), 'echo:ping');
    anonymous.close();

    const wrong = createTunnel({ kind: 'socks', host: '127.0.0.1', port: proxy.port, user: 'kua', password: 'nope' }, { host: '127.0.0.1', port: database.port });
    await assert.rejects(wrong.acquire(), { kind: 'proxy_auth', hop: 'proxy' });
    const missing = createTunnel({ kind: 'socks', host: '127.0.0.1', port: proxy.port }, { host: '127.0.0.1', port: database.port });
    await assert.rejects(missing.acquire(), { kind: 'proxy_auth' });
    const closedPort = createTunnel({ kind: 'socks', host: '127.0.0.1', port: open.port }, { host: '127.0.0.1', port: 1 });
    await assert.rejects(closedPort.acquire(), { kind: 'unreachable' });
  } finally { await close(proxy.server); await close(open.server); await close(database.server); }
});

test('HTTP CONNECT: Basic authentication, 407 and refused tunnels', async () => {
  const database = await echoServer();
  const proxy = http.createServer((req, res) => res.writeHead(405).end());
  proxy.on('connect', (req, socket) => {
    socket.on('error', () => {});
    if (req.headers['proxy-authorization'] !== `Basic ${Buffer.from('kua:pw').toString('base64')}`) return socket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
    const [host, port] = req.url.split(':');
    if (Number(port) === 1) return socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    const upstream = net.connect(Number(port), host, () => { socket.write('HTTP/1.1 200 Connection Established\r\n\r\n'); socket.pipe(upstream).pipe(socket); });
    upstream.on('error', () => socket.end());
  });
  const proxyPort = await listen(proxy);
  try {
    const tunnel = createTunnel({ kind: 'http', host: '127.0.0.1', port: proxyPort, user: 'kua', password: 'pw' }, { host: '127.0.0.1', port: database.port });
    assert.equal(await roundTrip(await tunnel.acquire(), 'via http'), 'echo:via http');
    tunnel.close();
    await assert.rejects(createTunnel({ kind: 'http', host: '127.0.0.1', port: proxyPort, user: 'kua', password: 'x' }, { host: '127.0.0.1', port: database.port }).acquire(), { kind: 'proxy_auth' });
    await assert.rejects(createTunnel({ kind: 'http', host: '127.0.0.1', port: proxyPort, user: 'kua', password: 'pw' }, { host: '127.0.0.1', port: 1 }).acquire(), { kind: 'unreachable' });
  } finally {
    proxy.closeAllConnections?.();
    await close(proxy); await close(database.server);
  }
});

test('registry: the same settings share one tunnel, it listens on 127.0.0.1 only and closes when idle', async () => {
  const database = await echoServer();
  const proxy = await socksProxy({ auth: false });
  const registry = createTunnelRegistry({ idleMs: 50 });
  const transport = { kind: 'socks', host: '127.0.0.1', port: proxy.port, user: null, password: null };
  const target = { host: '127.0.0.1', port: database.port };
  try {
    const ports = await Promise.all([1, 2].map(() => registry.through(transport, target, async endpoint => {
      assert.equal(endpoint.host, '127.0.0.1');
      assert.equal(await roundTrip(endpoint), 'echo:ping');
      return endpoint.port;
    })));
    assert.equal(ports[0], ports[1]);
    assert.equal(registry.size, 1);
    // Without a transport the target is used as it is.
    assert.deepEqual(await registry.through(null, target, endpoint => endpoint), target);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(registry.size, 0);
    // A port bound to 127.0.0.1 refuses other addresses of this machine.
    const port = await registry.through(transport, target, async endpoint => endpoint.port);
    const external = Object.values(require('os').networkInterfaces()).flat().find(item => item && item.family === 'IPv4' && !item.internal);
    if (external) await assert.rejects(roundTrip({ host: external.address, port }));
    registry.closeAll();
  } finally { await close(proxy.server); await close(database.server); }
});
