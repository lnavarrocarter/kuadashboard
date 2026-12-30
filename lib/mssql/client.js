'use strict';
/**
 * lib/mssql/client.js
 * Short sessions against SQL Server, Azure SQL and RDS for SQL Server (#627, epic #628), with the
 * contract of lib/postgres/client.js so routes/mysql.js serves every SQL engine the same way:
 *
 *   createMssqlClient(profile, { connect, tunnels }) → { engine, session(fn), viewerSession(fn), writeSession(fn), testConnection() }
 *   session(async (query, server) => …)   query(sql, params, { withFields, rowsAsArray, withCount }) → rows,
 *                                         { rows, fields } or { rows, count }
 *
 * Parameters are positional, as everywhere in KUA: the statement names them @p1, @p2… and the
 * values go as typed inputs, never in the text.
 *
 * SQL Server has no read-only transaction. A read session opens a transaction at READ COMMITTED
 * with LOCK_TIMEOUT and XACT_ABORT, runs the reads and always rolls back, so whatever a statement
 * did is undone; the statements themselves are checked first (lib/mssql/readQuery.js), and the
 * read user's grants stay the hard boundary. The write user opens a transaction the caller commits.
 *
 * Sign-in: SQL authentication (user and password), Windows/NTLM (DB_MSSQL_DOMAIN), or Microsoft
 * Entra ID with a user and password or a service principal (DB_MSSQL_AUTH, DB_MSSQL_TENANT).
 * TLS: verify checks the chain and the host name, verify-ca the chain against the profile's CA
 * only, off does not encrypt. Through an SSH tunnel or a proxy (#545) the socket goes to the
 * tunnel's local port and TLS still checks the server's own name (tedious serverName).
 */

const { defaultRegistry } = require('../databases/transport');

const DEFAULT_PORT = 1433;
const CONNECT_TIMEOUT_MS = 15 * 1000;
const STATEMENT_TIMEOUT_MS = 15 * 1000;
const AUTH_KINDS = new Set(['sql', 'ntlm', 'entra-password', 'entra-service-principal']);

/** SQL Server error numbers (sys.messages) and driver codes, as KUA's kinds. */
function classifyMssqlError(error) {
  const number = Number(error?.number ?? error?.originalError?.info?.number ?? error?.originalError?.number);
  const code = String(error?.code || error?.originalError?.code || '');
  const message = String(error?.message || '');
  if (number === 18456 || code === 'ELOGIN' && /login failed/i.test(message)) return 'invalid_credentials';
  if (number === 4060 || number === 911) return 'invalid_profile';
  if ([229, 230, 262, 297, 300, 916, 15247].includes(number)) return 'forbidden';
  if (number === 1222 || code === 'ETIMEOUT' || code === 'ETIMEDOUT' || /timeout/i.test(message)) return 'timeout';
  if (number === 1205) return 'busy';
  if (code === 'ESOCKET' && /certificate|self[- ]signed|SSL|TLS/i.test(message)) return 'tls';
  if (/^(ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_SSL)/.test(code) || /\b(certificate|self[- ]signed)\b/i.test(message)) return 'tls';
  if (code === 'EINSTLOOKUP') return 'unreachable';
  if (['ESOCKET', 'ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EAI_AGAIN', 'ECONNCLOSED'].includes(code) || /ECONNREFUSED|ENOTFOUND|getaddrinfo|Connection lost|Failed to connect/i.test(message)) return 'unreachable';
  if (code === 'ELOGIN') return 'invalid_credentials';
  return 'failed';
}

const SAFE_MESSAGE = {
  invalid_credentials: 'SQL Server refused the sign-in',
  invalid_profile: 'The database of the connection does not exist, or the user cannot open it',
  forbidden: 'The SQL Server user lacks a permission this read needs (VIEW SERVER STATE, VIEW DATABASE STATE, VIEW DEFINITION, or SHOWPLAN for a plan)',
  timeout: 'SQL Server did not answer in time',
  busy: 'SQL Server chose this session as a deadlock victim: try again',
  tls: 'The TLS connection to SQL Server failed',
  unreachable: 'SQL Server cannot be reached',
  failed: 'The SQL Server request failed',
};

// Errors that name objects or syntax, never row values: their text helps the person and agents.
const KEEP_TEXT = new Set([102, 105, 156, 170, 207, 208, 2812, 4104, 8120, 209, 1013, 319, 4145, 229, 262, 297, 300]);
// Constraint errors, named by their constraint, table and column, which are names, never values.
const CONSTRAINT_MESSAGE = {
  547: () => 'A foreign key or check constraint refuses it: another row references this one, the referenced row does not exist, or the value fails a check',
  2627: () => 'A unique constraint refuses it: another row has the same key',
  2601: () => 'A unique index refuses it: another row has the same value',
  515: () => 'A column that cannot be NULL was given NULL',
  245: () => 'A value does not match its column type',
  8114: () => 'A value does not match its column type',
  241: () => 'A date or time value is not valid',
  2628: () => 'A value is too long for its column',
  8152: () => 'A value is too long for its column',
};
const CONSTRAINT_NUMBERS = new Set(Object.keys(CONSTRAINT_MESSAGE).map(Number));

/** A classified error; the server's text is kept only for errors that carry no values. */
function mssqlError(error, kind = classifyMssqlError(error)) {
  if (error?.kind && (error.hop || error.safe)) return error; // already classified (a tunnel, a check)
  const number = Number(error?.number ?? error?.originalError?.info?.number);
  const keep = KEEP_TEXT.has(number);
  const classified = Object.assign(new Error(keep ? String(error.message) : (CONSTRAINT_MESSAGE[number]?.(error) || SAFE_MESSAGE[kind])), {
    kind: CONSTRAINT_NUMBERS.has(number) ? 'failed' : kind,
    ...(Number.isFinite(number) ? { mssqlCode: number } : {}),
  });
  // The server's own text, for the person's data viewer and editor only (routes/mysql.js viewerError).
  if (error?.message && Number.isFinite(number)) Object.defineProperty(classified, 'serverMessage', { value: String(error.message).slice(0, 500), enumerable: false });
  return classified;
}

/** The sign-in of a profile as tedious takes it. */
function authenticationOf(profile, user, password) {
  const auth = profile.mssql?.auth || 'sql';
  if (!AUTH_KINDS.has(auth)) throw Object.assign(new Error('DB_MSSQL_AUTH must be sql, ntlm, entra-password or entra-service-principal'), { kind: 'invalid_profile' });
  if (auth === 'ntlm') return { type: 'ntlm', options: { userName: user, password, domain: profile.mssql?.domain || '' } };
  if (auth === 'entra-password') return { type: 'azure-active-directory-password', options: { userName: user, password, ...(profile.mssql?.tenant ? { tenantId: profile.mssql.tenant } : {}), clientId: profile.mssql?.clientId || '1950a258-227b-4e31-a9cf-717495945fc2' } };
  if (auth === 'entra-service-principal') {
    if (!profile.mssql?.tenant) throw Object.assign(new Error('A service principal needs DB_MSSQL_TENANT, the Entra tenant id'), { kind: 'invalid_profile' });
    return { type: 'azure-active-directory-service-principal-secret', options: { clientId: user, clientSecret: password, tenantId: profile.mssql.tenant } };
  }
  return { type: 'default', options: { userName: user, password } };
}

/**
 * TLS verify-ca: the chain against the profile's CA, not the host name (Cloud SQL's certificates
 * name the instance, not its address). tedious emits 'secure' when the handshake ends, before it
 * sends the sign-in. Node reports a wrong host name only when the chain is already good; any other
 * error, or no error report at all, destroys the connection.
 */
function checkChainOnly(connection, onRefused = () => {}) {
  connection.on('secure', cleartext => {
    if (cleartext.authorized === true || cleartext.authorizationError === 'ERR_TLS_CERT_ALTNAME_INVALID') return;
    const refused = Object.assign(new Error(`The server certificate is not signed by the CA of the connection (${cleartext.authorizationError || 'not checked'})`), { code: 'ERR_TLS_CERT_CHAIN' });
    onRefused(refused);
    cleartext.destroy(refused);
  });
}

/** mssql (tedious) options from a resolved profile (routes/mysql.js profileFromKeys). */
function connectionOptions(profile, { user = profile?.user, password = profile?.password || '' } = {}) {
  if (!profile?.host || !user) throw Object.assign(new Error('The profile needs a host and a user'), { kind: 'invalid_profile' });
  if (profile.socket) throw Object.assign(new Error('SQL Server connects over TCP: leave the socket empty'), { kind: 'invalid_profile' });
  const instance = profile.mssql?.instance || null;
  const port = Number(profile.port || DEFAULT_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Object.assign(new Error('The port must be between 1 and 65535'), { kind: 'invalid_profile' });
  const mode = profile.tls || 'verify';
  if (mode === 'verify-ca' && !profile.ca) throw Object.assign(new Error('TLS verify-ca needs the CA certificate of the server'), { kind: 'invalid_profile' });
  return {
    server: profile.host,
    // A named instance is found through the SQL Browser (UDP 1434) unless a port is given.
    ...(instance && !profile.port ? {} : { port }),
    database: profile.database || undefined,
    authentication: authenticationOf(profile, user, password),
    connectionTimeout: CONNECT_TIMEOUT_MS,
    requestTimeout: STATEMENT_TIMEOUT_MS,
    pool: { max: 1, min: 0, idleTimeoutMillis: 1000 },
    ...(mode === 'verify-ca' ? { beforeConnect: checkChainOnly } : {}),
    options: {
      appName: 'KUA',
      encrypt: mode !== 'off',
      // tedious always checks the host name with the chain. verify-ca lets the handshake finish and
      // checkChainOnly then drops the connection, before the sign-in, unless the chain is good.
      trustServerCertificate: mode === 'verify-ca',
      ...(instance ? { instanceName: instance } : {}),
      ...(profile.ca ? { cryptoCredentialsDetails: { ca: profile.ca, minVersion: 'TLSv1.2' } } : { cryptoCredentialsDetails: { minVersion: 'TLSv1.2' } }),
      enableArithAbort: true,
      useUTC: true,
    },
  };
}

async function defaultConnect(options) {
  const mssql = require('mssql');
  const pool = new mssql.ConnectionPool(options);
  // An error after connect (a dropped link) must not crash KUA; the request in flight rejects.
  pool.on('error', () => {});
  await pool.connect();
  return {
    // One transaction per session, on the pool's single connection.
    async begin(isolation) {
      const transaction = new mssql.Transaction(pool);
      await transaction.begin(isolation === 'serializable' ? mssql.ISOLATION_LEVEL.SERIALIZABLE : mssql.ISOLATION_LEVEL.READ_COMMITTED);
      return transaction;
    },
    request(transaction) { return new mssql.Request(transaction || pool); },
    close: () => pool.close(),
  };
}

/** Field metadata of a result, in the shape lib/mysql/readQuery.js shapeResult reads. */
function fieldsOf(columns) {
  const list = Array.isArray(columns) ? columns : Object.values(columns || {}).sort((a, b) => a.index - b.index);
  return list.map(column => ({ name: column.name, type: column.type?.declaration || null }));
}

/** A value as SQL Server gets it: Buffers as binary, the rest as the driver infers. */
const inputValue = value => (value === undefined ? null : value);

function createMssqlClient(profile, { connect = defaultConnect, tunnels = defaultRegistry } = {}) {
  const base = connectionOptions(profile);

  function open(options, settings, fn) {
    if (!profile.transport) return run(options, settings, fn);
    if (profile.mssql?.instance && !profile.port) return Promise.reject(Object.assign(new Error('A named instance behind a tunnel or a proxy needs its port: the SQL Browser is not reachable through it'), { kind: 'invalid_profile' }));
    return tunnels.through(profile.transport, { host: profile.host, port: base.port || DEFAULT_PORT }, endpoint => run({
      ...options,
      server: endpoint.host,
      port: endpoint.port,
      // TLS still checks the certificate against the server's own name.
      options: { ...options.options, serverName: profile.host, instanceName: undefined },
    }, settings, fn));
  }

  async function run(options, { write, timeoutMs }, fn) {
    let connection;
    let refused = null; // why verify-ca dropped the connection: the driver only says it closed
    try {
      const { beforeConnect } = options;
      connection = await connect({ ...options, ...(beforeConnect ? { beforeConnect: link => beforeConnect(link, error => { refused = error; }) } : {}), requestTimeout: timeoutMs });
    } catch (error) {
      throw mssqlError(refused || error);
    }
    let transaction = null;
    let finished = false;
    try {
      transaction = await connection.begin('read-committed');
      const query = async (sql, params = [], { withFields = false, rowsAsArray = false, withCount = false, lastResult = false } = {}) => {
        // KUA's own COMMIT and ROLLBACK end the transaction object, not a statement.
        const word = String(sql).trim().toUpperCase();
        if (word === 'COMMIT' || word === 'COMMIT TRANSACTION') { await transaction.commit(); finished = true; return []; }
        if (word === 'ROLLBACK' || word === 'ROLLBACK TRANSACTION') { await transaction.rollback(); finished = true; return []; }
        if (word === 'BEGIN' || word === 'START TRANSACTION') return [];
        const request = connection.request(transaction);
        params.forEach((value, index) => request.input(`p${index + 1}`, inputValue(value)));
        if (rowsAsArray) request.arrayRowMode = true;
        try {
          // Without parameters the text goes as a batch: SET statements (LOCK_TIMEOUT, ROWCOUNT,
          // SHOWPLAN_TEXT) then last for the session, not only inside an sp_executesql call.
          // A write's count is its own @@ROWCOUNT, taken right after it with NOCOUNT on: the rows a
          // trigger writes would otherwise add to rowsAffected.
          const text = withCount ? `SET NOCOUNT ON;\n${/\bAS kua_count\b/.test(sql) ? sql : `${sql};\nSELECT @@ROWCOUNT AS kua_count`};\nSET NOCOUNT OFF;` : sql;
          const result = params.length ? await request.query(text) : await request.batch(text);
          // SHOWPLAN_TEXT answers the statement first and its plan after: lastResult takes the plan.
          const sets = result.recordsets || [];
          const at = lastResult && sets.length ? sets.length - 1 : 0;
          const rows = (lastResult ? sets[at] : result.recordset) || [];
          if (withCount) {
            const at = sets.findIndex(set => set?.[0] && Object.keys(set[0]).length === 1 && 'kua_count' in set[0]);
            return { rows: at >= 0 ? sets[at + 1] || [] : [], count: at >= 0 ? Number(sets[at][0].kua_count) : 0 };
          }
          return withFields ? { rows, fields: fieldsOf(result.columns?.[at] || rows.columns) } : rows;
        } catch (error) { throw mssqlError(error); }
      };
      await query(`SET LOCK_TIMEOUT ${write ? 5000 : Number(timeoutMs)}; SET XACT_ABORT ON; SET NOCOUNT OFF; SET DATEFORMAT ymd;`);
      const [info = {}] = await query(`SELECT CAST(SERVERPROPERTY('ProductVersion') AS nvarchar(64)) AS version, CAST(SERVERPROPERTY('Edition') AS nvarchar(128)) AS edition,
          CAST(SERVERPROPERTY('EngineEdition') AS int) AS engineEdition, DB_NAME() AS db`);
      const server = {
        version: String(info.version || ''),
        engine: 'mssql',
        edition: info.edition || null,
        // 5 Azure SQL Database, 8 Azure SQL Managed Instance.
        flavor: info.engineEdition === 5 ? 'azure-sql' : info.engineEdition === 8 ? 'azure-mi' : 'sqlserver',
        database: info.db || null,
      };
      return await fn(query, server);
    } finally {
      if (transaction && !finished) { try { await transaction.rollback(); } catch { /* already ended */ } }
      try { await connection.close(); } catch { /* already closed */ }
    }
  }

  const session = fn => open(base, { write: false, timeoutMs: STATEMENT_TIMEOUT_MS }, fn);

  /** The write user (MYSQL_WRITE_USER) for changes a person approved; the caller COMMITs. */
  function writeSession(fn, { timeoutMs = STATEMENT_TIMEOUT_MS } = {}) {
    if (!profile.writer?.user) return Promise.reject(Object.assign(new Error('This connection has no write user: KUA cannot run changes on it'), { kind: 'no_writer' }));
    return open(connectionOptions(profile, { user: profile.writer.user, password: profile.writer.password || '' }), { write: true, timeoutMs }, fn);
  }

  /** The person's data viewer and editor (#557, #560): rolled back, as the write user when there is one. */
  const viewerSession = fn => (profile.writer?.user
    ? open(connectionOptions(profile, { user: profile.writer.user, password: profile.writer.password || '' }), { write: false, timeoutMs: STATEMENT_TIMEOUT_MS }, fn)
    : session(fn));

  return {
    engine: 'mssql',
    session,
    viewerSession,
    writeSession,
    testConnection: () => session(async (query, server) => ({ version: server.version, engine: 'mssql', flavor: server.flavor, edition: server.edition })),
  };
}

const quoteMssql = name => `[${String(name).replace(/]/g, ']]')}]`;

/**
 * The columns of a table for a read an undo is written from. The driver gives decimals as floating
 * point numbers and dates as JavaScript dates (milliseconds, no offset): those types come as text,
 * with every digit and the offset, which SQL Server reads back exactly.
 */
function exactColumns(columns, alias = null) {
  const from = alias ? `${quoteMssql(alias)}.` : '';
  return columns.map(({ name, type }) => {
    const column = `${from}${quoteMssql(name)}`;
    const kind = String(type || '').toLowerCase();
    if (/^(decimal|numeric)\b/.test(kind)) return `CONVERT(varchar(50), ${column}) AS ${quoteMssql(name)}`;
    if (/^(small)?money$/.test(kind)) return `CONVERT(varchar(50), ${column}, 2) AS ${quoteMssql(name)}`;
    if (/^(datetime2|datetimeoffset|time)\b/.test(kind)) return `CONVERT(varchar(50), ${column}, 121) AS ${quoteMssql(name)}`;
    return column;
  }).join(', ');
}

/**
 * An INSERT that answers its new keys and its own count (#627). OUTPUT without INTO is refused on a
 * table with enabled triggers, so the keys go to a table variable; the count is @@ROWCOUNT right
 * after the INSERT. head is the statement up to VALUES, SELECT or DEFAULT VALUES, tail the rest;
 * before and after run around it (SET IDENTITY_INSERT).
 */
function insertWithKeys(head, tail, keys, { before = '', after = '' } = {}) {
  return [
    `DECLARE @kua_keys TABLE (${keys.map(name => `${quoteMssql(name)} sql_variant`).join(', ')})`,
    ...(before ? [before] : []),
    `${head.trimEnd()} OUTPUT ${keys.map(name => `INSERTED.${quoteMssql(name)}`).join(', ')} INTO @kua_keys ${tail.trimStart()}`,
    'DECLARE @kua_n bigint = @@ROWCOUNT',
    ...(after ? [after] : []),
    'SELECT @kua_n AS kua_count',
    'SELECT * FROM @kua_keys',
  ].join(';\n');
}

module.exports = { AUTH_KINDS, DEFAULT_PORT, STATEMENT_TIMEOUT_MS, classifyMssqlError, connectionOptions, checkChainOnly, createMssqlClient, exactColumns, fieldsOf, insertWithKeys, mssqlError, quoteMssql };
