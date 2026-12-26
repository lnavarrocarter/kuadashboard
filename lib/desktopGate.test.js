'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDesktopGate, mysqlWidening } = require('./desktopGate');

const TOKEN = 'a'.repeat(43);
const request = token => ({ headers: token === undefined ? {} : { 'x-kua-desktop-token': token } });
function response() {
  return { statusCode: 200, body: null, headers: {}, set(name, value) { this.headers[name] = value; return this; }, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
}

test('the desktop token: only the first one counts, compared in constant time', () => {
  const gate = createDesktopGate();
  assert.equal(gate.allows(request(TOKEN)), false, 'without the desktop app nothing passes');
  assert.equal(gate.setToken('short'), false);
  assert.equal(gate.setToken(TOKEN), true);
  assert.equal(gate.setToken('b'.repeat(43)), false, 'another program cannot replace it');
  assert.equal(gate.allows(request(TOKEN)), true);
  assert.equal(gate.allows(request('b'.repeat(43))), false);
  assert.equal(gate.allows(request(`${TOKEN}x`)), false);
  assert.equal(gate.allows(request()), false);
  const res = response();
  assert.equal(gate.require(request(), res, 'export a profile'), false);
  assert.deepEqual([res.statusCode, res.body.code], [403, 'DESKTOP_REQUIRED']);
  assert.match(res.body.error, /Only the KUA desktop app can export a profile/);
});

test('what widens the MySQL agent policy, and what does not', () => {
  const stored = { MYSQL_HOST: 'db', MYSQL_USER: 'ro', MYSQL_PASSWORD: 'pw', MYSQL_AI_LEVEL: '2', MYSQL_ENVIRONMENT: 'production', MYSQL_AGENT_SCHEMAS: 'shop, app', MYSQL_MASK_COLUMNS: 'salary' };
  assert.deepEqual(mysqlWidening(stored, { MYSQL_AI_LEVEL: '3' }), ['agent level']);
  assert.deepEqual(mysqlWidening(stored, { MYSQL_AI_LEVEL: '1' }), [], 'lowering never needs the desktop app');
  assert.deepEqual(mysqlWidening({ MYSQL_AI_LEVEL: '7' }, { MYSQL_AI_LEVEL: '3' }), ['agent level'], 'read as the server reads it: 7 is level 0');
  assert.deepEqual(mysqlWidening({ MYSQL_AI_LEVEL: '3', MYSQL_ALLOW_DDL: ' true' }, { MYSQL_ALLOW_DDL: 'true' }), ['DDL in production'], 'the server does not trim it');
  assert.deepEqual(mysqlWidening(stored, { MYSQL_AI_LEVEL: '0', MYSQL_HOST: 'elsewhere' }), [], 'level 0 gives agents nothing');
  assert.deepEqual(mysqlWidening(stored, { MYSQL_ALLOW_DDL: 'true' }), ['DDL in production']);
  assert.deepEqual(mysqlWidening(stored, { MYSQL_ENVIRONMENT: 'development' }), ['environment']);
  assert.deepEqual(mysqlWidening(stored, { MYSQL_AGENT_SCHEMAS: '' }), ['agent schemas'], 'an empty list means every schema');
  assert.deepEqual(mysqlWidening(stored, { MYSQL_AGENT_SCHEMAS: 'shop, hr' }), ['agent schemas']);
  assert.deepEqual(mysqlWidening(stored, { MYSQL_AGENT_SCHEMAS: 'shop' }), [], 'narrowing is fine');
  assert.deepEqual(mysqlWidening(stored, { MYSQL_MASK_COLUMNS: '' }), ['masked columns']);
  assert.deepEqual(mysqlWidening(stored, { MYSQL_MASK_COLUMNS: 'salary, notes' }), []);
  assert.deepEqual(mysqlWidening(stored, { MYSQL_WRITE_USER: 'rw', MYSQL_WRITE_PASSWORD: 'x' }), ['connection']);
  assert.deepEqual(mysqlWidening(stored, { MYSQL_HOST: 'db' }), [], 'the same value is no change');
  assert.deepEqual(mysqlWidening({ MYSQL_AI_LEVEL: '0' }, { mysql_ai_level: '3' }), ['key name case']);
  assert.deepEqual(mysqlWidening(null, { MYSQL_HOST: 'db', MYSQL_USER: 'u', MYSQL_AI_LEVEL: '2' }), ['agent level'], 'a new connection agents may use');
  assert.deepEqual(mysqlWidening(null, { MYSQL_HOST: 'db', MYSQL_USER: 'u' }), [], 'a new connection agents cannot use');
  assert.deepEqual(mysqlWidening({ OTHER: 'x' }, { MYSQL_AI_LEVEL: '3', MYSQL_HOST: 'h', MYSQL_USER: 'u' }), ['agent level', 'connection'], 'any profile counts, whatever its provider');
});

test('raising what agents may read of a Docker host needs the desktop app; lowering never does (#198)', () => {
  const { dockerWidening } = require('./desktopGate');
  assert.deepEqual(dockerWidening(null, { DOCKER_TRANSPORT: 'local' }), [], 'a new host gets the default (inventory)');
  assert.deepEqual(dockerWidening(null, { DOCKER_AI_ACCESS: 'logs' }), ['Docker agent access']);
  assert.deepEqual(dockerWidening({ DOCKER_AI_ACCESS: 'off' }, { DOCKER_AI_ACCESS: 'inventory' }), ['Docker agent access']);
  assert.deepEqual(dockerWidening({ DOCKER_AI_ACCESS: 'logs' }, { DOCKER_AI_ACCESS: 'off' }), []);
  assert.deepEqual(dockerWidening({ DOCKER_AI_ACCESS: 'off' }, { docker_ai_access: 'logs' }), ['key name case']);
});
