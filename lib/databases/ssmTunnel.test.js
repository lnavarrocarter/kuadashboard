'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const net = require('net');
const childProcess = require('child_process');
const { createSsmTunnel, ssmTransportFromKeys, DOCUMENT } = require('./ssmTunnel');
const { createTunnelRegistry, transportFromKeys } = require('./transport');

// Stands in for session-manager-plugin: listens on localPortNumber and forwards to host:portNumber.
const FORWARDER = `
const net = require('net');
const { Parameters: p } = JSON.parse(process.argv[1]);
net.createServer(local => { const remote = net.connect(Number(p.portNumber[0]), p.host[0]); local.pipe(remote).pipe(local); local.on('error', () => {}); remote.on('error', () => local.destroy()); })
  .listen(Number(p.localPortNumber[0]), '127.0.0.1');
`;
const fakePlugin = calls => (binary, args, options) => {
  calls.push({ binary, args, env: options.env });
  return childProcess.spawn(process.execPath, ['-e', FORWARDER, args[4]], { stdio: options.stdio });
};

function fakeSdk(log, { fail } = {}) {
  class SSMClient {
    constructor(config) { log.push(['client', config.region]); }
    async send(command) {
      log.push([command.name, command.input]);
      if (command.name === 'StartSession' && fail) throw fail;
      return command.name === 'StartSession' ? { SessionId: 'sess-1', TokenValue: 'secret-token', StreamUrl: 'wss://x' } : {};
    }
    destroy() { log.push(['destroy']); }
  }
  const command = name => class { constructor(input) { this.name = name; this.input = input; } };
  return () => ({ SSMClient, StartSessionCommand: command('StartSession'), TerminateSessionCommand: command('TerminateSession') });
}

const resolveAwsConfig = async () => ({ region: 'eu-west-1', credentials: { accessKeyId: 'AKID', secretAccessKey: 'SECRET', sessionToken: 'TOKEN' } });

test('keys: an instance id, the AWS profile and an optional region', () => {
  assert.deepEqual(transportFromKeys({ DB_TRANSPORT: 'ssm', DB_SSM_TARGET: 'i-0123456789abcdef0', DB_AWS_PROFILE: 'aws-1' }), { kind: 'ssm', target: 'i-0123456789abcdef0', profile: 'aws-1', region: null });
  assert.equal(ssmTransportFromKeys({ DB_SSM_TARGET: 'mi-0123456789abcdef0', DB_AWS_PROFILE: 'p', DB_AWS_REGION: 'sa-east-1' }).region, 'sa-east-1');
  for (const bad of [{ DB_SSM_TARGET: 'web-1', DB_AWS_PROFILE: 'p' }, { DB_SSM_TARGET: 'i-0123456789abcdef0' }, { DB_SSM_TARGET: 'i-0123456789abcdef0', DB_AWS_PROFILE: 'p', DB_AWS_REGION: 'x' }]) {
    assert.throws(() => ssmTransportFromKeys(bad), { kind: 'invalid_profile' });
  }
});

test('the tunnel forwards a local port to the database through the plugin, shares it, and ends the session when idle', async () => {
  const database = net.createServer(socket => socket.on('data', data => socket.end(`echo:${data}`)));
  await new Promise(resolve => database.listen(0, '127.0.0.1', resolve));
  const log = [];
  const calls = [];
  let closed = 0;
  const transport = { kind: 'ssm', target: 'i-0123456789abcdef0', profile: 'aws-1', region: null };
  const tunnel = createSsmTunnel(transport, { host: '127.0.0.1', port: database.address().port }, { resolveAwsConfig, sdk: fakeSdk(log), spawn: fakePlugin(calls), idleMs: 50, onClose: () => closed++ });
  try {
    const endpoint = await tunnel.acquire();
    const again = await tunnel.acquire();
    assert.deepEqual(again, endpoint);
    const reply = await new Promise((resolve, reject) => {
      const socket = net.connect(endpoint.port, endpoint.host, () => socket.write('ping'));
      let data = '';
      socket.on('data', chunk => { data += chunk; });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    assert.equal(reply, 'echo:ping');
    const start = log.find(([name]) => name === 'StartSession')[1];
    assert.equal(start.Target, 'i-0123456789abcdef0');
    assert.equal(start.DocumentName, DOCUMENT);
    assert.deepEqual(start.Parameters.portNumber, [String(database.address().port)]);
    assert.deepEqual(start.Parameters.localPortNumber, [String(endpoint.port)]);
    assert.equal(log.filter(([name]) => name === 'StartSession').length, 1);
    assert.equal(calls[0].binary, 'session-manager-plugin');
    assert.equal(calls[0].args[1], 'eu-west-1');
    assert.equal(calls[0].args[5], 'https://ssm.eu-west-1.amazonaws.com');
    assert.equal(calls[0].env.AWS_SESSION_TOKEN, 'TOKEN');
    tunnel.release();
    tunnel.release();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(closed, 1);
    assert.deepEqual(log.find(([name]) => name === 'TerminateSession')[1], { SessionId: 'sess-1' });
  } finally {
    tunnel.close();
    database.close();
  }
});

test('errors say what to fix: no plugin, no permission, an instance without the agent, a plugin that never listens', async () => {
  const transport = { kind: 'ssm', target: 'i-0123456789abcdef0', profile: 'aws-1', region: 'eu-west-1' };
  const target = { host: 'db.internal', port: 5432 };
  const missing = createSsmTunnel(transport, target, { resolveAwsConfig, sdk: fakeSdk([]), pluginBinary: 'kua-no-such-plugin-binary' });
  await assert.rejects(missing.acquire(), error => error.kind === 'unsupported' && /session-manager-plugin/.test(error.message));
  const denied = createSsmTunnel(transport, target, { resolveAwsConfig, sdk: fakeSdk([], { fail: Object.assign(new Error('no'), { name: 'AccessDeniedException' }) }) });
  await assert.rejects(denied.acquire(), error => error.kind === 'forbidden' && /ssm:StartSession/.test(error.message));
  const offline = createSsmTunnel(transport, target, { resolveAwsConfig, sdk: fakeSdk([], { fail: Object.assign(new Error('x'), { name: 'TargetNotConnected' }) }) });
  await assert.rejects(offline.acquire(), error => error.kind === 'unreachable' && /SSM agent/.test(error.message));
  const log = [];
  const silent = createSsmTunnel(transport, target, { resolveAwsConfig, sdk: fakeSdk(log), readyMs: 400, spawn: () => childProcess.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: ['ignore', 'pipe', 'pipe'] }) });
  await assert.rejects(silent.acquire(), { kind: 'timeout' });
  assert.ok(log.some(([name]) => name === 'TerminateSession'));
});

test('the registry runs SSM tunnels with its own options and reuses them per settings', async () => {
  const database = net.createServer(socket => socket.end('hi'));
  await new Promise(resolve => database.listen(0, '127.0.0.1', resolve));
  const log = [];
  const registry = createTunnelRegistry({ ssm: { resolveAwsConfig, sdk: fakeSdk(log), spawn: fakePlugin([]) } });
  const transport = { kind: 'ssm', target: 'i-0123456789abcdef0', profile: 'aws-1', region: null };
  try {
    const first = await registry.through(transport, { host: '127.0.0.1', port: database.address().port }, async endpoint => endpoint.port);
    const second = await registry.through(transport, { host: '127.0.0.1', port: database.address().port }, async endpoint => endpoint.port);
    assert.equal(first, second);
    assert.equal(registry.size, 1);
  } finally {
    registry.closeAll();
    database.close();
  }
});
