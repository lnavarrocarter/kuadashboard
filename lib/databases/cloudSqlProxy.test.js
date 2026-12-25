'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const childProcess = require('child_process');
const { cloudSqlProxyFromKeys, createCloudSqlProxyTunnel } = require('./cloudSqlProxy');
const { transportFromKeys } = require('./transport');

// Stands in for cloud-sql-proxy: listens on --port and forwards to the database given in TARGET_PORT.
const FAKE_PROXY = `
const net = require('net');
const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
net.createServer(local => { const remote = net.connect(Number(process.env.TARGET_PORT), '127.0.0.1'); local.pipe(remote).pipe(local); remote.on('error', () => local.destroy()); }).listen(port, '127.0.0.1');
`;

test('keys: the connection name, the GCP profile, private IP, and IAM done by the proxy', () => {
  assert.deepEqual(transportFromKeys({ DB_TRANSPORT: 'cloudsql-proxy', DB_CLOUDSQL_INSTANCE: 'acme-prod:europe-west1:shop', DB_GCP_PROFILE: 'local:dev', DB_AUTH: 'gcp-iam' }),
    { kind: 'cloudsql-proxy', instance: 'acme-prod:europe-west1:shop', profile: 'local:dev', privateIp: false, autoIam: true });
  assert.equal(cloudSqlProxyFromKeys({ DB_CLOUDSQL_INSTANCE: 'example.com:acme-co:us-central1:db', DB_GCP_PROFILE: 'sa', DB_CLOUDSQL_PRIVATE_IP: 'true' }).privateIp, true);
  for (const bad of [{ DB_CLOUDSQL_INSTANCE: 'shop', DB_GCP_PROFILE: 'p' }, { DB_CLOUDSQL_INSTANCE: 'acme-prod:europe-west1:shop' }]) {
    assert.throws(() => cloudSqlProxyFromKeys(bad), { kind: 'invalid_profile' });
  }
});

test('the proxy listens on a free local port, gets the token from its environment (never its arguments), and restarts when the token ages', async () => {
  const database = net.createServer(socket => socket.end('pong'));
  await new Promise(resolve => database.listen(0, '127.0.0.1', resolve));
  const spawned = [];
  let clock = 0;
  let tokens = 0;
  const tunnel = createCloudSqlProxyTunnel({ kind: 'cloudsql-proxy', instance: 'acme-prod:europe-west1:shop', profile: 'local:dev', privateIp: true, autoIam: true }, {
    token: async ({ iam }) => { assert.equal(iam.profile, 'local:dev'); tokens++; return `ya29.token-${tokens}`; },
    spawn: (binary, args, options) => {
      spawned.push({ binary, args, token: options.env.CSQL_PROXY_TOKEN });
      return childProcess.spawn(process.execPath, ['-e', FAKE_PROXY, '--', ...args], { stdio: options.stdio, env: { ...options.env, TARGET_PORT: String(database.address().port) } });
    },
    now: () => clock,
    idleMs: 10_000,
  });
  try {
    const endpoint = await tunnel.acquire();
    const reply = await new Promise((resolve, reject) => { const socket = net.connect(endpoint.port, endpoint.host); let data = ''; socket.on('data', chunk => { data += chunk; }); socket.on('end', () => resolve(data)); socket.on('error', reject); });
    assert.equal(reply, 'pong');
    assert.equal(spawned[0].binary, 'cloud-sql-proxy');
    assert.deepEqual(spawned[0].args, ['acme-prod:europe-west1:shop', '--address', '127.0.0.1', '--port', String(endpoint.port), '--private-ip', '--auto-iam-authn']);
    assert.equal(spawned[0].token, 'ya29.token-1');
    assert.ok(!spawned[0].args.join(' ').includes('ya29'));
    tunnel.release();
    // Within 45 minutes the same proxy serves; after, it restarts with a fresh token.
    clock = 30 * 60 * 1000;
    assert.deepEqual(await tunnel.acquire(), endpoint);
    tunnel.release();
    clock = 50 * 60 * 1000;
    await tunnel.acquire();
    tunnel.release();
    assert.equal(spawned.length, 2);
    assert.equal(spawned[1].token, 'ya29.token-2');
  } finally {
    tunnel.close();
    database.close();
  }
});

test('errors: the proxy not installed, and a profile without roles/cloudsql.client', async () => {
  const transport = { kind: 'cloudsql-proxy', instance: 'acme-prod:europe-west1:shop', profile: 'sa', privateIp: false, autoIam: false };
  const missing = createCloudSqlProxyTunnel(transport, { token: async () => 't', binary: 'kua-no-such-cloud-sql-proxy' });
  await assert.rejects(missing.acquire(), error => error.kind === 'unsupported' && /cloud-sql-proxy v2/.test(error.message));
  const denied = createCloudSqlProxyTunnel(transport, {
    token: async () => 't',
    spawn: (binary, args, options) => childProcess.spawn(process.execPath, ['-e', 'process.stderr.write("failed to connect: googleapi: Error 403: NOT_AUTHORIZED\\n"); process.exit(1)'], { stdio: options.stdio }),
  });
  await assert.rejects(denied.acquire(), error => error.kind === 'forbidden' && /roles\/cloudsql.client/.test(error.message));
});
