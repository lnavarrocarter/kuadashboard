'use strict';

const net = require('net');
const { iamCredentialsError, iamToken: defaultIamToken } = require('../databases/iamToken');
const { defaultRegistry } = require('../databases/transport');
/**
 * lib/mysql/client.js
 * Short read-only sessions against MySQL / MariaDB (#531). Every call opens one connection,
 * starts a READ ONLY transaction with a statement time limit, runs the reads and closes it, so
 * KUA never keeps a session open between requests.
 *
 *   createMysqlClient(profile, { connect })  → { session(fn), testConnection() }
 *   session(async query => …)                 query(sql, params, options) → rows, or { rows, fields }
 *
 * Errors are classified in `kind`: invalid_credentials, forbidden, tls, unreachable, timeout,
 * invalid_profile, failed. The password is never part of a message.
 */

const { lexerSafeSqlMode } = require('./readQuery');
const DEFAULT_PORT = 3306;
const CONNECT_TIMEOUT_MS = 8 * 1000;
// Server-side limit of each statement, and the client's own guard a little after it.
const STATEMENT_TIMEOUT_MS = 10 * 1000;

const CREDENTIAL_CODES = new Set(['ER_ACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_NO_PASSWORD_ERROR', 'ER_NOT_SUPPORTED_AUTH_MODE']);
const FORBIDDEN_CODES = new Set(['ER_DBACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_COLUMNACCESS_DENIED_ERROR', 'ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_PROCACCESS_DENIED_ERROR']);
const UNREACHABLE_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EAI_AGAIN', 'PROTOCOL_CONNECTION_LOST']);
const TIMEOUT_CODES = new Set(['ETIMEDOUT', 'PROTOCOL_SEQUENCE_TIMEOUT', 'ER_QUERY_TIMEOUT', 'ER_STATEMENT_TIMEOUT']);

const MESSAGES = {
  invalid_credentials: 'MySQL refused the user or password',
  forbidden: 'The MySQL user lacks a privilege for this read',
  tls: 'The TLS connection to MySQL failed',
  unreachable: 'MySQL could not be reached',
  timeout: 'MySQL did not answer in time',
};

/** The kind of a mysql2 or socket error; the server's own message is kept only where it is safe. */
function classifyMysqlError(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  if (CREDENTIAL_CODES.has(code)) return 'invalid_credentials';
  if (FORBIDDEN_CODES.has(code)) return 'forbidden';
  if (TIMEOUT_CODES.has(code) || error?.errno === 3024 || error?.errno === 1969) return 'timeout';
  if (UNREACHABLE_CODES.has(code)) return 'unreachable';
  if (code === 'HANDSHAKE_SSL_ERROR' || code === 'HANDSHAKE_NO_SSL_SUPPORT' || /^(ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY)/.test(code) || /\b(ssl|tls|certificate)\b/i.test(message)) return 'tls';
  return 'failed';
}

function mysqlError(error, kind = classifyMysqlError(error)) {
  if (error?.kind) return error;
  // caching_sha2_password without TLS: KUA never fetches the server's RSA key over a plain link.
  if (error?.code === 'PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED') {
    return Object.assign(new Error('This MySQL user signs in with caching_sha2_password, which needs TLS: turn TLS on for this connection'), { kind: 'tls', mysqlCode: error.code });
  }
  // Server messages name the user and host, never the password; socket errors only the address.
  const detail = kind === 'failed' || kind === 'forbidden' ? String(error?.sqlMessage || error?.message || '').slice(0, 300) : '';
  const classified = Object.assign(new Error(detail ? `${MESSAGES[kind] || 'MySQL request failed'}: ${detail}` : (MESSAGES[kind] || 'MySQL request failed')), {
    kind,
    ...(error?.code ? { mysqlCode: String(error.code) } : {}),
  });
  return withServerMessage(classified, error?.sqlMessage);
}

/**
 * The server's own message, kept apart and not enumerable: it can carry row values (a duplicate
 * key), so agents, plans and the audit log never get it. Only the person's data viewer (#557)
 * shows it, because the person is looking at those same rows.
 */
function withServerMessage(classified, message) {
  if (message) Object.defineProperty(classified, 'serverMessage', { value: String(message).slice(0, 500), enumerable: false });
  return classified;
}

/** mysql2 connection options from a resolved profile (routes/mysql.js). */
function connectionOptions(profile) {
  if ((!profile?.host && !profile?.socket) || !profile?.user) throw Object.assign(new Error('The profile needs a host and a user'), { kind: 'invalid_profile' });
  const port = Number(profile.port || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('The port must be between 1 and 65535'), { kind: 'invalid_profile' });
  const options = {
    host: profile.host,
    port,
    user: profile.user,
    password: profile.password || '',
    connectTimeout: CONNECT_TIMEOUT_MS,
    // Plain rows only: no multiple statements, no LOAD DATA LOCAL, dates as text.
    multipleStatements: false,
    dateStrings: true,
    // JSON as its text: the same bytes come back in an undo (#539), and no object reaches escape().
    jsonStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    flags: ['-LOCAL_FILES', '-MULTI_STATEMENTS'],
  };
  // A Unix socket replaces host and port (#544); TLS over a local socket is pointless, so it is plain.
  if (profile.socket) {
    if (!String(profile.socket).startsWith('/')) throw Object.assign(new Error('The socket path must be absolute'), { kind: 'invalid_profile' });
    delete options.host; delete options.port;
    options.socketPath = profile.socket;
  }
  // The default schema of the session; KUA still reads every schema the user may see.
  if (profile.database) options.database = profile.database;
  // verify: chain and host name (MySQL VERIFY_IDENTITY). verify-ca: chain against the profile's
  // CA only (VERIFY_CA), for certificates issued to another name. off: plain. mysql2 checks the
  // host name only with ssl.verifyIdentity (it ignores checkServerIdentity), so it is set here.
  const tls = profile.tls || 'verify';
  if (tls === 'verify-ca' && !profile.ca && !profile.socket) throw Object.assign(new Error('TLS verify-ca needs the CA certificate of the server'), { kind: 'invalid_profile' });
  if (tls !== 'off' && !profile.socket) {
    options.ssl = {
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...(profile.ca ? { ca: profile.ca } : {}),
      ...(tls === 'verify' ? { verifyIdentity: true } : {}),
    };
  }
  return options;
}

async function defaultConnect(options) {
  const mysql = require('mysql2/promise');
  return mysql.createConnection(options);
}

function createMysqlClient(profile, { connect = defaultConnect, tunnels = defaultRegistry, iamToken = defaultIamToken } = {}) {
  const options = connectionOptions(profile);

  // Through an SSH tunnel or a proxy (#545) the socket goes to the tunnel's local port, while the
  // driver keeps the server's own host name: TLS still checks the certificate against it.
  function open(connectOptions, settings, fn) {
    if (!profile.transport) return session(connectOptions, settings, fn);
    if (profile.socket) return Promise.reject(Object.assign(new Error('A Unix socket cannot go through a tunnel or a proxy'), { kind: 'invalid_profile' }));
    return tunnels.through(profile.transport, { host: profile.host, port: options.port }, endpoint => session({
      ...connectOptions,
      stream: () => net.connect(endpoint.port, endpoint.host),
    }, settings, fn));
  }

  async function session(connectOptions, { readOnly, timeoutMs }, fn) {
    let connection;
    try {
      // IAM (#551): a token signed for this user replaces the password. RDS asks for it with
      // mysql_clear_password, which KUA allows only here, where TLS is always on.
      if (profile.iam) connectOptions = { ...connectOptions, password: await iamToken({ iam: profile.iam, host: profile.host, port: options.port, user: connectOptions.user }), enableCleartextPlugin: true };
      connection = await connect(connectOptions);
    } catch (error) {
      const classified = mysqlError(error);
      throw profile.iam ? iamCredentialsError(classified, { user: connectOptions.user, engine: 'mysql', provider: profile.iam.provider }) : classified;
    }
    try {
      // options.withFields answers { rows, fields }; the other options go to mysql2 for this query.
      const query = async (sql, params = [], { withFields = false, ...options } = {}) => {
        try {
          const [rows, fields] = await connection.query({ ...options, sql, timeout: timeoutMs + 2000 }, params);
          return withFields ? { rows, fields } : rows;
        } catch (error) { throw mysqlError(error); }
      };
      const [{ version = '' } = {}] = await query('SELECT VERSION() AS version');
      const engine = /mariadb/i.test(version) ? 'mariadb' : 'mysql';
      // MySQL limits SELECTs in milliseconds; MariaDB limits every statement in seconds.
      if (engine === 'mariadb') await query(`SET SESSION max_statement_time = ${Math.ceil(timeoutMs / 1000)}`);
      else await query(`SET SESSION max_execution_time = ${timeoutMs}`);
      // Quotes and backslashes read as KUA's statement checker reads them (readQuery.js).
      const [{ mode = '' } = {}] = await query('SELECT @@SESSION.sql_mode AS mode');
      await query('SET SESSION sql_mode = ?', [lexerSafeSqlMode(mode)]);
      if (readOnly) await query('START TRANSACTION READ ONLY');
      // A write waits at most a few seconds for a row another session holds.
      else await query('SET SESSION innodb_lock_wait_timeout = 5');
      return await fn(query, { version, engine });
    } finally {
      try { await connection.query('ROLLBACK'); } catch { /* the session may already be gone */ }
      try { await connection.end(); } catch { connection.destroy?.(); }
    }
  }

  /** A read-only session with the read user: every call of KUA and of agents that only reads. */
  const readSession = fn => open(options, { readOnly: true, timeoutMs: STATEMENT_TIMEOUT_MS }, fn);

  /**
   * A session with the write user of the profile (MYSQL_WRITE_USER), for the preview and the
   * application of an approved change (#534). The caller opens and commits its transaction;
   * anything not committed is rolled back when the session ends.
   */
  function writeSession(fn, { timeoutMs = STATEMENT_TIMEOUT_MS } = {}) {
    if (!profile.writer?.user) {
      return Promise.reject(Object.assign(new Error('This connection has no write user (MYSQL_WRITE_USER): KUA cannot run changes on it'), { kind: 'no_writer' }));
    }
    return open({ ...options, user: profile.writer.user, password: profile.writer.password || '' }, { readOnly: false, timeoutMs }, fn);
  }

  /**
   * The person's data viewer (#557): a read-only session as the write user when there is one (the
   * read user is meant not to read rows), or as the read user. Never used for agents.
   */
  const viewerSession = fn => (profile.writer?.user
    ? open({ ...options, user: profile.writer.user, password: profile.writer.password || '' }, { readOnly: true, timeoutMs: STATEMENT_TIMEOUT_MS }, fn)
    : readSession(fn));

  return {
    session: readSession,
    viewerSession,
    writeSession,
    /** The server's version and engine, or a classified error. */
    testConnection: () => readSession(async (query, server) => ({ version: server.version, engine: server.engine })),
  };
}

module.exports = { withServerMessage, DEFAULT_PORT, STATEMENT_TIMEOUT_MS, classifyMysqlError, connectionOptions, createMysqlClient, mysqlError };
