'use strict';
/**
 * lib/postgres/client.js
 * Short read-only sessions against PostgreSQL (#546, epic #552), with the same contract as
 * lib/mysql/client.js so routes/mysql.js serves both engines:
 *
 *   createPostgresClient(profile, { connect, tunnels }) → { engine, session(fn), writeSession(fn), testConnection() }
 *   session(async (query, server) => …)   query(sql, params, { withFields }) → rows, or { rows, fields }
 *
 * Every session opens one connection, starts a READ ONLY transaction with statement and lock
 * time limits, runs the reads and rolls back. TLS: verify checks the chain and the host name,
 * verify-ca the chain against the profile's CA only, off is plain. Through an SSH tunnel or a
 * proxy (#545) the socket goes to the tunnel's local port and TLS still checks the server's name.
 */

const tls = require('tls');
const { iamCredentialsError, iamToken: defaultIamToken } = require('../databases/iamToken');
const net = require('net');
const { defaultRegistry } = require('../databases/transport');

const DEFAULT_PORT = 5432;
const CONNECT_TIMEOUT_MS = 10 * 1000;
const STATEMENT_TIMEOUT_MS = 15 * 1000;

// SQLSTATE classes and codes (https://www.postgresql.org/docs/current/errcodes-appendix.html).
function classifyPostgresError(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  if (code === '28P01' || code === '28000') return 'invalid_credentials';
  if (code === '3D000') return 'invalid_profile';
  if (code === '42501') return 'forbidden';
  if (code === '57014' || code === '55P03' || /timeout/i.test(message) || code === 'ETIMEDOUT') return 'timeout';
  if (code === '53300') return 'busy';
  if (/^(ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_SSL)/.test(code) || /\b(ssl|tls|certificate)\b/i.test(message)) return 'tls';
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EAI_AGAIN'].includes(code) || /Connection terminated/i.test(message)) return 'unreachable';
  return 'failed';
}

const SAFE_MESSAGE = {
  invalid_credentials: 'PostgreSQL refused the user or password',
  invalid_profile: 'The database of the connection does not exist',
  forbidden: 'The PostgreSQL user lacks a privilege this read needs',
  timeout: 'PostgreSQL did not answer in time',
  busy: 'PostgreSQL has no free connection slots',
  tls: 'The TLS connection to PostgreSQL failed',
  unreachable: 'PostgreSQL cannot be reached',
  failed: 'The PostgreSQL request failed',
};

// Constraint errors named by their constraint, table and column, which are names, never values.
const CONSTRAINT_MESSAGE = {
  23503: error => `Foreign key ${error.constraint || ''} refuses it: another row references this one, or the referenced row does not exist`,
  23505: error => `Unique constraint ${error.constraint || ''} refuses it: another row has the same value`,
  23502: error => `Column ${error.column || ''} cannot be NULL`,
  23514: error => `Check constraint ${error.constraint || ''} refuses the value`,
  '22P02': () => 'A value does not match its column type',
  22007: () => 'A date or time value is not valid',
  22001: () => 'A value is too long for its column',
};

/** A classified error; the server's text is kept only for errors that carry no values. */
function postgresError(error, kind = classifyPostgresError(error)) {
  if (error?.kind && error?.hop) return error; // already classified by the tunnel
  // Syntax and catalog errors name objects, not row values; anything else gets a fixed message.
  const keep = ['42P01', '42703', '42883', '42601', '3F000'].includes(String(error?.code || ''));
  const classified = Object.assign(new Error(keep ? String(error.message) : (CONSTRAINT_MESSAGE[error?.code]?.(error) || SAFE_MESSAGE[kind])), { kind, ...(error?.code ? { postgresCode: String(error.code) } : {}) });
  // The server's own text (with its DETAIL), for the person's data viewer only (lib/mysql/client.js withServerMessage).
  if (error?.message && error?.code) Object.defineProperty(classified, 'serverMessage', { value: [error.message, error.detail].filter(Boolean).join(' — ').slice(0, 500), enumerable: false });
  return classified;
}

/** pg client options from a resolved profile (routes/mysql.js profileFromKeys). */
function connectionOptions(profile) {
  if ((!profile?.host && !profile?.socket) || !profile?.user) throw Object.assign(new Error('The profile needs a host and a user'), { kind: 'invalid_profile' });
  const port = Number(profile.port || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('The port must be between 1 and 65535'), { kind: 'invalid_profile' });
  const options = {
    host: profile.host,
    port,
    user: profile.user,
    password: profile.password || '',
    database: profile.database || 'postgres',
    connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
    application_name: 'KUA',
  };
  // A Unix socket directory (pg connects to <dir>/.s.PGSQL.<port>) replaces host and TLS.
  if (profile.socket) {
    if (!String(profile.socket).startsWith('/')) throw Object.assign(new Error('The socket path must be absolute'), { kind: 'invalid_profile' });
    options.host = String(profile.socket).replace(/\/\.s\.PGSQL\.\d+$/, '');
    return options;
  }
  const mode = profile.tls || 'verify';
  if (mode === 'verify-ca' && !profile.ca) throw Object.assign(new Error('TLS verify-ca needs the CA certificate of the server'), { kind: 'invalid_profile' });
  if (mode !== 'off') {
    options.ssl = {
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
      ...(profile.ca ? { ca: profile.ca } : {}),
      ...(mode === 'verify-ca' ? { checkServerIdentity: () => undefined } : {}),
    };
  }
  return options;
}

const BYTEA = 17;
const RAW_TEXT_TYPES = { getTypeParser: (oid, format) => (oid === BYTEA ? require('pg').types.getTypeParser(oid, format) : value => value) };

async function defaultConnect(options) {
  const { Client } = require('pg');
  const client = new Client(options);
  // An error after connect (a dropped link) must not crash KUA; the query in flight rejects.
  client.on('error', () => {});
  await client.connect();
  return client;
}

function createPostgresClient(profile, { connect = defaultConnect, tunnels = defaultRegistry, iamToken = defaultIamToken } = {}) {
  const options = connectionOptions(profile);

  // Through a tunnel the socket goes to 127.0.0.1:<local port>; TLS keeps the server's name.
  function open(connectOptions, settings, fn) {
    if (!profile.transport) return run(connectOptions, settings, fn);
    if (profile.socket) return Promise.reject(Object.assign(new Error('A Unix socket cannot go through a tunnel or a proxy'), { kind: 'invalid_profile' }));
    return tunnels.through(profile.transport, { host: profile.host, port: options.port }, endpoint => {
      const ssl = options.ssl && {
        ...options.ssl,
        host: profile.host,
        ...(net.isIP(profile.host) ? {} : { servername: profile.host }),
        ...(options.ssl.checkServerIdentity ? {} : { checkServerIdentity: (_host, cert) => tls.checkServerIdentity(profile.host, cert) }),
      };
      return run({ ...connectOptions, host: endpoint.host, port: endpoint.port, ...(ssl ? { ssl } : {}) }, settings, fn);
    });
  }

  async function run(connectOptions, { readOnly, timeoutMs }, fn) {
    let connection;
    try {
      // IAM (#551): a token signed for this user, and for the server's own name and port even
      // through a tunnel, replaces the password; TLS is always on for it.
      if (profile.iam) connectOptions = { ...connectOptions, password: await iamToken({ iam: profile.iam, host: profile.host, port: options.port, user: connectOptions.user }) };
      connection = await connect(connectOptions);
    } catch (error) {
      const classified = postgresError(error);
      throw profile.iam ? iamCredentialsError(classified, { user: connectOptions.user, engine: 'postgres', provider: profile.iam.provider }) : classified;
    }
    try {
      // rowsAsArray answers each row as an array in column order (pg's rowMode 'array'). rawText keeps
      // PostgreSQL's own text for every type but bytea (#557): what the person sees is what KUA
      // compares when it writes the row back. withCount answers { rows, count } for a write.
      const query = async (sql, params = [], { withFields = false, rowsAsArray = false, rawText = false, withCount = false } = {}) => {
        try {
          const result = await connection.query({ text: sql, values: params, ...(rowsAsArray ? { rowMode: 'array' } : {}), ...(rawText ? { types: RAW_TEXT_TYPES } : {}) });
          if (withCount) return { rows: result.rows, count: result.rowCount };
          return withFields ? { rows: result.rows, fields: result.fields } : result.rows;
        } catch (error) { throw postgresError(error); }
      };
      await query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
      // SET LOCAL lasts until the transaction ends; the values are KUA's own numbers.
      await query(`SET LOCAL statement_timeout = ${Number(timeoutMs)}`);
      await query(`SET LOCAL lock_timeout = ${readOnly ? Number(timeoutMs) : 5000}`);
      await query(`SET LOCAL idle_in_transaction_session_timeout = ${Number(timeoutMs) * 2}`);
      const [{ version = '' } = {}] = await query("SELECT current_setting('server_version') AS version");
      const server = { version: String(version).split(' ')[0], engine: 'postgres' };
      return await fn(query, server);
    } finally {
      try { await connection.query('ROLLBACK'); } catch { /* the session may already be gone */ }
      try { await connection.end(); } catch { /* already closed */ }
    }
  }

  const session = fn => open(options, { readOnly: true, timeoutMs: STATEMENT_TIMEOUT_MS }, fn);

  /** The write user (MYSQL_WRITE_USER) for approved changes; level 3 for PostgreSQL arrives later in #546. */
  function writeSession(fn, { timeoutMs = STATEMENT_TIMEOUT_MS } = {}) {
    if (!profile.writer?.user) {
      return Promise.reject(Object.assign(new Error('This connection has no write user: KUA cannot run changes on it'), { kind: 'no_writer' }));
    }
    return open({ ...options, user: profile.writer.user, password: profile.writer.password || '' }, { readOnly: false, timeoutMs }, fn);
  }

  /** The person's data viewer (#557): read-only, as the write user when there is one. */
  const viewerSession = fn => (profile.writer?.user
    ? open({ ...options, user: profile.writer.user, password: profile.writer.password || '' }, { readOnly: true, timeoutMs: STATEMENT_TIMEOUT_MS }, fn)
    : session(fn));

  return {
    engine: 'postgres',
    session,
    viewerSession,
    writeSession,
    testConnection: () => session(async (query, server) => ({ version: server.version, engine: server.engine })),
  };
}

module.exports = { DEFAULT_PORT, STATEMENT_TIMEOUT_MS, classifyPostgresError, connectionOptions, createPostgresClient, postgresError };
