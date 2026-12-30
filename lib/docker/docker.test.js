'use strict';
// Docker hosts (#197): the host keys, a fake Engine API on a Unix socket, the inventory and a
// container's detail, logs and stats; and the same API reached over SSH (direct-streamlocal) with
// the host key pinned first.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { createDockerClient, hostFromKeys, parseLogs } = require('./client');
const { candidates } = require('./detect');
const { readContainer, readDockerInventory, readLogs, readStats } = require('./inventory');

const frame = (stream, text) => { const body = Buffer.from(text); const head = Buffer.alloc(8); head[0] = stream; head.writeUInt32BE(body.length, 4); return Buffer.concat([head, body]); };

const ENGINE = {
  '/version': { Version: '27.3.1', ApiVersion: '1.47', Os: 'linux', Arch: 'amd64', Components: [{ Name: 'Engine' }] },
  '/info': { Name: 'build-01', OperatingSystem: 'Debian 12', NCPU: 4, MemTotal: 8e9, Driver: 'overlay2', SecurityOptions: ['name=seccomp'] },
  '/containers/json?all=1&size=0': [
    { Id: 'a'.repeat(64), Names: ['/shop-web-1'], Image: 'nginx:1.27', ImageID: 'sha256:img1', State: 'running', Status: 'Up 2 hours', Created: 1798000000, Ports: [{ IP: '0.0.0.0', PrivatePort: 80, PublicPort: 8080, Type: 'tcp' }], Labels: { 'com.docker.compose.project': 'shop', 'com.docker.compose.service': 'web' }, NetworkSettings: { Networks: { shop_default: {} } }, Mounts: [{ Type: 'volume', Name: 'shop_data', Destination: '/data', RW: true }] },
    { Id: 'b'.repeat(64), Names: ['/old-job'], Image: 'busybox', ImageID: 'sha256:img2', State: 'exited', Status: 'Exited (0)', Labels: {}, NetworkSettings: { Networks: {} }, Mounts: [] },
  ],
  '/images/json?all=0': [{ Id: 'sha256:img1', RepoTags: ['nginx:1.27'], Size: 190e6, Created: 1797000000 }, { Id: 'sha256:img3', RepoTags: ['<none>:<none>'], Size: 50e6 }],
  '/volumes': { Volumes: [{ Name: 'shop_data', Driver: 'local', Labels: { 'com.docker.compose.project': 'shop' } }, { Name: 'orphan', Driver: 'local' }] },
  '/networks': [{ Id: 'n1', Name: 'shop_default', Driver: 'bridge', IPAM: { Config: [{ Subnet: '172.20.0.0/16' }] } }],
  [`/containers/${'a'.repeat(64)}/json`]: { Id: 'a'.repeat(64), Name: '/shop-web-1', Config: { Image: 'nginx:1.27', Tty: false, Cmd: ['nginx', '--auth-token', 'tok-123', '-g', 'daemon off;'], Env: ['NGINX_PORT=80', 'API_TOKEN=s3cr3t', 'DB_PASSWORD=hunter2'], Labels: {} }, State: { Status: 'running', Running: true }, HostConfig: { Privileged: false, RestartPolicy: { Name: 'always' } }, Mounts: [], NetworkSettings: { Networks: {} } },
  [`/containers/${'a'.repeat(64)}/stats?stream=0&one-shot=1`]: { read: 'now', cpu_stats: { cpu_usage: { total_usage: 300 }, system_cpu_usage: 2000, online_cpus: 2 }, precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 }, memory_stats: { usage: 1000, limit: 4000, stats: { inactive_file: 200 } }, networks: { eth0: { rx_bytes: 10, tx_bytes: 20 } } },
};

/** A fake Engine API on a Unix socket; it records each request's method and path. */
async function fakeEngine() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-docker-'));
  const socket = path.join(dir, 'docker.sock');
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(`${req.method} ${req.url}`);
    if (req.url.startsWith(`/containers/${'a'.repeat(64)}/logs`)) {
      res.writeHead(200, { 'content-type': 'application/vnd.docker.multiplexed-stream' });
      return res.end(Buffer.concat([frame(1, '2026-12-26T01:00:00.000000000Z \x1b[32mready\x1b[0m\n'), frame(2, '2026-12-26T01:00:01.000000000Z warn: slow\n')]));
    }
    const body = ENGINE[req.url];
    if (!body) { res.writeHead(404, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ message: `No such thing: ${req.url}` })); }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise(resolve => server.listen(socket, resolve));
  return { socket, seen, close: () => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

test('host keys: a local socket or pipe, SSH with a password or key, TCP only with TLS unless local', () => {
  assert.deepEqual(hostFromKeys({}), { transport: 'local', socket: null });
  assert.equal(hostFromKeys({ DOCKER_SOCKET: '//./pipe/docker_engine' }).socket, '//./pipe/docker_engine');
  const ssh = hostFromKeys({ DOCKER_TRANSPORT: 'ssh', DOCKER_SSH_HOST: 'pve-docker', DOCKER_SSH_USER: 'kua', DOCKER_SSH_PRIVATE_KEY: 'KEY' });
  assert.deepEqual([ssh.ssh.port, ssh.socket], [22, '/var/run/docker.sock']);
  assert.equal(hostFromKeys({ DOCKER_TRANSPORT: 'tcp', DOCKER_HOST_URL: 'tcp://docker.lan:2376', DOCKER_TLS_CA: 'CA', DOCKER_TLS_CERT: 'C', DOCKER_TLS_KEY: 'K' }).url, 'https://docker.lan:2376');
  assert.equal(hostFromKeys({ DOCKER_TRANSPORT: 'tcp', DOCKER_HOST_URL: 'http://localhost:2375' }).tls, null);
  for (const bad of [
    { DOCKER_TRANSPORT: 'ftp' }, { DOCKER_SOCKET: 'relative/docker.sock' }, { DOCKER_TRANSPORT: 'ssh', DOCKER_SSH_HOST: 'h', DOCKER_SSH_USER: 'u' },
    { DOCKER_TRANSPORT: 'tcp', DOCKER_HOST_URL: 'http://docker.lan:2375' }, { DOCKER_TRANSPORT: 'tcp', DOCKER_HOST_URL: 'https://docker.lan:2376', DOCKER_TLS_CERT: 'C' },
    { DOCKER_TRANSPORT: 'tcp', DOCKER_HOST_URL: 'https://u:p@docker.lan:2376' },
  ]) assert.throws(() => hostFromKeys(bad), { kind: 'invalid_profile' }, JSON.stringify(bad));
  assert.ok(candidates({ env: {}, platform: 'linux', home: '/home/u' }).includes('/home/u/.colima/default/docker.sock'));
  assert.deepEqual(candidates({ env: {}, platform: 'win32', home: 'C:/u' }).slice(0, 1), ['//./pipe/docker_engine']);
});

test('logs: the runtime\'s frames and colours are taken out, stdout and stderr kept apart', () => {
  assert.deepEqual(parseLogs(Buffer.concat([frame(1, 'a\nb\n'), frame(2, '\x1b[31mboom\x1b[0m\n')])), [{ stream: 'stdout', at: null, text: 'a' }, { stream: 'stdout', at: null, text: 'b' }, { stream: 'stderr', at: null, text: 'boom' }]);
  assert.deepEqual(parseLogs(Buffer.from('2026-12-26T01:00:00-03:00 plain tty line\n'), { tty: true }), [{ stream: 'stdout', at: '2026-12-26T01:00:00-03:00', text: 'plain tty line' }]);
});

test('a local host: the inventory, a container masked, its logs and stats; only GETs are sent', async () => {
  const engine = await fakeEngine();
  try {
    const client = createDockerClient({ transport: 'local', socket: engine.socket });
    const inventory = await readDockerInventory(client.read);
    assert.deepEqual(inventory.server, { engine: 'docker', version: '27.3.1', apiVersion: '1.47', os: 'Debian 12', arch: 'amd64', kernel: null, name: 'build-01', cpus: 4, memoryBytes: 8e9, storageDriver: 'overlay2', rootless: false, swarm: false });
    assert.deepEqual(inventory.totals, { containers: 2, running: 1, stopped: 1, paused: 0, images: 2, imageBytes: 240e6, danglingImages: 1, volumes: 2, unusedVolumes: 1, networks: 1 });
    assert.deepEqual(inventory.compose, [{ name: 'shop', services: ['web'], running: 1, total: 1 }]);
    assert.equal(inventory.images.items[0].containers, 1);
    const detail = await readContainer(client.read, 'a'.repeat(64));
    assert.deepEqual(detail.env, [{ name: 'NGINX_PORT', value: '80' }, { name: 'API_TOKEN', value: '[masked]' }, { name: 'DB_PASSWORD', value: '[masked]' }]);
    assert.ok(!JSON.stringify(detail).includes('s3cr3t'));
    assert.equal(detail.command, 'nginx --auth-token [masked] -g daemon off;');
    const logs = await readLogs(client.read, 'a'.repeat(64), { tail: 50 });
    assert.deepEqual(logs.lines, [{ stream: 'stdout', at: '2026-12-26T01:00:00.000000000Z', text: 'ready' }, { stream: 'stderr', at: '2026-12-26T01:00:01.000000000Z', text: 'warn: slow' }]);
    assert.ok(engine.seen.some(line => line.includes('/logs?stdout=1&stderr=1&tail=50&since=0&timestamps=1')));
    assert.deepEqual(await readStats(client.read, 'a'.repeat(64)), { read: 'now', cpuPercent: 40, memoryBytes: 800, memoryLimitBytes: 4000, pids: null, network: { rxBytes: 10, txBytes: 20 }, blockIo: { readBytes: 0, writeBytes: 0 } });
    await assert.rejects(readContainer(client.read, 'missing'), { kind: 'not_found' });
    await assert.rejects(client.read('container', { id: '../../images/create' }), { kind: 'invalid_request' });
    await assert.rejects(client.read('start', { id: 'x' }), { kind: 'policy' });
    assert.ok(engine.seen.every(line => line.startsWith('GET ')), 'read-only');
    await assert.rejects(createDockerClient({ transport: 'local', socket: path.join(os.tmpdir(), 'kua-no-such.sock') }).read('ping'), { kind: 'unreachable' });
  } finally { engine.close(); }
});

test('an SSH host: the remote socket over direct-streamlocal, after the host key is pinned', async () => {
  const { Server, utils } = require('ssh2');
  const engine = await fakeEngine();
  const hostKey = utils.generateKeyPairSync('ed25519').private;
  const opened = [];
  // direct-streamlocal is OpenSSH's own extension: ssh2 asks for it only of a server that says it is one.
  const server = new Server({ hostKeys: [hostKey], ident: 'OpenSSH_9.6' }, connection => {
    connection.on('authentication', ctx => (ctx.method === 'password' && ctx.username === 'kua' && ctx.password === 'pw' ? ctx.accept() : ctx.reject(['password'])));
    connection.on('ready', () => {
      connection.on('openssh.streamlocal', (accept, reject, info) => {
        opened.push(info.socketPath);
        if (info.socketPath !== '/var/run/docker.sock') return reject();
        const channel = accept();
        const upstream = net.connect(engine.socket);
        channel.pipe(upstream).pipe(channel);
      });
    });
    connection.on('error', () => {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const keys = { DOCKER_TRANSPORT: 'ssh', DOCKER_SSH_HOST: '127.0.0.1', DOCKER_SSH_PORT: String(server.address().port), DOCKER_SSH_USER: 'kua', DOCKER_SSH_PASSWORD: 'pw' };
  try {
    const unknown = await createDockerClient(hostFromKeys(keys)).session(read => read('version')).catch(error => error);
    assert.equal(unknown.kind, 'host_key_unknown');
    assert.match(unknown.fingerprint, /^SHA256:/);
    const inventory = await createDockerClient(hostFromKeys({ ...keys, DOCKER_SSH_HOST_KEY: unknown.fingerprint })).session(read => readDockerInventory(read));
    assert.equal(inventory.totals.containers, 2);
    assert.ok(opened.length >= 6 && opened.every(socketPath => socketPath === '/var/run/docker.sock'));
    const wrongPassword = await createDockerClient(hostFromKeys({ ...keys, DOCKER_SSH_PASSWORD: 'no', DOCKER_SSH_HOST_KEY: unknown.fingerprint })).session(read => read('ping')).catch(error => error);
    assert.equal(wrongPassword.kind, 'ssh_auth');
  } finally {
    server.close();
    engine.close();
  }
});
