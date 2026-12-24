'use strict';
// MySQL and MariaDB through an SSH tunnel and a SOCKS5 proxy (#545) against real servers. Skipped
// unless KUA_MYSQL_IT names them (see lib/mysql/changes.integration.test.js). The SSH server and
// the proxy run in this process, so CI needs no extra container.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const net = require('net');
const { Server: SshServer, utils: sshUtils } = require('ssh2');
const { createMysqlClient } = require('../mysql/client');
const { createTunnelRegistry, hostKeyFingerprint, transportFromKeys } = require('./transport');

const SERVERS = String(process.env.KUA_MYSQL_IT || '').split(',').map(item => item.trim()).filter(Boolean).map(item => {
  const [name, address] = item.split('=');
  const [host, port] = address.split(':');
  return { name, host, port: Number(port) };
});
const ROOT_PASSWORD = process.env.KUA_MYSQL_IT_ROOT_PASSWORD || '';
// The CI servers present self-signed certificates; the TLS modes themselves are tested in client.test.js.
const insecureConnect = options => require('mysql2/promise').createConnection({ ...options, ssl: { rejectUnauthorized: false } });
const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));

async function sshServer() {
  const hostKey = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } }).privateKey;
  const forwarded = [];
  const server = new SshServer({ hostKeys: [hostKey] }, client => {
    client.on('error', () => {});
    client.on('authentication', context => (context.method === 'password' && context.username === 'kua' && context.password === 'pw' ? context.accept() : context.reject()));
    client.on('ready', () => client.on('tcpip', (accept, reject, info) => {
      forwarded.push(`${info.destIP}:${info.destPort}`);
      const upstream = net.connect(info.destPort, info.destIP, () => { const channel = accept(); channel.pipe(upstream).pipe(channel); });
      upstream.on('error', () => reject());
    }));
  });
  return { server, port: await listen(server), forwarded, fingerprint: hostKeyFingerprint(sshUtils.parseKey(hostKey).getPublicSSH()) };
}

async function socksProxy() {
  const requests = [];
  const server = net.createServer(socket => {
    socket.on('error', () => {});
    socket.once('data', () => {
      socket.write(Buffer.from([0x05, 0x00]));
      socket.once('data', request => {
        const host = request[3] === 0x01 ? [...request.subarray(4, 8)].join('.') : String(request.subarray(5, 5 + request[4]));
        const port = request.readUInt16BE(request[3] === 0x01 ? 8 : 5 + request[4]);
        requests.push(`${host}:${port}`);
        const upstream = net.connect(port, host, () => { socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 0, 0, 0, 0, 0, 0])); socket.pipe(upstream).pipe(socket); });
        upstream.on('error', () => socket.end(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])));
      });
    });
  });
  return { server, port: await listen(server), requests };
}

for (const server of SERVERS) {
  test(`${server.name} through an SSH tunnel and a SOCKS5 proxy`, async () => {
    const ssh = await sshServer();
    const socks = await socksProxy();
    const tunnels = createTunnelRegistry({ idleMs: 100 });
    const base = { host: server.host, port: server.port, user: 'root', password: ROOT_PASSWORD, tls: 'verify', policy: { level: 1 } };
    try {
      // An unknown host key is refused before any byte reaches the database.
      const unpinned = transportFromKeys({ DB_TRANSPORT: 'ssh', DB_SSH_HOST: '127.0.0.1', DB_SSH_PORT: String(ssh.port), DB_SSH_USER: 'kua', DB_SSH_PASSWORD: 'pw' });
      await assert.rejects(createMysqlClient({ ...base, transport: unpinned }, { connect: insecureConnect, tunnels }).testConnection(), { kind: 'host_key_unknown' });
      assert.deepEqual(ssh.forwarded, []);

      const viaSsh = createMysqlClient({ ...base, transport: { ...unpinned, hostKey: ssh.fingerprint } }, { connect: insecureConnect, tunnels });
      const first = await viaSsh.testConnection();
      assert.match(first.version, /\d+\.\d+/);
      // Reads run through the tunnel too, and a second session reuses it.
      const [{ answer }] = await viaSsh.session(query => query('SELECT 41 + 1 AS answer'));
      assert.equal(Number(answer), 42);
      assert.equal(tunnels.size, 1);
      assert.ok(ssh.forwarded.length >= 2 && ssh.forwarded.every(destination => destination === `${server.host}:${server.port}`));

      const viaSocks = createMysqlClient({ ...base, transport: transportFromKeys({ DB_TRANSPORT: 'socks', DB_PROXY_HOST: '127.0.0.1', DB_PROXY_PORT: String(socks.port) }) }, { connect: insecureConnect, tunnels });
      assert.equal((await viaSocks.testConnection()).version, first.version);
      assert.ok(socks.requests.includes(`${server.host}:${server.port}`));

      // Idle tunnels close by themselves.
      await new Promise(resolve => setTimeout(resolve, 300));
      assert.equal(tunnels.size, 0);
    } finally {
      tunnels.closeAll();
      await new Promise(resolve => ssh.server.close(resolve));
      await new Promise(resolve => socks.server.close(resolve));
    }
  });
}
