'use strict';
/**
 * lib/redis/client.js
 * Short sessions against Redis and Valkey (#547, epic #552), with the contract routes/mysql.js
 * serves every engine with:
 *
 *   createRedisClient(profile, { tunnels, Redis }) → { engine: 'redis', session(fn), testConnection() }
 *   session(async (call, server) => …)   call('INFO', 'memory') → the reply
 *   valueSession / viewerSession(async (call, server, callBuffer) => …)   also the value commands (level 2)
 *   consoleSession(…)   the person's command editor (#624): the value commands and CONSOLE_COMMANDS
 *
 * Every session opens one connection, runs the reads and closes it. Only the commands of
 * READ_COMMANDS run: a read never writes, never blocks the server and never reads a value
 * (MEMORY USAGE and TYPE give a key's size and type, not its contents). FLUSHALL, FLUSHDB,
 * CONFIG SET, DEBUG and the like are refused at every level.
 *
 * TLS: verify checks the chain and the host name, verify-ca the chain against the profile's CA
 * only, off is plain. Through an SSH tunnel or a proxy (#545) the socket goes to the tunnel's
 * local port and TLS still checks the server's name.
 */

const tls = require('tls');
const { elasticacheAuthToken: defaultIamToken, elasticacheIamError, forgetElasticacheTokens } = require('../databases/elasticacheIam');
const clusterKeySlot = require('cluster-key-slot');
const net = require('net');
const { defaultRegistry } = require('../databases/transport');

const DEFAULT_PORT = 6379;
const CONNECT_TIMEOUT_MS = 10 * 1000;
const COMMAND_TIMEOUT_MS = 10 * 1000;

// What a read may run: command (and subcommand) → true. Nothing here changes data or settings.
const READ_COMMANDS = new Set([
  'PING', 'INFO', 'DBSIZE', 'SELECT', 'SCAN', 'TYPE', 'PTTL', 'TTL', 'OBJECT ENCODING', 'OBJECT FREQ', 'OBJECT IDLETIME',
  'MEMORY USAGE', 'MEMORY STATS', 'SLOWLOG GET', 'SLOWLOG LEN', 'CLIENT LIST', 'CLIENT INFO', 'LATENCY LATEST',
  'CONFIG GET', 'ROLE', 'CLUSTER INFO', 'CLUSTER SLOTS', 'ACL WHOAMI', 'COMMAND COUNT',
]);
// What a value read adds at level 2 (lib/redis/values.js): every one reads a bounded part of one key.
const VALUE_COMMANDS = new Set(['STRLEN', 'GETRANGE', 'LLEN', 'LRANGE', 'HLEN', 'HSCAN', 'SCARD', 'SSCAN', 'ZCARD', 'ZRANGE', 'XLEN', 'XRANGE']);
// What the person's command editor adds (lib/redis/console.js, #624): reads of one field, member
// or score, and the SCAN of a sorted set. The editor checks the size of a field before HGET.
const CONSOLE_COMMANDS = new Set(['HGET', 'HMGET', 'HSTRLEN', 'HEXISTS', 'ZSCORE', 'ZRANK', 'SISMEMBER', 'EXISTS', 'ZSCAN', 'XREVRANGE']);
// What an approved change adds at level 3 (lib/redis/changes.js), with the write user only.
const WRITE_COMMANDS = new Set(['SET', 'DEL', 'EXPIRE', 'DUMP', 'RESTORE', 'WATCH', 'UNWATCH', 'MULTI', 'EXEC', 'DISCARD']);
// Refused at every level, also for a person or an approved change (#547 acceptance).
const NEVER = new Set(['FLUSHALL', 'FLUSHDB', 'CONFIG SET', 'CONFIG RESETSTAT', 'CONFIG REWRITE', 'DEBUG', 'SHUTDOWN', 'SAVE', 'BGSAVE', 'BGREWRITEAOF', 'REPLICAOF', 'SLAVEOF', 'MODULE', 'SCRIPT', 'EVAL', 'EVALSHA', 'FUNCTION', 'FCALL', 'MONITOR', 'KEYS', 'SWAPDB', 'MIGRATE', 'FAILOVER',
  'CLUSTER RESET', 'CLUSTER FAILOVER', 'CLUSTER FORGET', 'CLUSTER MEET', 'CLUSTER ADDSLOTS', 'CLUSTER ADDSLOTSRANGE', 'CLUSTER DELSLOTS', 'CLUSTER DELSLOTSRANGE',
  'CLUSTER SETSLOT', 'CLUSTER REPLICATE', 'CLUSTER FLUSHSLOTS', 'CLUSTER SAVECONFIG', 'CLUSTER BUMPEPOCH', 'CLUSTER SET-CONFIG-EPOCH', 'ACL SETUSER', 'ACL DELUSER', 'CLIENT KILL', 'CLIENT PAUSE', 'SYNC', 'PSYNC']);

/** The command a call names, with its subcommand when it has one ("CONFIG GET"). */
function commandName(command, args = []) {
  const name = String(command || '').toUpperCase();
  const sub = typeof args[0] === 'string' ? args[0].toUpperCase() : '';
  return ['OBJECT', 'MEMORY', 'SLOWLOG', 'CLIENT', 'LATENCY', 'CONFIG', 'CLUSTER', 'ACL', 'COMMAND', 'SCRIPT', 'FUNCTION', 'MODULE'].includes(name) && sub ? `${name} ${sub}` : name;
}

function classifyRedisError(error) {
  const code = String(error?.code || '');
  const message = String(error?.message || '');
  if (/^(WRONGPASS|NOAUTH)/.test(message) || /invalid (username-)?password/i.test(message)) return 'invalid_credentials';
  if (/^NOPERM/.test(message)) return 'forbidden';
  if (/DB index is out of range/i.test(message)) return 'invalid_profile';
  // Sentinel (#547): no master by that name, or no sentinel answers.
  if (/No such master|master.*not (found|known)|failed to (connect|get master)/i.test(message) && /sentinel|master/i.test(message)) return 'sentinel_master';
  if (/All sentinels are unreachable/i.test(message)) return 'unreachable';
  if (/^(LOADING|BUSY|MASTERDOWN)/.test(message)) return 'busy';
  if (/timed? ?out/i.test(message) || code === 'ETIMEDOUT') return 'timeout';
  if (/^(ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO_VERIFY|ERR_SSL)/.test(code) || /\b(ssl|tls|certificate)\b/i.test(message)) return 'tls';
  if (['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'EAI_AGAIN', 'EPIPE'].includes(code) || /Connection is closed|connect E/i.test(message)) return 'unreachable';
  return 'failed';
}

const SAFE_MESSAGE = {
  invalid_credentials: 'Redis refused the user or password',
  invalid_profile: 'The database number of the connection does not exist on this server',
  forbidden: 'The Redis user lacks a permission for this (ACL): its user needs that command or key',
  timeout: 'Redis did not answer in time',
  busy: 'Redis is loading its data or busy: try again in a moment',
  tls: 'The TLS connection to Redis failed',
  unreachable: 'Redis cannot be reached',
  sentinel_master: 'The sentinels do not know a master by that name, or cannot reach it',
  failed: 'The Redis request failed',
};

/** A classified error with a message that carries no key or value. */
function redisError(error) {
  if (error?.kind && error.safe) return error;
  const kind = classifyRedisError(error);
  const classified = Object.assign(new Error(SAFE_MESSAGE[kind]), { kind, safe: true, ...(error?.code ? { redisCode: String(error.code) } : {}) });
  // The server's own words, for the person only (not enumerable, never in an agent's answer): a
  // reply error names the problem (WRONGTYPE, syntax, a missing permission), not a value. A reply
  // that repeats the arguments is left out.
  const message = String(error?.message || '');
  if (['failed', 'forbidden'].includes(kind) && /^(WRONGTYPE|ERR|NOPERM|CROSSSLOT)\b/.test(message) && !/args beginning with/i.test(message)) {
    Object.defineProperty(classified, 'serverMessage', { value: message.slice(0, 300), enumerable: false });
  }
  return classified;
}

function tlsOptions(profile) {
  if (profile.tls === 'off') return null;
  const options = { servername: net.isIP(profile.host) ? undefined : profile.host, ...(profile.ca ? { ca: profile.ca } : {}) };
  // verify-ca: the chain against the profile's CA, without the host name (a server known by IP).
  if (profile.tls === 'verify-ca') options.checkServerIdentity = () => undefined;
  return options;
}

/** The server's name and version from INFO server: Valkey says so, Redis does not. */
function serverOf(infoText) {
  const fields = Object.fromEntries(String(infoText).split(/\r?\n/).filter(line => line.includes(':')).map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 1).trim()]));
  const valkey = Boolean(fields.valkey_version) || String(fields.server_name || '').toLowerCase() === 'valkey';
  return { engine: valkey ? 'valkey' : 'redis', version: fields.valkey_version || fields.redis_version || null, mode: fields.redis_mode || 'standalone' };
}

function createRedisClient(profile, { tunnels = defaultRegistry, Redis = require('ioredis'), iamToken = defaultIamToken } = {}) {
  const port = profile.port || DEFAULT_PORT;
  const db = Number.isInteger(profile.db) ? profile.db : 0;

  function connectOptions(endpoint) {
    const sentinel = profile.sentinel;
    // Behind Sentinel or in a cluster the server's host is not the profile's: TLS checks the name each server gives.
    const secure = (sentinel || profile.cluster) && profile.tls !== 'off' ? { ...tlsOptions(profile), servername: undefined } : tlsOptions(profile);
    return {
      ...(sentinel
        ? {
          sentinels: sentinel.sentinels, name: sentinel.master, role: 'master',
          ...(sentinel.user ? { sentinelUsername: sentinel.user } : {}), ...(sentinel.password ? { sentinelPassword: sentinel.password } : {}),
          sentinelRetryStrategy: () => null, sentinelMaxConnections: 3,
          ...(secure ? { enableTLSForSentinelMode: true, sentinelTLS: secure } : {}),
        }
        : profile.socket && !profile.transport ? { path: profile.socket } : { host: endpoint.host, port: endpoint.port }),
      ...(profile.user ? { username: profile.user } : {}),
      ...(profile.password ? { password: profile.password } : {}),
      db,
      connectionName: 'kua',
      enableAutoPipelining: true,
      connectTimeout: CONNECT_TIMEOUT_MS,
      commandTimeout: COMMAND_TIMEOUT_MS,
      lazyConnect: true,
      enableOfflineQueue: false,
      enableReadyCheck: false,
      maxRetriesPerRequest: 0,
      autoResubscribe: false,
      retryStrategy: () => null,
      reconnectOnError: () => false,
      ...(secure ? {
        tls: profile.transport
          ? { ...secure, ...(secure.checkServerIdentity ? {} : { checkServerIdentity: (_host, cert) => tls.checkServerIdentity(profile.host, cert) }) }
          : secure,
      } : {}),
    };
  }

  async function run(endpoint, fn, { values = false, writes = false, consoleReads = false, credentials = null } = {}) {
    // ElastiCache and MemoryDB with IAM (#551): the password is a token signed for the user.
    const user = credentials ? credentials.user : profile.user;
    const token = profile.iam ? await iamToken({ iam: profile.iam, host: profile.host, user }) : null;
    const connection = new Redis({
      ...connectOptions(endpoint),
      ...(credentials ? { username: credentials.user, password: credentials.password || undefined } : {}),
      ...(token ? { username: user, password: token } : {}),
      // ioredis 5 drops the command name of callBuffer under auto-pipelining: value reads go one by one.
      ...(values ? { enableAutoPipelining: false } : {}),
    });
    // ioredis reports why a connection failed (a wrong password, TLS) as an event; connect() or the
    // next command reject with a generic message: the event says what happened.
    let reported = null;
    connection.on('error', error => { reported = error; });
    try {
      await connection.connect();
      const allowed = (command, args) => {
        const name = commandName(command, args);
        if (NEVER.has(name) || NEVER.has(String(command).toUpperCase()) || !(READ_COMMANDS.has(name) || (values && VALUE_COMMANDS.has(name)) || (consoleReads && CONSOLE_COMMANDS.has(name)) || (writes && WRITE_COMMANDS.has(name)))) {
          throw Object.assign(new Error(`KUA does not run ${name} from a read`), { kind: 'invalid_query', safe: true });
        }
      };
      const call = async (command, ...args) => {
        allowed(command, args);
        return connection.call(String(command), ...args.map(String));
      };
      // Values come back as bytes: a binary value is never decoded into broken text.
      const callBuffer = async (command, ...args) => {
        allowed(command, args);
        return connection.callBuffer(String(command), ...args.map(arg => (Buffer.isBuffer(arg) ? arg : String(arg))));
      };
      const server = {
        ...serverOf(await connection.call('INFO', 'server')),
        ...(profile.sentinel ? { sentinel: profile.sentinel.master } : {}),
        ...(profile.cluster ? { node: `${endpoint.host}:${endpoint.port}` } : {}),
      };
      return await fn(call, server, callBuffer);
    } catch (error) {
      // A generic rejection ("Connection is closed", "Stream isn't writeable") after a specific event.
      const generic = ['failed', 'unreachable'].includes(classifyRedisError(error));
      const classified = redisError(reported && generic && classifyRedisError(reported) !== 'failed' ? reported : error);
      if (profile.iam && classified.kind === 'invalid_credentials') forgetElasticacheTokens();
      throw profile.iam ? elasticacheIamError(classified, { user, iam: profile.iam }) : classified;
    } finally {
      connection.disconnect();
    }
  }

  // ── Redis Cluster (#547): the masters and their slots, from CLUSTER SLOTS of the first seed that answers ──
  let topologyPromise = null;
  function topology() {
    topologyPromise ||= (async () => {
      let last = null;
      for (const seed of profile.cluster.seeds) {
        try {
          const slots = await run(seed, call => call('CLUSTER', 'SLOTS'));
          const masters = new Map();
          for (const [start, end, [host, nodePort, id] = []] of slots) {
            const address = `${host || seed.host}:${nodePort}`;
            if (!masters.has(address)) masters.set(address, { host: host || seed.host, port: Number(nodePort), id: id ? String(id) : null, slots: [] });
            masters.get(address).slots.push([Number(start), Number(end)]);
          }
          const list = [...masters.values()].sort((a, b) => a.slots[0][0] - b.slots[0][0]);
          if (!list.length) throw Object.assign(new Error('The cluster has no slots assigned'), { kind: 'failed', safe: true });
          return list;
        } catch (error) { last = error; }
      }
      throw last;
    })();
    topologyPromise.catch(() => { topologyPromise = null; });
    return topologyPromise;
  }
  const ownerOf = (masters, key) => {
    const slot = clusterKeySlot(String(key));
    return masters.find(master => master.slots.some(([start, end]) => slot >= start && slot <= end)) || masters[0];
  };
  const nodeSession = (node, fn, options) => run({ host: node.host, port: node.port }, fn, options);

  function open(fn, options = {}) {
    if (profile.cluster) {
      // One key goes to the master that owns its slot; anything else to the first master.
      return topology().then(masters => nodeSession(options.key !== undefined ? ownerOf(masters, options.key) : masters[0], fn, options));
    }
    if (!profile.transport || profile.sentinel) return run({ host: profile.host, port }, fn, options);
    if (profile.socket) return Promise.reject(Object.assign(new Error('A Unix socket cannot go through a tunnel or a proxy'), { kind: 'invalid_profile', safe: true }));
    return tunnels.through(profile.transport, { host: profile.host, port }, endpoint => run(endpoint, fn, options));
  }
  const session = (fn, options) => open(fn, { key: options?.key });
  // The person's command editor (#624): the read user, with values and single-field reads.
  const CONSOLE = { values: true, consoleReads: true };
  const consoleSession = (fn, options) => open(fn, { ...CONSOLE, key: options?.key });
  if (profile.cluster) consoleSession.cluster = { topology, nodeSession: (node, fn) => nodeSession(node, fn, CONSOLE) };
  // Cluster reads walk every master (lib/redis/cluster.js); a single-server read never sees this.
  if (profile.cluster) session.cluster = { topology, nodeSession: (node, fn) => nodeSession(node, fn) };

  return {
    engine: 'redis',
    session,
    // Level 2 (#547): the same read user, with the value commands too.
    valueSession: (fn, options) => open(fn, { values: true, key: options?.key }),
    consoleSession,
    // The person's desktop viewer reads with the write user when the connection has one.
    viewerSession: (fn, options) => open(fn, { values: true, key: options?.key, credentials: profile.writer?.user ? profile.writer : null }),
    // Level 3 (#547): an approved change, with the write user only.
    writeSession: (fn, options) => (profile.writer?.user
      ? open(fn, { values: true, writes: true, key: options?.key, credentials: profile.writer })
      : Promise.reject(Object.assign(new Error('This Redis connection has no write user'), { kind: 'no_writer', safe: true }))),
    testConnection: () => session(async (call, server) => ({ version: server.version, engine: server.engine })),
  };
}

module.exports = { CONSOLE_COMMANDS, DEFAULT_PORT, NEVER, READ_COMMANDS, VALUE_COMMANDS, WRITE_COMMANDS, classifyRedisError, commandName, createRedisClient, redisError, serverOf };
