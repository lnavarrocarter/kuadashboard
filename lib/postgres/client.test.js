'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyPostgresError, connectionOptions, createPostgresClient, postgresError } = require('./client');

test('connection options: TLS modes, default database and port, sockets (#546)', () => {
  const verify = connectionOptions({ host: 'db.example.lan', user: 'kua_ro', password: 'pw' });
  assert.equal(verify.port, 5432);
  assert.equal(verify.database, 'postgres');
  assert.deepEqual(verify.ssl, { rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  const verifyCa = connectionOptions({ host: '10.0.0.5', user: 'u', tls: 'verify-ca', ca: 'PEM', database: 'shop' });
  assert.equal(verifyCa.ssl.ca, 'PEM');
  assert.equal(verifyCa.ssl.checkServerIdentity(), undefined);
  assert.equal(verifyCa.database, 'shop');
  assert.equal(connectionOptions({ host: 'h', user: 'u', tls: 'off' }).ssl, undefined);
  assert.throws(() => connectionOptions({ host: 'h', user: 'u', tls: 'verify-ca' }), /CA certificate/);
  const socket = connectionOptions({ socket: '/var/run/postgresql/.s.PGSQL.5432', user: 'u', tls: 'verify' });
  assert.equal(socket.host, '/var/run/postgresql');
  assert.equal(socket.ssl, undefined);
  assert.throws(() => connectionOptions({ host: 'h', user: 'u', port: 70000 }), /port/);
});

test('errors: classified by SQLSTATE, and only catalog errors keep the server text', () => {
  assert.equal(classifyPostgresError({ code: '28P01' }), 'invalid_credentials');
  assert.equal(classifyPostgresError({ code: '3D000' }), 'invalid_profile');
  assert.equal(classifyPostgresError({ code: '42501' }), 'forbidden');
  assert.equal(classifyPostgresError({ code: '57014' }), 'timeout');
  assert.equal(classifyPostgresError({ code: 'ECONNREFUSED' }), 'unreachable');
  assert.equal(classifyPostgresError({ code: 'SELF_SIGNED_CERT_IN_CHAIN' }), 'tls');
  assert.equal(classifyPostgresError({ message: 'The server does not support SSL connections' }), 'tls');
  // A duplicate key or a check failure can carry a value: never shown.
  const duplicate = postgresError({ code: '23505', message: 'duplicate key value violates unique constraint "x" Key (email)=(ana@example.com)' });
  assert.ok(!duplicate.message.includes('ana@example.com'));
  assert.equal(duplicate.postgresCode, '23505');
  assert.equal(postgresError({ code: '42P01', message: 'relation "nope" does not exist' }).message, 'relation "nope" does not exist');
});

test('a session is a read-only transaction with time limits, rolled back and closed', async () => {
  const statements = [];
  let ended = false;
  const client = createPostgresClient({ host: 'h', user: 'u', tls: 'off' }, {
    connect: async () => ({
      query: async request => { const text = typeof request === 'string' ? request : request.text; statements.push(text); return { rows: text.includes('server_version') ? [{ version: '17.2' }] : [{ n: 1 }], fields: [] }; },
      end: async () => { ended = true; },
    }),
  });
  assert.equal(client.engine, 'postgres');
  const result = await client.session(async (query, server) => ({ server, rows: await query('SELECT 1 AS n') }));
  assert.deepEqual(result.server, { version: '17.2', engine: 'postgres' });
  assert.equal(statements[0], 'BEGIN READ ONLY');
  assert.ok(statements.some(sql => /^SET LOCAL statement_timeout = \d+$/.test(sql)));
  assert.equal(statements.at(-1), 'ROLLBACK');
  assert.equal(ended, true);
  await assert.rejects(createPostgresClient({ host: 'h', user: 'u', tls: 'off' }).writeSession(async () => {}), { kind: 'no_writer' });
});
