'use strict';
// Redis behind Sentinel (#547), against a real sentinel: KUA asks it for the master and reads it.
// Skipped unless KUA_REDIS_SENTINEL_IT is host:port of a sentinel watching a master named
// KUA_REDIS_SENTINEL_MASTER (default kuamaster); KUA_REDIS_SENTINEL_IT_PASSWORD is the sentinel's
// password and KUA_REDIS_IT_PASSWORD the master's.

const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveMysqlProfile } = require('../../routes/mysql');
const { createRedisClient } = require('./client');
const { readOverview, scanKeys } = require('./reads');

const SENTINEL = process.env.KUA_REDIS_SENTINEL_IT || '';
const MASTER = process.env.KUA_REDIS_SENTINEL_MASTER || 'kuamaster';

test('KUA reads a master through Sentinel, and says when the master name is wrong', { skip: !SENTINEL && 'KUA_REDIS_SENTINEL_IT is not set' }, async () => {
  const [host, port] = SENTINEL.split(':');
  const keys = {
    DB_ENGINE: 'redis', DB_REDIS_MODE: 'sentinel', MYSQL_HOST: host, MYSQL_PORT: port, DB_REDIS_MASTER: MASTER, MYSQL_TLS: 'off',
    ...(process.env.KUA_REDIS_SENTINEL_IT_PASSWORD ? { DB_REDIS_SENTINEL_PASSWORD: process.env.KUA_REDIS_SENTINEL_IT_PASSWORD } : {}),
    ...(process.env.KUA_REDIS_IT_PASSWORD ? { MYSQL_PASSWORD: process.env.KUA_REDIS_IT_PASSWORD } : {}),
  };
  const profile = await resolveMysqlProfile('s', { getRawKeys: async () => keys });
  const client = createRedisClient(profile);
  const tested = await client.testConnection();
  assert.ok(tested.version);
  const overview = await readOverview(client.session);
  assert.equal(overview.server.role, 'master');
  assert.equal(overview.server.sentinel, MASTER);
  const page = await scanKeys(client.session, { db: 0, count: 10 });
  assert.ok(Array.isArray(page.keys));
  // The command editor (#624) reads the master the sentinel names.
  const { runRedisConsole } = require('./console');
  const role = await runRedisConsole(client.consoleSession, { sql: 'ROLE' });
  assert.equal(role.rows[0][0], 'master');
  assert.equal((await runRedisConsole(client.consoleSession, { sql: 'PING' })).rows[0][0], 'PONG');

  const wrong = createRedisClient(await resolveMysqlProfile('s', { getRawKeys: async () => ({ ...keys, DB_REDIS_MASTER: 'no-such-master' }) }));
  await assert.rejects(wrong.testConnection(), error => { assert.equal(error.kind, 'sentinel_master', error.message); return true; });
  const nobody = createRedisClient(await resolveMysqlProfile('s', { getRawKeys: async () => ({ ...keys, MYSQL_PORT: '1' }) }));
  await assert.rejects(nobody.testConnection(), { kind: 'unreachable' });
});
