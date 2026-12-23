'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { createMysqlRouter, resolveMysqlProfile } = require('./mysql');

async function serve(options) {
  const app = express();
  app.use('/api/cloud/mysql', createMysqlRouter(options));
  const server = await new Promise(resolve => { const instance = app.listen(0, () => resolve(instance)); });
  const request = async (path, headers = {}) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/cloud/mysql${path}`, { headers });
    return { status: response.status, body: await response.json() };
  };
  return { request, close: () => new Promise(resolve => server.close(resolve)) };
}

const profileOf = (extra = {}) => ({ host: 'db', user: 'kua_ro', password: 'never-shown', tls: 'verify', ca: null, policy: { level: 1, id: 'structure', production: false, writeApproval: 'kua-ui' }, ...extra });

test('profiles need a host and a user, keep TLS on by default and carry the agent policy', async () => {
  const store = keys => ({ getRawKeys: async id => (id === 'p1' ? keys : null) });
  await assert.rejects(resolveMysqlProfile('', store({})), { kind: 'invalid_profile' });
  await assert.rejects(resolveMysqlProfile('missing', store({})), { kind: 'not_found' });
  await assert.rejects(resolveMysqlProfile('p1', store({ MYSQL_HOST: 'db' })), /MYSQL_USER/);
  await assert.rejects(resolveMysqlProfile('p1', store({ MYSQL_HOST: 'db', MYSQL_USER: 'u', MYSQL_TLS: 'insecure' })), { kind: 'invalid_profile' });
  const profile = await resolveMysqlProfile('p1', store({ MYSQL_HOST: 'db', MYSQL_PORT: '3307', MYSQL_USER: 'kua_ro', MYSQL_PASSWORD: 'pw', MYSQL_AI_LEVEL: '1' }));
  assert.deepEqual(profile, { host: 'db', port: 3307, user: 'kua_ro', password: 'pw', tls: 'verify', ca: null, policy: { level: 1, id: 'structure', production: false, writeApproval: 'kua-ui' } });
});

test('the overview is read with the profile, cached 30 s, read again on refresh, and never shows the password', async () => {
  let clock = 1_000_000;
  const reads = [];
  const subject = await serve({
    resolveProfile: async id => profileOf({ id }),
    createClient: profile => ({ session: profile.id }),
    overview: async session => { reads.push(session); return { server: { version: '8.4.3', engine: 'mysql' }, schemas: { available: true, items: [] }, tables: { available: true, items: [] } }; },
    now: () => clock,
  });
  try {
    const first = await subject.request('/overview', { 'X-Profile-Id': 'p1' });
    assert.equal(first.status, 200);
    assert.equal(first.body.server.version, '8.4.3');
    assert.equal(first.body.policy.level, 1);
    assert.ok(!JSON.stringify(first.body).includes('never-shown'));
    assert.equal((await subject.request('/overview', { 'X-Profile-Id': 'p1' })).body.cached, true);
    await subject.request('/overview?refresh=1', { 'X-Profile-Id': 'p1' });
    clock += 31_000;
    await subject.request('/overview', { 'X-Profile-Id': 'p1' });
    await subject.request('/overview', { 'X-Profile-Id': 'p2' });
    assert.deepEqual(reads, ['p1', 'p1', 'p1', 'p2']);
  } finally { await subject.close(); }
});

test('a cached answer carries the agent level stored now, not the one of the first read', async () => {
  let level = 1;
  const subject = await serve({
    resolveProfile: async () => profileOf({ policy: { level, id: level === 1 ? 'structure' : 'off', production: false, writeApproval: 'kua-ui' } }),
    createClient: () => ({ session: 's' }),
    overview: async () => ({ schemas: { available: true, items: [] }, tables: { available: true, items: [] } }),
  });
  try {
    assert.equal((await subject.request('/overview', { 'X-Profile-Id': 'p1' })).body.policy.level, 1);
    level = 0;
    const cached = (await subject.request('/overview', { 'X-Profile-Id': 'p1' })).body;
    assert.deepEqual([cached.cached, cached.policy.level], [true, 0]);
  } finally { await subject.close(); }
});

test('schemas are cached each on their own, and errors answer with their kind', async () => {
  const asked = [];
  const subject = await serve({
    resolveProfile: async () => profileOf(),
    createClient: () => ({ session: 's' }),
    schema: async (session, name) => {
      asked.push(name);
      if (name === 'mysql') throw Object.assign(new Error('Unknown or system schema'), { kind: 'invalid_schema' });
      return { schema: name, columns: { available: true, items: [] } };
    },
  });
  try {
    assert.equal((await subject.request('/schemas/shop', { 'X-Profile-Id': 'p1' })).body.schema, 'shop');
    assert.equal((await subject.request('/schemas/crm', { 'X-Profile-Id': 'p1' })).body.schema, 'crm');
    assert.equal((await subject.request('/schemas/shop', { 'X-Profile-Id': 'p1' })).body.cached, true);
    const refused = await subject.request('/schemas/mysql', { 'X-Profile-Id': 'p1' });
    assert.deepEqual([refused.status, refused.body.code], [400, 'invalid_schema']);
    assert.deepEqual(asked, ['shop', 'crm', 'mysql']);
  } finally { await subject.close(); }
});

test('testing a connection answers its version, or why it failed', async () => {
  const subject = await serve({
    resolveProfile: async id => {
      if (!id) throw Object.assign(new Error('X-Profile-Id header is required'), { kind: 'invalid_profile' });
      return profileOf({ id });
    },
    createClient: profile => ({
      testConnection: async () => {
        if (profile.id === 'bad') throw Object.assign(new Error('MySQL refused the user or password'), { kind: 'invalid_credentials' });
        if (profile.id === 'far') throw Object.assign(new Error('MySQL could not be reached'), { kind: 'unreachable' });
        return { version: '11.4.2-MariaDB', engine: 'mariadb' };
      },
    }),
  });
  try {
    const ok = await subject.request('/test', { 'X-Profile-Id': 'p1' });
    assert.deepEqual([ok.status, ok.body.engine, ok.body.tls, ok.body.policy.id], [200, 'mariadb', 'verify', 'structure']);
    assert.deepEqual([(await subject.request('/test', { 'X-Profile-Id': 'bad' })).status, (await subject.request('/test', { 'X-Profile-Id': 'far' })).status, (await subject.request('/test')).status], [401, 502, 400]);
  } finally { await subject.close(); }
});
