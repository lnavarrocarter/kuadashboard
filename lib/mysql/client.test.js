'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyMysqlError, connectionOptions, createMysqlClient } = require('./client');
const { connectionPolicy, requireLevel } = require('./policy');

/** A mysql2-like connection that answers by the SQL it receives and records every statement. */
function fakeConnection({ version = '8.4.3', answer = () => [], fail = null } = {}) {
  const statements = [];
  const connection = {
    statements,
    ended: false,
    async query(input, params) {
      const sql = typeof input === 'string' ? input : input.sql;
      statements.push(sql.replace(/\s+/g, ' ').trim());
      if (fail) {
        const error = fail(sql);
        if (error) throw error;
      }
      if (sql.startsWith('SELECT VERSION()')) return [[{ version }]];
      return [answer(sql, params) || []];
    },
    async end() { connection.ended = true; },
  };
  return connection;
}

test('the connection options keep TLS verified by default and turn off what a read never needs', () => {
  const options = connectionOptions({ host: 'db.local', user: 'kua_ro', password: 'pw' });
  assert.equal(options.port, 3306);
  assert.deepEqual(options.ssl, { rejectUnauthorized: true, minVersion: 'TLSv1.2' });
  assert.equal(options.multipleStatements, false);
  assert.deepEqual(options.flags, ['-LOCAL_FILES', '-MULTI_STATEMENTS']);
  assert.equal(connectionOptions({ host: 'h', user: 'u', tls: 'off' }).ssl, undefined);
  assert.equal(connectionOptions({ host: 'h', user: 'u', ca: 'PEM' }).ssl.ca, 'PEM');
  assert.equal(connectionOptions({ host: 'h', user: 'u', ca: 'PEM' }).ssl.checkServerIdentity, undefined, 'verify checks the host name');
  const verifyCa = connectionOptions({ host: '127.0.0.1', user: 'u', ca: 'PEM', tls: 'verify-ca' }).ssl;
  assert.deepEqual([verifyCa.rejectUnauthorized, verifyCa.ca, verifyCa.checkServerIdentity()], [true, 'PEM', undefined]);
  assert.throws(() => connectionOptions({ host: 'h', user: 'u', tls: 'verify-ca' }), /CA certificate/);
  assert.throws(() => connectionOptions({ host: 'h' }), { kind: 'invalid_profile' });
  assert.throws(() => connectionOptions({ host: 'h', user: 'u', port: 70000 }), { kind: 'invalid_profile' });
});

test('every session is read-only with a statement limit, and is rolled back and closed', async () => {
  const mysql = fakeConnection();
  const client = createMysqlClient({ host: 'h', user: 'u' }, { connect: async () => mysql });
  assert.deepEqual(await client.testConnection(), { version: '8.4.3', engine: 'mysql' });
  assert.deepEqual(mysql.statements, [
    'SELECT VERSION() AS version',
    'SET SESSION max_execution_time = 10000',
    'START TRANSACTION READ ONLY',
    'ROLLBACK',
  ]);
  assert.equal(mysql.ended, true);

  const maria = fakeConnection({ version: '11.4.2-MariaDB' });
  const result = await createMysqlClient({ host: 'h', user: 'u' }, { connect: async () => maria }).testConnection();
  assert.equal(result.engine, 'mariadb');
  assert.ok(maria.statements.includes('SET SESSION max_statement_time = 10'));

  // A read that fails still rolls back and closes.
  const broken = fakeConnection({ fail: sql => (sql === 'SELECT 1' ? Object.assign(new Error('gone'), { code: 'PROTOCOL_CONNECTION_LOST' }) : null) });
  await assert.rejects(createMysqlClient({ host: 'h', user: 'u' }, { connect: async () => broken }).session(query => query('SELECT 1')), { kind: 'unreachable' });
  assert.equal(broken.statements.at(-1), 'ROLLBACK');
  assert.equal(broken.ended, true);
});

test('errors are classified and never carry the password', async () => {
  assert.equal(classifyMysqlError({ code: 'ER_ACCESS_DENIED_ERROR' }), 'invalid_credentials');
  assert.equal(classifyMysqlError({ code: 'ER_TABLEACCESS_DENIED_ERROR' }), 'forbidden');
  assert.equal(classifyMysqlError({ code: 'ECONNREFUSED' }), 'unreachable');
  assert.equal(classifyMysqlError({ code: 'ETIMEDOUT' }), 'timeout');
  assert.equal(classifyMysqlError({ errno: 3024 }), 'timeout');
  assert.equal(classifyMysqlError({ code: 'HANDSHAKE_SSL_ERROR' }), 'tls');
  assert.equal(classifyMysqlError({ code: 'SELF_SIGNED_CERT_IN_CHAIN' }), 'tls');
  assert.equal(classifyMysqlError({ code: 'ER_PARSE_ERROR' }), 'failed');

  const plain = createMysqlClient({ host: 'h', user: 'u', tls: 'off' }, { connect: async () => { throw Object.assign(new Error('needs the RSA key'), { code: 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED' }); } });
  await assert.rejects(plain.testConnection(), error => error.kind === 'tls' && /turn TLS on/.test(error.message));

  const refused = Object.assign(new Error("Access denied for user 'kua_ro'@'10.0.0.5' (using password: YES)"), { code: 'ER_ACCESS_DENIED_ERROR' });
  const client = createMysqlClient({ host: 'h', user: 'kua_ro', password: 'hunter2' }, { connect: async () => { throw refused; } });
  await assert.rejects(client.testConnection(), error => {
    assert.equal(error.kind, 'invalid_credentials');
    assert.ok(!error.message.includes('hunter2'));
    return true;
  });
});

test('agents are off until the connection says otherwise, and writes are approved only in KUA', () => {
  assert.deepEqual(connectionPolicy({}), { level: 0, id: 'off', production: false, writeApproval: 'kua-ui' });
  assert.equal(connectionPolicy({ MYSQL_AI_LEVEL: '2', MYSQL_ENVIRONMENT: 'Production' }).production, true);
  assert.equal(connectionPolicy({ MYSQL_AI_LEVEL: '9' }).level, 0);
  assert.equal(connectionPolicy({ MYSQL_AI_LEVEL: '1.5' }).level, 0);
  assert.doesNotThrow(() => requireLevel(connectionPolicy({ MYSQL_AI_LEVEL: '2' }), 2));
  assert.throws(() => requireLevel(connectionPolicy({ MYSQL_AI_LEVEL: '1' }), 2), error => error.kind === 'policy' && error.needed === 2 && /level 2 \(read\)/.test(error.message));
});
