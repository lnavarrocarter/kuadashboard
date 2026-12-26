'use strict';
// ElastiCache and MemoryDB IAM sign-in (#551): the presigned token, kept for 10 minutes, and what
// a refused sign-in says. The signature is checked against the AWS SDK's own signer when installed.

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { elasticacheAuthToken, elasticacheIamError, forgetElasticacheTokens, presign, regionOfHost } = require('./elasticacheIam');
const { createRedisClient } = require('../redis/client');

const credentials = { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };
const at = new Date('2026-12-25T15:04:05Z');

test('the token is the AWS SDK\'s SigV4 presigned connect request to the cache name, with no scheme', async () => {
  const token = await presign({ cacheName: 'my-cache', user: 'kua-reader', region: 'us-east-1', credentials, at });
  assert.match(token, /^my-cache\/\?Action=connect&User=kua-reader&X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=AKIDEXAMPLE%2F20261225%2Fus-east-1%2Felasticache%2Faws4_request&X-Amz-Date=20261225T150405Z&X-Amz-Expires=900&X-Amz-SignedHeaders=host&X-Amz-Signature=[0-9a-f]{64}$/);
  assert.match(await presign({ cacheName: 'c', user: 'u', kind: 'serverless', region: 'eu-west-1', credentials, at }), /ResourceType=ServerlessCache/);
  assert.match(await presign({ cacheName: 'c', user: 'u', kind: 'memorydb', region: 'eu-west-1', credentials, at }), /%2Fmemorydb%2Faws4_request/);
  let SignatureV4;
  try { ({ SignatureV4 } = require('@smithy/signature-v4')); } catch { return; }
  class Sha256 { constructor(secret) { this.h = secret ? crypto.createHmac('sha256', secret) : crypto.createHash('sha256'); } update(data) { this.h.update(data); } async digest() { return new Uint8Array(this.h.digest()); } }
  for (const [kind, service, sessionToken] of [['elasticache', 'elasticache'], ['serverless', 'elasticache', 'tok/en+=='], ['memorydb', 'memorydb']]) {
    const creds = { ...credentials, ...(sessionToken ? { sessionToken } : {}) };
    const signer = new SignatureV4({ service, region: 'us-east-1', credentials: creds, sha256: Sha256 });
    const query = { Action: 'connect', User: 'kua-reader', ...(kind === 'serverless' ? { ResourceType: 'ServerlessCache' } : {}) };
    const signed = await signer.presign({ method: 'GET', protocol: 'http:', hostname: 'my-cache', path: '/', query, headers: { host: 'my-cache' } }, { expiresIn: 900, signingDate: at });
    const mine = new URLSearchParams((await presign({ cacheName: 'my-cache', user: 'kua-reader', kind, region: 'us-east-1', credentials: creds, at })).split('?')[1]);
    assert.equal(mine.get('X-Amz-Signature'), signed.query['X-Amz-Signature'], kind);
  }
});

test('tokens are signed with the connection\'s AWS profile, kept 10 minutes, and need a cache, a user and a region', async () => {
  forgetElasticacheTokens();
  let clock = at.getTime();
  const resolved = [];
  const options = { now: () => clock, resolveAwsConfig: async id => { resolved.push(id); return { region: 'sa-east-1', credentials: async () => credentials }; } };
  const iam = { provider: 'aws', profile: 'prod', region: null, cacheName: 'Orders-Cache', cacheKind: 'elasticache' };
  const first = await elasticacheAuthToken({ iam, host: 'master.orders-cache.abc.sae1.cache.amazonaws.com', user: 'kua' }, options);
  assert.match(first, /^orders-cache\/\?.*sa-east-1%2Felasticache/, 'the cache name is lowercase, the region the profile\'s');
  clock += 9 * 60 * 1000;
  assert.equal(await elasticacheAuthToken({ iam, host: 'x', user: 'kua' }, options), first);
  clock += 2 * 60 * 1000;
  assert.notEqual(await elasticacheAuthToken({ iam, host: 'x', user: 'kua' }, options), first);
  assert.deepEqual(resolved, ['prod', 'prod']);
  assert.equal(regionOfHost('clustercfg.orders.abc.memorydb.eu-west-1.amazonaws.com'), 'eu-west-1');
  for (const bad of [{ ...iam, cacheName: '' }, { ...iam, cacheName: 'has space' }, { ...iam, profile: '' }]) {
    await assert.rejects(elasticacheAuthToken({ iam: bad, host: 'x', user: 'kua' }, options), { kind: 'invalid_profile' });
  }
  await assert.rejects(elasticacheAuthToken({ iam, host: 'x', user: '' }, options), { kind: 'invalid_profile' });
  await assert.rejects(elasticacheAuthToken({ iam: { ...iam, cacheName: 'other' }, host: 'x', user: 'kua' }, { ...options, resolveAwsConfig: async () => ({ region: null, credentials }) }), /region/);
  assert.match(elasticacheIamError(Object.assign(new Error('x'), { kind: 'invalid_credentials' }), { user: 'kua', iam: { cacheKind: 'memorydb' } }).message, /memorydb:Connect/);
});

test('the Redis client signs in with the token for the read user, and for the write user on approved changes', async () => {
  const opened = [];
  class FakeRedis {
    constructor(options) { this.options = options; opened.push(options); }
    on() {}
    async connect() {}
    async call(command) { return command === 'INFO' ? 'redis_version:7.1.0\r\n' : 'OK'; }
    disconnect() {}
  }
  const signed = [];
  const iamToken = async ({ user }) => { signed.push(user); return `token-for-${user}`; };
  const profile = { engine: 'redis', host: 'master.c.abc.use1.cache.amazonaws.com', port: 6379, user: 'kua-reader', password: '', tls: 'verify', iam: { provider: 'aws', profile: 'p', cacheName: 'c' }, writer: { user: 'kua-writer', password: '' } };
  const client = createRedisClient(profile, { Redis: FakeRedis, iamToken });
  await client.session(async call => call('DBSIZE'));
  await client.writeSession(async call => call('DBSIZE'));
  assert.deepEqual(opened.map(options => [options.username, options.password, Boolean(options.tls)]), [['kua-reader', 'token-for-kua-reader', true], ['kua-writer', 'token-for-kua-writer', true]]);
  assert.deepEqual(signed, ['kua-reader', 'kua-writer']);
});
