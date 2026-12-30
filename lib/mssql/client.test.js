'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { classifyMssqlError, connectionOptions, createMssqlClient, mssqlError, quoteMssql } = require('./client');

const profile = (extra = {}) => ({ engine: 'mssql', host: 'db.example.com', port: 1433, user: 'kua', password: 'pw', database: 'shop', tls: 'verify', mssql: { auth: 'sql' }, ...extra });

test('connection options: TLS on and verified by default, a named instance without a port, sign-in kinds', () => {
  const sql = connectionOptions(profile());
  assert.equal(sql.options.encrypt, true);
  assert.equal(sql.options.trustServerCertificate, false);
  assert.deepEqual(sql.authentication, { type: 'default', options: { userName: 'kua', password: 'pw' } });
  assert.equal(connectionOptions(profile({ tls: 'off' })).options.encrypt, false);
  const named = connectionOptions(profile({ port: undefined, mssql: { auth: 'sql', instance: 'SQLEXPRESS' } }));
  assert.equal(named.port, undefined);
  assert.equal(named.options.instanceName, 'SQLEXPRESS');
  assert.equal(connectionOptions(profile({ mssql: { auth: 'ntlm', domain: 'CORP' } })).authentication.type, 'ntlm');
  assert.equal(connectionOptions(profile({ mssql: { auth: 'entra-password', tenant: 'contoso.onmicrosoft.com' } })).authentication.type, 'azure-active-directory-password');
  assert.throws(() => connectionOptions(profile({ mssql: { auth: 'entra-service-principal' } })), /DB_MSSQL_TENANT/);
  assert.throws(() => connectionOptions(profile({ tls: 'verify-ca' })), /CA certificate/);
  assert.throws(() => connectionOptions(profile({ socket: '/tmp/x' })), /TCP/);
});

test('errors: classified, server text kept only for statement errors, and only for the person', () => {
  assert.equal(classifyMssqlError({ number: 18456, message: 'Login failed for user' }), 'invalid_credentials');
  assert.equal(classifyMssqlError({ number: 229 }), 'forbidden');
  assert.equal(classifyMssqlError({ number: 1205 }), 'busy');
  assert.equal(classifyMssqlError({ code: 'ESOCKET', message: 'self signed certificate' }), 'tls');
  assert.equal(classifyMssqlError({ code: 'ESOCKET', message: 'Failed to connect' }), 'unreachable');
  const syntax = mssqlError({ number: 102, message: "Incorrect syntax near 'FORM'." });
  assert.match(syntax.message, /Incorrect syntax/);
  const duplicate = mssqlError({ number: 2627, message: "Violation of PRIMARY KEY constraint 'PK_x'. The duplicate key value is (secret@x.cl)." });
  assert.doesNotMatch(duplicate.message, /secret/);
  assert.equal(duplicate.mssqlCode, 2627);
  assert.match(duplicate.serverMessage, /secret/);
  assert.ok(!Object.keys(duplicate).includes('serverMessage'));
});

test('quoteMssql brackets a name and doubles a closing bracket', () => {
  assert.equal(quoteMssql('a]b'), '[a]]b]');
});

function fakeConnect(log, { failOn = null } = {}) {
  return async options => {
    log.push(['connect', options.authentication.options.userName, options.server, options.port, options.options.serverName]);
    const transaction = { commit: async () => log.push(['commit']), rollback: async () => log.push(['rollback']) };
    return {
      begin: async isolation => { log.push(['begin', isolation]); return transaction; },
      request: () => {
        const inputs = [];
        const answer = sql => {
          log.push(['sql', sql.trim().split(/\s+/).slice(0, 2).join(' '), inputs.slice()]);
          if (failOn && sql.includes(failOn)) throw Object.assign(new Error("Invalid object name 'x'."), { number: 208 });
          if (/SERVERPROPERTY/.test(sql)) return { recordset: [{ version: '16.0.1', edition: 'Developer', engineEdition: 3, db: 'shop' }], recordsets: [], rowsAffected: [1] };
          return { recordset: [{ n: 1 }], recordsets: [[{ n: 1 }]], rowsAffected: [1], columns: [[{ name: 'n', index: 0, type: { declaration: 'int' } }]] };
        };
        return { input: (name, value) => inputs.push([name, value]), query: async sql => answer(sql), batch: async sql => answer(sql) };
      },
      close: async () => log.push(['close']),
    };
  };
}

test('a session runs in a transaction that always rolls back; parameters are @p1…', async () => {
  const log = [];
  const client = createMssqlClient(profile(), { connect: fakeConnect(log) });
  const server = await client.session(async (query, info) => {
    await query('SELECT n FROM t WHERE id = @p1', ['7']);
    return info;
  });
  assert.deepEqual(server, { version: '16.0.1', engine: 'mssql', edition: 'Developer', flavor: 'sqlserver', database: 'shop' });
  assert.deepEqual(log.find(item => item[0] === 'sql' && item[2].length)[2], [['p1', '7']]);
  assert.deepEqual(log.slice(-2), [['rollback'], ['close']]);
});

test('a write counts its own rows with @@ROWCOUNT, not those of triggers', async () => {
  const sent = [];
  const connect = async () => ({
    begin: async () => ({ commit: async () => {}, rollback: async () => {} }),
    request: () => ({
      input: () => {},
      query: async sql => { sent.push(sql); return { recordsets: [[{ kua_count: 2 }], [{ id: 7 }, { id: 8 }]], rowsAffected: [5, 2, 1] }; },
      batch: async sql => (/SERVERPROPERTY/.test(sql) ? { recordset: [{ version: '16', engineEdition: 3 }], recordsets: [] } : { recordsets: [[{ kua_count: 3 }]], rowsAffected: [9, 3] }),
    }),
    close: async () => {},
  });
  const client = createMssqlClient(profile(), { connect });
  const [update, insert] = await client.session(async query => [
    await query('UPDATE t SET a = 1', [], { withCount: true }),
    await query('INSERT … SELECT @kua_n AS kua_count; SELECT * FROM @kua_keys', ['x'], { withCount: true }),
  ]);
  assert.deepEqual(update, { rows: [], count: 3 });
  assert.deepEqual(insert, { rows: [{ id: 7 }, { id: 8 }], count: 2 });
  assert.match(sent[0], /^SET NOCOUNT ON;\nINSERT/);
});

test('a write session uses the write user and commits only when told', async () => {
  const log = [];
  const client = createMssqlClient(profile({ writer: { user: 'kua_rw', password: 'pw2' } }), { connect: fakeConnect(log) });
  await client.writeSession(async query => { await query('UPDATE t SET a = 1'); await query('COMMIT'); });
  assert.equal(log[0][1], 'kua_rw');
  assert.ok(log.some(item => item[0] === 'commit'));
  assert.ok(!log.some(item => item[0] === 'rollback'));
  await assert.rejects(createMssqlClient(profile(), { connect: fakeConnect([]) }).writeSession(async () => {}), error => error.kind === 'no_writer');
});

test('an error rolls back and keeps the statement error for the person', async () => {
  const log = [];
  const client = createMssqlClient(profile(), { connect: fakeConnect(log, { failOn: 'FROM x' }) });
  await assert.rejects(client.session(query => query('SELECT * FROM x')), error => error.mssqlCode === 208 && /Invalid object name/.test(error.message));
  assert.deepEqual(log.slice(-2), [['rollback'], ['close']]);
});

test('through a tunnel TLS checks the server name, and a named instance needs a port', async () => {
  const log = [];
  const tunnels = { through: async (transport, target, fn) => fn({ host: '127.0.0.1', port: 50001 }) };
  await createMssqlClient(profile({ transport: { kind: 'ssh' } }), { connect: fakeConnect(log), tunnels }).session(async () => {});
  assert.deepEqual(log[0].slice(2), ['127.0.0.1', 50001, 'db.example.com']);
  await assert.rejects(createMssqlClient(profile({ transport: { kind: 'ssh' }, port: undefined, mssql: { auth: 'sql', instance: 'SQLEXPRESS' } }), { connect: fakeConnect([]), tunnels }).session(async () => {}), /needs its port/);
});

test('verify-ca accepts another host name, never another CA, and drops the connection before the sign-in', () => {
  const { EventEmitter } = require('node:events');
  const options = tls => connectionOptions({ host: '10.0.0.5', user: 'kua', tls, ca: 'PEM' });
  assert.equal(options('verify').options.trustServerCertificate, false);
  assert.equal(options('verify').beforeConnect, undefined);
  const verifyCa = options('verify-ca');
  const outcome = socket => {
    const connection = new EventEmitter();
    let dropped = null;
    verifyCa.beforeConnect(connection);
    connection.emit('secure', { ...socket, destroy: error => { dropped = error; } });
    return dropped && classifyMssqlError(dropped);
  };
  assert.equal(outcome({ authorized: true }), null);
  assert.equal(outcome({ authorized: false, authorizationError: 'ERR_TLS_CERT_ALTNAME_INVALID' }), null);
  for (const code of ['SELF_SIGNED_CERT_IN_CHAIN', 'CERT_HAS_EXPIRED', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', undefined]) assert.equal(outcome({ authorized: false, authorizationError: code }), 'tls');
});
