'use strict';
// /api/cloud/docker (#197): detection picks the socket of a local host, the test answers the
// fingerprint of an unknown SSH key, the inventory is cached, and secrets never come back.

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createDockerRouter, readDockerKeys } = require('./docker');

async function serve(options) {
  const app = express();
  app.use(express.json());
  app.use('/api/cloud/docker', createDockerRouter(options));
  const server = await new Promise(resolve => { const instance = app.listen(0, () => resolve(instance)); });
  const request = async (path, { method = 'GET', headers = {}, body } = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/cloud/docker${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: response.status, body: await response.json() };
  };
  return { request, close: () => new Promise(resolve => server.close(resolve)) };
}

const fakeClient = (seen, answers = {}) => host => ({
  session: async fn => {
    seen.push(host);
    return fn(async (name, input) => {
      if (answers[name] instanceof Error) throw answers[name];
      if (name === 'version') return { Version: '27.3.1', ApiVersion: '1.47', Os: 'linux', Components: [{ Name: 'Engine' }] };
      if (name === 'containers') return [{ Id: 'c1', Names: ['/web'], Image: 'nginx', State: 'running', Labels: {} }];
      if (name === 'container') return { Id: input.id, Name: '/web', Config: { Env: ['TOKEN=x', 'PORT=80'] }, State: {}, HostConfig: {} };
      return name === 'volumes' ? { Volumes: [] } : [];
    });
  },
});

test('a local host left to detection uses the first socket that answers; none says how to start one', async () => {
  const seen = [];
  let sockets = [{ socket: '/var/run/docker.sock', state: 'denied' }, { socket: '/run/user/1000/podman/podman.sock', state: 'ok' }];
  let clock = 0;
  const app = await serve({ readKeys: async id => (id === 'local' ? { DOCKER_TRANSPORT: 'local' } : null), detect: async () => sockets, createClient: fakeClient(seen), now: () => clock });
  try {
    const first = await app.request('/inventory', { headers: { 'X-Profile-Id': 'local' } });
    assert.equal(first.status, 200);
    assert.equal(first.body.totals.running, 1);
    assert.equal(seen[0].socket, '/run/user/1000/podman/podman.sock');
    assert.equal((await app.request('/inventory', { headers: { 'X-Profile-Id': 'local' } })).body.cached, true);
    clock = 20000;
    sockets = [{ socket: '/var/run/docker.sock', state: 'denied' }];
    const denied = await app.request('/inventory', { headers: { 'X-Profile-Id': 'local' } });
    assert.deepEqual([denied.status, denied.body.code], [403, 'forbidden']);
    assert.match(denied.body.error, /docker group/);
    const detail = await app.request('/containers/web', { headers: { 'X-Profile-Id': 'local' } }).catch(error => error);
    assert.equal(detail.status, 403);
    sockets = [{ socket: '/var/run/docker.sock', state: 'ok' }];
    const env = (await app.request('/containers/web', { headers: { 'X-Profile-Id': 'local' } })).body.env;
    assert.deepEqual(env, [{ name: 'TOKEN', value: '[masked]' }, { name: 'PORT', value: '80' }]);
  } finally { await app.close(); }
});

test('the test answers the fingerprint of an unknown SSH key, keeps stored secrets, and is person-only', async () => {
  const seen = [];
  const unknown = Object.assign(new Error('The SSH host key of pve is not pinned yet (SHA256:abc).'), { kind: 'host_key_unknown', fingerprint: 'SHA256:abc' });
  const keys = { DOCKER_TRANSPORT: 'ssh', DOCKER_SSH_HOST: 'pve', DOCKER_SSH_USER: 'kua', DOCKER_SSH_PASSWORD: 'stored-pw' };
  const app = await serve({ readKeys: async () => keys, detect: async () => [], createClient: host => (host.ssh.hostKey ? fakeClient(seen)(host) : { session: async () => { throw unknown; } }) });
  try {
    const first = await app.request('/test', { method: 'POST', body: { keys } });
    assert.deepEqual([first.status, first.body.code, first.body.fingerprint], [409, 'host_key_unknown', 'SHA256:abc']);
    const pinned = await app.request('/test', { method: 'POST', body: { profileId: 'p1', keys: { DOCKER_SSH_HOST_KEY: 'SHA256:abc', DOCKER_SSH_PASSWORD: '' } } });
    assert.deepEqual([pinned.status, pinned.body.engine, pinned.body.version], [200, 'docker', '27.3.1']);
    assert.equal(seen[0].ssh.password, 'stored-pw');
    assert.ok(!JSON.stringify(pinned.body).includes('stored-pw'));
    const agent = await app.request('/test', { method: 'POST', headers: { 'X-KUA-Actor': 'mcp' }, body: { keys } });
    assert.equal(agent.status, 403);
    const plainTcp = await app.request('/test', { method: 'POST', body: { keys: { DOCKER_TRANSPORT: 'tcp', DOCKER_HOST_URL: 'tcp://docker.lan:2375' } } });
    assert.deepEqual([plainTcp.status, plainTcp.body.code], [400, 'invalid_profile']);
  } finally { await app.close(); }
});

test('only Docker profiles are Docker hosts', async () => {
  const store = { listProfiles: async () => [{ id: 'd', provider: 'docker' }, { id: 'm', provider: 'mysql' }], getRawKeys: async id => ({ id }) };
  assert.deepEqual(await readDockerKeys('d', store), { id: 'd' });
  await assert.rejects(readDockerKeys('m', store), { kind: 'not_found' });
  await assert.rejects(readDockerKeys('', store), { kind: 'invalid_profile' });
});

test('AI agents read a host within its DOCKER_AI_ACCESS, also from the cache; the Advisor is scoped per host', async () => {
  const seen = [];
  let access = 'inventory';
  const recorded = [];
  const posture = () => ({ list: () => [], now: () => 0, record: scope => recorded.push(scope), alertAcceptances: () => {}, cacheLatest: () => {} });
  const app = await serve({ readKeys: async () => ({ DOCKER_TRANSPORT: 'local', DOCKER_SOCKET: '/s.sock', DOCKER_AI_ACCESS: access }), detect: async () => [], createClient: fakeClient(seen), posture, listHosts: async () => [{ id: 'h1', name: 'laptop', transport: 'local', aiAccess: access }] });
  const agent = { 'X-Profile-Id': 'h1', 'X-KUA-Actor': 'mcp' };
  try {
    assert.equal((await app.request('/inventory', { headers: { 'X-Profile-Id': 'h1' } })).status, 200);
    assert.equal((await app.request('/inventory', { headers: agent })).status, 200);
    assert.equal((await app.request('/containers/web', { headers: agent })).status, 200);
    const logs = await app.request('/containers/web/logs', { headers: agent });
    assert.deepEqual([logs.status, logs.body.code], [403, 'policy']);
    access = 'off';
    const cached = await app.request('/inventory', { headers: agent });
    assert.deepEqual([cached.status, cached.body.code], [403, 'policy'], 'the cache does not bypass the policy');
    assert.equal((await app.request('/advisor', { headers: agent })).status, 403);
    access = 'inventory';
    const advisor = await app.request('/advisor', { headers: { 'X-Profile-Id': 'h1' } });
    assert.equal(advisor.status, 200);
    assert.ok(Array.isArray(advisor.body.findings));
    assert.equal(advisor.body.posture.acceptanceScope, 'docker:h1');
    assert.deepEqual(recorded, ['docker:h1:engine']);
    assert.equal((await app.request('/advisor', { headers: { 'X-Profile-Id': 'h1' } })).body.fromCache, true);
    assert.deepEqual((await app.request('/hosts')).body.hosts, [{ id: 'h1', name: 'laptop', transport: 'local', aiAccess: 'inventory' }]);
  } finally { await app.close(); }
});

test('a host is edited without its secrets coming back, and only by the person', async () => {
  const app = await serve({ readKeys: async () => ({ DOCKER_TRANSPORT: 'ssh', DOCKER_SSH_HOST: 'pve', DOCKER_SSH_USER: 'kua', DOCKER_SSH_PRIVATE_KEY: 'KEY', DOCKER_AI_ACCESS: 'logs' }), detect: async () => [] });
  try {
    const person = await app.request('/connection', { headers: { 'X-Profile-Id': 'h1' } });
    assert.deepEqual(person.body, { settings: { DOCKER_TRANSPORT: 'ssh', DOCKER_SSH_HOST: 'pve', DOCKER_SSH_USER: 'kua', DOCKER_AI_ACCESS: 'logs' }, secrets: ['DOCKER_SSH_PRIVATE_KEY'] });
    assert.equal((await app.request('/connection', { headers: { 'X-Profile-Id': 'h1', 'X-KUA-Actor': 'mcp' } })).status, 403);
  } finally { await app.close(); }
});
