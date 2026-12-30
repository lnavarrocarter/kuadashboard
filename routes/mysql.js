'use strict';
/**
 * routes/mysql.js
 * /api/cloud/mysql: MySQL / MariaDB structure and health, read-only (#531). Mounted behind the
 * MySQL plugin guard (server.js), so while the plugin is off every route answers PLUGIN_DISABLED.
 *
 *   GET /test                 X-Profile-Id → server version and engine, and the agent policy
 *   GET /overview             schemas and tables with sizes, 30 s cache, ?refresh=1 reads again
 *   GET /schemas/:schema      columns, indexes and foreign keys of one schema, 30 s cache
 *   GET /health               status, processes, lock waits and slowest digests, 10 s cache
 *   GET /connections          MySQL connections with their agent policy, without connecting
 *   POST /explain {sql}       the plan of a SELECT (EXPLAIN)
 *   POST /query {sql, limit}  one read statement with a row and byte limit and masked columns
 *   POST /changes {sql, reason}   preview a write an agent proposes (level 3) and store it as a plan
 *   POST /advisor/requests {finding, sql, hours}  the person turns a suggestion of the advisor into a request (desktop app only, #541)
 *   GET /changes, /changes/:id    the plans, newest first (?status=pending)
 *   POST /changes/:id/reject      close a pending plan without running it
 *   POST /changes/:id/revert      propose the undo of an applied UPDATE/DELETE (desktop app only, #539)
 *
 * There is no route that applies a change: a person approves it in the KUA desktop app, which
 * asks the server through its IPC channel (server.js), out of reach of anything that speaks HTTP.
 *
 * Requests from an AI agent (X-KUA-Actor: mcp, lib/mcp/kuaMcp.mjs) need level 1 of the connection
 * for structure and health (lib/mysql/policy.js); people in the KUA interface read those at any
 * level. /explain and /query need level 2 from every caller, whatever its headers, and each call
 * and refusal goes to the audit log with the statement but never the values.
 *
 * Profile keys (Env Manager, provider "mysql"): MYSQL_HOST, MYSQL_PORT, MYSQL_USER,
 * MYSQL_PASSWORD, MYSQL_TLS ("verify" by default, "verify-ca" or "off"), MYSQL_CA_PEM, MYSQL_AI_LEVEL (0-3)
 * MYSQL_ENVIRONMENT, MYSQL_AGENT_SCHEMAS (schemas agents may read rows from, comma-separated) and
 * MYSQL_MASK_COLUMNS (more column-name fragments to mask), MYSQL_WRITE_USER and MYSQL_WRITE_PASSWORD
 * (the user approved changes run with) and MYSQL_ALLOW_DDL (DDL on a production connection). The password never leaves this module:
 * not in answers, logs or errors. Only /query reads the rows of a user table.
 */

const { desktopGate } = require('../lib/desktopGate');
const express = require('express');
const { getStore } = require('../lib/credentialStore');
const { createMysqlClient } = require('../lib/mysql/client');
const { LEVELS, connectionPolicy, requireLevel } = require('../lib/mysql/policy');
const { agentSchemas, lexerSafeSqlMode, maskFragments, parseReadStatement, shapeResult } = require('../lib/mysql/readQuery');
const { readHealth, readOverview, readSchema } = require('../lib/mysql/structure');
const { safeError } = require('../lib/mysql/safeError');
const { evaluateAdvisor, indexTables, readAdvisorFacts } = require('../lib/mysql/advisor');
const { buildTrends, scopeTrends } = require('../lib/mysql/trends');
const { parseWriteStatement: parseChange } = require('../lib/mysql/writeStatement');
const { summarizeWorkload } = require('../lib/mysql/workload');
const { transportFromKeys } = require('../lib/databases/transport');
const { createPostgresClient } = require('../lib/postgres/client');
const postgresReads = require('../lib/postgres/structure');
const { readCell, readRows, tableFromSchema } = require('../lib/databases/rows');
const { applyEdits, newUndoId, previewEdits } = require('../lib/databases/edits');
const { runConsoleQuery } = require('../lib/databases/console');
const { parseWriteStatement, runSqlWrite } = require('../lib/databases/sqlWrites');
const { evaluatePostgresAdvisor, readPostgresAdvisorFacts } = require('../lib/postgres/advisor');
const { POSTGRES_COUNTERS } = require('../lib/postgres/workload');
const { evaluateMssqlAdvisor, readMssqlAdvisorFacts } = require('../lib/mssql/advisor');
const { MSSQL_COUNTERS } = require('../lib/mssql/workload');
const { REDIS_COUNTERS } = require('../lib/redis/workload');
const { MONGO_COUNTERS } = require('../lib/mongo/workload');
const { runAgentRead } = require('../lib/postgres/agentRead');
const { createMssqlClient } = require('../lib/mssql/client');
const mssqlReads = require('../lib/mssql/structure');
const { runAgentRead: runMssqlAgentRead } = require('../lib/mssql/agentRead');
const { memoryUndoStore } = require('../lib/mysql/undoStore');
const { createRedisClient } = require('../lib/redis/client');
const redisReads = require('../lib/redis/reads');
const { readValue: readRedisValue } = require('../lib/redis/values');
const { evaluateRedisAdvisor, readRedisAdvisorFacts } = require('../lib/redis/advisor');
const { createMongoClient } = require('../lib/mongo/client');
const mongoReads = require('../lib/mongo/reads');
const { readDocuments: readMongoDocuments } = require('../lib/mongo/documents');
const { runMongoConsole } = require('../lib/mongo/console');
const { runRedisConsole } = require('../lib/redis/console');
const { runDynamoConsole } = require('../lib/dynamodb/console');
const { runFirestoreConsole } = require('../lib/firestore/console');
const { viewItems: viewDynamoItems } = require('../lib/dynamodb/viewer');
const { viewDocuments: viewFirestoreDocuments } = require('../lib/firestore/viewer');
const { readItems: readDynamoItems } = require('../lib/dynamodb/items');
const { evaluateMongoAdvisor, readMongoAdvisorFacts } = require('../lib/mongo/advisor');
const { createSqliteClient } = require('../lib/sqlite/client');
const { sqliteAgentExplain, sqliteAgentRead } = require('../lib/sqlite/agentRead');
const sqliteReads = require('../lib/sqlite/structure');
const { evaluateSqliteAdvisor, readSqliteAdvisorFacts } = require('../lib/sqlite/advisor');
const { checkEndpoint, checkRegion, createDynamoClient } = require('../lib/dynamodb/client');
const { CACHE_NAME: ELASTICACHE_NAME } = require('../lib/databases/elasticacheIam');
const dynamoReads = require('../lib/dynamodb/reads');
const { checkEmulator: checkFirestoreEmulator, checkTarget: checkFirestoreTarget, createFirestoreClient } = require('../lib/firestore/client');
const firestoreReads = require('../lib/firestore/reads');
const { readDocuments: readFirestoreDocuments } = require('../lib/firestore/documents');
const { evaluateFirestoreAdvisor, readFirestoreAdvisorFacts } = require('../lib/firestore/advisor');
const { evaluateDynamoAdvisor, readDynamoAdvisorFacts } = require('../lib/dynamodb/advisor');
const { listAwsDatabases } = require('../lib/databases/cloudImport');
const { listGcpDatabases } = require('../lib/databases/cloudSql');
const { listAwsCaches, listGcpCaches } = require('../lib/databases/cacheImport');
const { awsCaFor } = require('../lib/databases/awsCa');

// The engine of a connection (#546): MySQL and MariaDB share one client; PostgreSQL has its own.
// Redis and Valkey (#547) share one client; MongoDB, Atlas and DocumentDB (#548) another; SQLite
// files on this computer (#549) a third; DynamoDB tables of an AWS profile (#550) a fourth.
// Firestore databases of a GCP profile (#550) a fifth.
// SQL Server, Azure SQL and RDS for SQL Server (#627) a sixth, with every SQL feature PostgreSQL has.
const ENGINES = new Set(['postgres', 'redis', 'mongo', 'sqlite', 'dynamodb', 'firestore', 'mssql']);
const engineOf = keys => (ENGINES.has(String(keys.DB_ENGINE || '').toLowerCase()) ? String(keys.DB_ENGINE).toLowerCase() : 'mysql');
const CLIENTS = { mssql: createMssqlClient, postgres: createPostgresClient, redis: createRedisClient, mongo: createMongoClient, sqlite: createSqliteClient, dynamodb: createDynamoClient, firestore: createFirestoreClient };
const createDatabaseClient = (profile, options) => (CLIENTS[profile.engine] || createMysqlClient)(profile, options);
/** What Redis, MongoDB, DynamoDB and Firestore connections do not do in KUA: SQL and rows. */
const NOT_SQL = { redis: 'Redis', mongo: 'MongoDB', dynamodb: 'DynamoDB', firestore: 'Firestore' };
const isSqlEngine = profile => !NOT_SQL[profile.engine];
// Engines whose workload KUA records (#541, #546; Redis/Valkey and MongoDB #603): not SQLite files
// (no statement statistics) nor DynamoDB (its metrics are CloudWatch's, billed).
const WORKLOAD_ENGINES = new Set(['mysql', 'postgres', 'redis', 'mongo', 'mssql']);
const WORKLOAD_COUNTERS = { postgres: POSTGRES_COUNTERS, mssql: MSSQL_COUNTERS, redis: REDIS_COUNTERS, mongo: MONGO_COUNTERS };
function requireWorkloadEngine(profile) {
  if (!WORKLOAD_ENGINES.has(profile.engine || 'mysql')) throw Object.assign(new Error('Recording the workload is not available for this engine'), { kind: 'unsupported_engine' });
}
function requireSqlEngine(profile, what) {
  if (!isSqlEngine(profile)) throw Object.assign(new Error(`${what} is not available for ${NOT_SQL[profile.engine]} connections yet`), { kind: 'unsupported_engine' });
}
// Engines with a query editor (#560; MongoDB #623, epic #628): every SQL engine, and the others as
// their own editor arrives.
const CONSOLE_ENGINES = new Set(['mongo', 'redis', 'dynamodb', 'firestore']);
function requireConsoleEngine(profile) {
  if (!isSqlEngine(profile) && !CONSOLE_ENGINES.has(profile.engine)) throw Object.assign(new Error(`The query editor is not available for ${NOT_SQL[profile.engine]} connections yet`), { kind: 'unsupported_engine' });
}
// MongoDB (#548), SQLite files (#549) and DynamoDB (#550) take every level: reads at 2,
// approved changes at 3.
// Firestore (#550): documents at level 2, each read billed; approved writes at level 3.
const MAX_LEVEL = { mongo: 3, sqlite: 3, dynamodb: 3, firestore: 3 };
/** Changes to rows: a SQLite file only when its connection allows them (#549). */
function requireWritableEngine(profile) {
  if (profile.engine === 'sqlite' && !profile.writer) throw Object.assign(new Error('This SQLite connection does not allow changes: allow them in the connection\'s settings'), { kind: 'no_writer' });
}
/** The writer of a reviewed change; a SQLite file is copied first, and the answer names the copy. */
function reviewedWriter(client, sink = {}) {
  if (client.engine !== 'sqlite') return client.writeSession;
  return fn => client.writeSession(async (query, server) => {
    Object.assign(sink, { backup: server.backup, backupSkipped: server.backupSkipped });
    return fn(query, server);
  }, { backup: true });
}
/** The agent policy of a connection, held to what its engine offers today. */
function policyOf(keys) {
  const policy = connectionPolicy(keys);
  const max = MAX_LEVEL[engineOf(keys)];
  return max !== undefined && policy.level > max ? { ...policy, level: max, id: LEVELS[max].id } : policy;
}

const ADVISOR_CACHE_MS = 60 * 1000;
const MAX_WINDOW_HOURS = 30 * 24;

const STRUCTURE_CACHE_MS = 30 * 1000;
const HEALTH_CACHE_MS = 10 * 1000;
const STATUS_BY_KIND = {
  invalid_profile: 400, invalid_schema: 400, not_found: 404, sentinel_master: 502, invalid_credentials: 401, forbidden: 403,
  unsupported_engine: 400, unsupported: 400, invalid_request: 400, row_changed: 409, confirm_required: 428, constraint: 409, query_failed: 422,
  // The tunnel or proxy in front of the server (#545).
  ssh_auth: 401, proxy_auth: 401, host_key_unknown: 409, host_key_changed: 502, ssh_failed: 502, proxy_failed: 502,
  policy: 403, schema_not_allowed: 403, invalid_query: 400, no_writer: 409, busy: 429, tls: 502, unreachable: 502, timeout: 504, failed: 502,
};

async function resolveMysqlProfile(profileId, store = getStore()) {
  if (!profileId) throw Object.assign(new Error('X-Profile-Id header is required'), { kind: 'invalid_profile' });
  const keys = await store.getRawKeys(profileId);
  if (!keys) throw Object.assign(new Error('Credential profile not found'), { kind: 'not_found' });
  return profileFromKeys(keys);
}

/** host:port items (comma-separated) after the first one, deduplicated; IPv6 in brackets. */
function hostList(first, more, defaultPort, what) {
  const items = [first, ...String(more || '').split(',')].map(item => item.trim()).filter(Boolean).map(item => {
    const match = /^\[?([^\]\s]+?)\]?(?::(\d{1,5}))?$/.exec(item);
    if (!match) throw Object.assign(new Error(`"${item.slice(0, 80)}" is not a host:port of a ${what}`), { kind: 'invalid_profile' });
    return { host: match[1], port: Number(match[2] || defaultPort) };
  });
  const unique = [...new Map(items.map(item => [`${item.host}:${item.port}`, item])).values()];
  if (unique.length > 10) throw Object.assign(new Error(`A connection lists at most 10 ${what}s`), { kind: 'invalid_profile' });
  return unique;
}

/**
 * Redis topologies (#547). Sentinel: MYSQL_HOST and MYSQL_PORT name the first sentinel,
 * DB_REDIS_SENTINELS more of them (host:port, comma-separated), DB_REDIS_MASTER the master's name; the
 * sentinels answer where the master is. Cluster: MYSQL_HOST and MYSQL_PORT name a first node,
 * DB_REDIS_NODES more seeds; KUA asks them for the masters and their slots, and database 0 only.
 */
function redisTopologyFromKeys(keys) {
  const mode = String(keys.DB_REDIS_MODE || 'standalone').toLowerCase();
  if (mode === 'standalone') return null;
  if (!['sentinel', 'cluster'].includes(mode)) throw Object.assign(new Error('DB_REDIS_MODE must be "standalone", "sentinel" or "cluster"'), { kind: 'invalid_profile' });
  if (mode === 'cluster') {
    if (keys.MYSQL_SOCKET) throw Object.assign(new Error('A Redis Cluster connection uses host names, not a Unix socket'), { kind: 'invalid_profile' });
    if (keys.DB_TRANSPORT && keys.DB_TRANSPORT !== 'direct') throw Object.assign(new Error('A Redis Cluster connection cannot go through an SSH tunnel or a proxy yet: its nodes are other addresses'), { kind: 'invalid_profile' });
    if (keys.MYSQL_DATABASE && String(keys.MYSQL_DATABASE) !== '0') throw Object.assign(new Error('Redis Cluster has database 0 only'), { kind: 'invalid_profile' });
    return { cluster: { seeds: hostList(`${keys.MYSQL_HOST}:${keys.MYSQL_PORT || 6379}`, keys.DB_REDIS_NODES, 6379, 'cluster node') } };
  }
  const master = String(keys.DB_REDIS_MASTER || '').trim();
  if (!master || master.length > 200 || /\s/.test(master)) throw Object.assign(new Error('A Sentinel connection needs DB_REDIS_MASTER, the name the sentinels give the master'), { kind: 'invalid_profile' });
  if (keys.MYSQL_SOCKET) throw Object.assign(new Error('A Sentinel connection uses host names, not a Unix socket'), { kind: 'invalid_profile' });
  if (keys.DB_TRANSPORT && keys.DB_TRANSPORT !== 'direct') throw Object.assign(new Error('A Sentinel connection cannot go through an SSH tunnel or a proxy yet: the master it answers is another address'), { kind: 'invalid_profile' });
  const sentinels = hostList(`${keys.MYSQL_HOST}:${keys.MYSQL_PORT || 26379}`, keys.DB_REDIS_SENTINELS, 26379, 'sentinel');
  return { sentinel: { master, sentinels, user: keys.DB_REDIS_SENTINEL_USER || null, password: keys.DB_REDIS_SENTINEL_PASSWORD || '' } };
}

/**
 * MongoDB (#548): MYSQL_HOST and MYSQL_PORT name the server (or the SRV name with DB_MONGO_SRV),
 * DB_MONGO_HOSTS more members of a replica set, DB_MONGO_REPLICA_SET its name and
 * DB_MONGO_AUTH_SOURCE the database the user authenticates against (admin by default).
 */
function mongoFromKeys(keys) {
  const srv = ['1', 'true', 'yes', 'on'].includes(String(keys.DB_MONGO_SRV || '').toLowerCase());
  if (keys.MYSQL_SOCKET) throw Object.assign(new Error('A MongoDB connection uses a host name, not a Unix socket'), { kind: 'invalid_profile' });
  const hosts = keys.DB_MONGO_HOSTS ? hostList(`${keys.MYSQL_HOST}:${keys.MYSQL_PORT || 27017}`, keys.DB_MONGO_HOSTS, 27017, 'replica set member').slice(1) : [];
  if (srv && hosts.length) throw Object.assign(new Error('A mongodb+srv connection takes its hosts from DNS: leave DB_MONGO_HOSTS empty'), { kind: 'invalid_profile' });
  if ((srv || hosts.length) && keys.DB_TRANSPORT && keys.DB_TRANSPORT !== 'direct') {
    throw Object.assign(new Error('mongodb+srv and replica sets with several hosts cannot go through an SSH tunnel or a proxy yet'), { kind: 'invalid_profile' });
  }
  const replicaSet = String(keys.DB_MONGO_REPLICA_SET || '').trim();
  const authSource = String(keys.DB_MONGO_AUTH_SOURCE || '').trim();
  if (replicaSet && !/^[\w.-]{1,64}$/.test(replicaSet)) throw Object.assign(new Error('DB_MONGO_REPLICA_SET is a replica set name'), { kind: 'invalid_profile' });
  if (authSource && !/^[^/\\. "$*<>:|?]{1,64}$/.test(authSource)) throw Object.assign(new Error('DB_MONGO_AUTH_SOURCE is a database name'), { kind: 'invalid_profile' });
  return { srv, hosts, replicaSet: replicaSet || null, authSource: authSource || null };
}

/**
 * SQLite (#549): DB_SQLITE_PATH is the file, on this computer; there is no server, user or tunnel.
 * The file itself is checked when a session opens it (lib/sqlite/client.js).
 */
function sqliteFromKeys(keys) {
  const file = String(keys.DB_SQLITE_PATH || '').trim();
  if (!file) throw Object.assign(new Error('The profile needs DB_SQLITE_PATH, the SQLite file'), { kind: 'invalid_profile' });
  if (keys.DB_TRANSPORT && keys.DB_TRANSPORT !== 'direct') throw Object.assign(new Error('A SQLite file is opened on this computer: it takes no SSH tunnel or proxy'), { kind: 'invalid_profile' });
  return {
    engine: 'sqlite',
    file,
    host: null,
    socket: null,
    transport: null,
    database: 'main',
    user: null,
    password: '',
    tls: 'off',
    ca: null,
    policy: policyOf(keys),
    agentSchemas: [],
    maskColumns: maskFragments(keys.MYSQL_MASK_COLUMNS),
    // The person allows changes to the file (#549): KUA writes it itself, after a review and a copy.
    writer: ['1', 'true', 'yes', 'on'].includes(String(keys.DB_SQLITE_WRITES || '').toLowerCase()) ? { user: 'KUA' } : null,
    allowDdl: false,
    workload: false,
  };
}

/**
 * DynamoDB (#550): DB_AWS_PROFILE is an AWS profile KUA already has (a stored profile id or
 * local:<name>), DB_AWS_REGION the region (the profile's when empty) and DB_DYNAMODB_ENDPOINT,
 * optional, DynamoDB Local or an AWS endpoint (checked by lib/dynamodb/client.js).
 */
function dynamoFromKeys(keys) {
  const awsProfile = String(keys.DB_AWS_PROFILE || '').trim();
  if (!awsProfile || awsProfile.length > 200) throw Object.assign(new Error('The profile needs DB_AWS_PROFILE, the AWS profile whose tables it shows'), { kind: 'invalid_profile' });
  if (keys.DB_TRANSPORT && keys.DB_TRANSPORT !== 'direct') throw Object.assign(new Error('DynamoDB is reached through the AWS API: it takes no SSH tunnel or proxy'), { kind: 'invalid_profile' });
  const aws = { profile: awsProfile, region: checkRegion(String(keys.DB_AWS_REGION || '').trim() || null), endpoint: String(keys.DB_DYNAMODB_ENDPOINT || '').trim() || null };
  checkEndpoint(aws.endpoint);
  // Level 3 (#550): approved changes run with this AWS profile (it may be the same as the reader's).
  const writeProfile = String(keys.DB_DYNAMODB_WRITE_PROFILE || '').trim();
  if (writeProfile.length > 200) throw Object.assign(new Error('DB_DYNAMODB_WRITE_PROFILE is too long'), { kind: 'invalid_profile' });
  return {
    engine: 'dynamodb', aws, host: null, socket: null, transport: null, database: null, user: null, password: '', tls: 'verify', ca: null,
    policy: policyOf(keys), agentSchemas: [], maskColumns: maskFragments(keys.MYSQL_MASK_COLUMNS), writer: writeProfile ? { user: writeProfile, awsProfile: writeProfile } : null, allowDdl: false, workload: false,
  };
}

/**
 * Firestore (#550): DB_GCP_PROFILE is a GCP profile KUA already has (a stored profile id or
 * local:<gcloud config>); DB_GCP_PROJECT another project than the profile's; DB_FIRESTORE_DATABASE
 * a named database ((default) otherwise); DB_FIRESTORE_EMULATOR the emulator on this computer, which
 * needs no profile (checked by lib/firestore/client.js).
 */
function firestoreFromKeys(keys) {
  const gcp = {
    profile: String(keys.DB_GCP_PROFILE || '').trim() || null,
    project: String(keys.DB_GCP_PROJECT || '').trim() || null,
    database: String(keys.DB_FIRESTORE_DATABASE || '').trim() || '(default)',
    emulator: String(keys.DB_FIRESTORE_EMULATOR || '').trim() || null,
  };
  if (keys.DB_TRANSPORT && keys.DB_TRANSPORT !== 'direct') throw Object.assign(new Error('Firestore is reached through the Google API: it takes no SSH tunnel or proxy'), { kind: 'invalid_profile' });
  gcp.emulator = checkFirestoreEmulator(gcp.emulator);
  if (gcp.emulator && !gcp.project) throw Object.assign(new Error('The Firestore emulator needs DB_GCP_PROJECT, the project id the app uses'), { kind: 'invalid_profile' });
  checkFirestoreTarget(gcp);
  // Approved changes (level 3) run with a write profile: a GCP profile allowed to write documents,
  // or, on the emulator, "emulator" (it takes no credentials).
  const writeProfile = String(keys.DB_FIRESTORE_WRITE_PROFILE || '').trim();
  if (writeProfile && !/^[\w:.@-]{1,200}$/.test(writeProfile)) throw Object.assign(new Error('DB_FIRESTORE_WRITE_PROFILE is not a GCP profile'), { kind: 'invalid_profile' });
  if (writeProfile === 'emulator' && !gcp.emulator) throw Object.assign(new Error('DB_FIRESTORE_WRITE_PROFILE "emulator" is for an emulator connection: choose a GCP profile'), { kind: 'invalid_profile' });
  const writer = writeProfile ? { user: writeProfile, gcpProfile: writeProfile === 'emulator' ? null : writeProfile } : null;
  return {
    engine: 'firestore', gcp, host: null, socket: null, transport: null, database: gcp.database, user: null, password: '', tls: 'verify', ca: null,
    policy: policyOf(keys), agentSchemas: [], maskColumns: maskFragments(keys.MYSQL_MASK_COLUMNS), writer, allowDdl: false, workload: false,
  };
}

/**
 * IAM sign-in to RDS and Aurora (#551): DB_AUTH=aws-iam signs a token per session with the AWS
 * profile DB_AWS_PROFILE (lib/databases/rdsIam.js) instead of a stored password. The token goes as
 * a clear-text password, so TLS must be on; a Unix socket is never an RDS server.
 */
function iamFromKeys(keys, engine, tls) {
  const auth = String(keys.DB_AUTH || 'password').toLowerCase();
  if (auth === 'password') return null;
  if (!['aws-iam', 'gcp-iam'].includes(auth)) throw Object.assign(new Error('DB_AUTH must be "password", "aws-iam" or "gcp-iam"'), { kind: 'invalid_profile' });
  if (!['mysql', 'postgres', 'redis'].includes(engine)) throw Object.assign(new Error('IAM sign-in is for MySQL, MariaDB and PostgreSQL on RDS, Aurora and Cloud SQL, and for Redis and Valkey on ElastiCache and MemoryDB'), { kind: 'invalid_profile' });
  if (engine === 'redis' && auth !== 'aws-iam') throw Object.assign(new Error('Redis IAM sign-in is for ElastiCache and MemoryDB: DB_AUTH "aws-iam"'), { kind: 'invalid_profile' });
  if (tls === 'off') throw Object.assign(new Error('IAM sign-in sends its token as the password: turn TLS on for this connection'), { kind: 'invalid_profile' });
  if (keys.MYSQL_SOCKET) throw Object.assign(new Error('IAM sign-in needs the host name of the server, not a socket'), { kind: 'invalid_profile' });
  // Cloud SQL (gcp-iam): the GCP profile's access token is the password of an IAM database user.
  if (auth === 'gcp-iam') {
    const gcpProfile = String(keys.DB_GCP_PROFILE || '').trim();
    if (!/^[\w:.@-]{1,200}$/.test(gcpProfile)) throw Object.assign(new Error('Cloud SQL IAM sign-in needs DB_GCP_PROFILE, the GCP profile whose account signs in'), { kind: 'invalid_profile' });
    return { provider: 'gcp', profile: gcpProfile };
  }
  const awsProfile = String(keys.DB_AWS_PROFILE || '').trim();
  if (!awsProfile || awsProfile.length > 200) throw Object.assign(new Error('IAM sign-in needs DB_AWS_PROFILE, the AWS profile that signs the token'), { kind: 'invalid_profile' });
  const region = checkRegion(String(keys.DB_AWS_REGION || '').trim() || null);
  if (engine !== 'redis') return { provider: 'aws', profile: awsProfile, region };
  // ElastiCache and MemoryDB (#551): the token names the cache, not the host, and an IAM user.
  if (String(keys.DB_REDIS_MODE || '').toLowerCase() === 'sentinel') throw Object.assign(new Error('ElastiCache and MemoryDB have no Sentinel: IAM sign-in is for a primary endpoint or a cluster'), { kind: 'invalid_profile' });
  const cacheKind = String(keys.DB_CACHE_KIND || 'elasticache').toLowerCase();
  if (!['elasticache', 'serverless', 'memorydb'].includes(cacheKind)) throw Object.assign(new Error('DB_CACHE_KIND must be "elasticache", "serverless" or "memorydb"'), { kind: 'invalid_profile' });
  const cacheName = String(keys.DB_CACHE_NAME || '').trim();
  if (!ELASTICACHE_NAME.test(cacheName)) throw Object.assign(new Error('ElastiCache IAM sign-in needs DB_CACHE_NAME: the replication group, serverless cache or MemoryDB cluster name'), { kind: 'invalid_profile' });
  if (!keys.MYSQL_USER) throw Object.assign(new Error('ElastiCache IAM sign-in needs the user: an IAM-enabled user whose id and name are the same'), { kind: 'invalid_profile' });
  return { provider: 'aws', profile: awsProfile, region, cacheName, cacheKind };
}

/** SQL Server's own settings (#627): a named instance and how the user signs in. */
function mssqlFromKeys(keys) {
  const auth = String(keys.DB_MSSQL_AUTH || 'sql').toLowerCase();
  if (!['sql', 'ntlm', 'entra-password', 'entra-service-principal'].includes(auth)) throw Object.assign(new Error('DB_MSSQL_AUTH must be sql, ntlm, entra-password or entra-service-principal'), { kind: 'invalid_profile' });
  const instance = String(keys.DB_MSSQL_INSTANCE || '').trim();
  if (instance && !/^[\w$-]{1,16}$/.test(instance)) throw Object.assign(new Error('DB_MSSQL_INSTANCE is an instance name of up to 16 letters, digits, _, $ or -'), { kind: 'invalid_profile' });
  const tenant = String(keys.DB_MSSQL_TENANT || '').trim();
  if (tenant && !/^[\w.-]{1,100}$/.test(tenant)) throw Object.assign(new Error('DB_MSSQL_TENANT is an Entra tenant id or domain'), { kind: 'invalid_profile' });
  const domain = String(keys.DB_MSSQL_DOMAIN || '').trim();
  if (auth === 'ntlm' && !/^[\w.-]{1,100}$/.test(domain)) throw Object.assign(new Error('Windows sign-in (NTLM) needs DB_MSSQL_DOMAIN'), { kind: 'invalid_profile' });
  if (keys.MYSQL_SOCKET) throw Object.assign(new Error('SQL Server connects over TCP: leave the socket empty'), { kind: 'invalid_profile' });
  return { auth, ...(instance ? { instance } : {}), ...(tenant ? { tenant } : {}), ...(domain ? { domain } : {}) };
}

/** A connection from its keys, stored or typed in the connect dialog and not yet saved (#544). */
function profileFromKeys(keys) {
  const engine = engineOf(keys);
  if (engine === 'sqlite') return sqliteFromKeys(keys);
  if (engine === 'dynamodb') return dynamoFromKeys(keys);
  if (engine === 'firestore') return firestoreFromKeys(keys);
  // A Redis server may have no user: the default user, with or without a password (#547). A
  // MongoDB server may run without authentication (#548).
  // Through the Cloud SQL Auth Proxy (#551) the instance's connection name replaces the host.
  const viaProxy = String(keys.DB_TRANSPORT || '').toLowerCase() === 'cloudsql-proxy';
  if (viaProxy && !['mysql', 'postgres'].includes(engine)) throw Object.assign(new Error('The Cloud SQL Auth Proxy is for Cloud SQL MySQL and PostgreSQL'), { kind: 'invalid_profile' });
  if ((!keys.MYSQL_HOST && !keys.MYSQL_SOCKET && !viaProxy) || (!keys.MYSQL_USER && !['redis', 'mongo'].includes(engine))) {
    throw Object.assign(new Error('The profile needs MYSQL_HOST (or MYSQL_SOCKET) and MYSQL_USER'), { kind: 'invalid_profile' });
  }
  const db = engine === 'redis' ? Number.parseInt(keys.MYSQL_DATABASE || '0', 10) : null;
  if (engine === 'redis' && (!Number.isInteger(db) || db < 0)) throw Object.assign(new Error('MYSQL_DATABASE is a database number for Redis'), { kind: 'invalid_profile' });
  const redisTopology = engine === 'redis' ? redisTopologyFromKeys(keys) : null;
  const mongo = engine === 'mongo' ? mongoFromKeys(keys) : null;
  const mssql = engine === 'mssql' ? mssqlFromKeys(keys) : null;
  const policy = policyOf(keys);
  // The proxy encrypts the hop to Cloud SQL and, with GCP IAM, signs in for the client: the local
  // link to 127.0.0.1 is plain and carries no token.
  const tls = viaProxy ? 'off' : String(keys.MYSQL_TLS || 'verify').toLowerCase();
  if (!['verify', 'verify-ca', 'off'].includes(tls)) throw Object.assign(new Error('MYSQL_TLS must be "verify", "verify-ca" or "off"'), { kind: 'invalid_profile' });
  if (viaProxy && String(keys.DB_AUTH || '').toLowerCase() === 'aws-iam') throw Object.assign(new Error('AWS IAM sign-in is for RDS: through the Cloud SQL Auth Proxy use GCP IAM'), { kind: 'invalid_profile' });
  const iam = viaProxy ? null : iamFromKeys(keys, engine, tls);
  return {
    ...(iam ? { iam } : {}),
    engine,
    ...(engine === 'redis' ? { db, ...(redisTopology || {}) } : {}),
    ...(mongo ? { mongo } : {}),
    ...(mssql ? { mssql } : {}),
    host: keys.MYSQL_HOST || (viaProxy ? String(keys.DB_CLOUDSQL_INSTANCE || '') : 'localhost'),
    socket: keys.MYSQL_SOCKET || null,
    // An SSH tunnel or a proxy in front of the server (#545); null connects directly.
    transport: transportFromKeys(keys),
    database: keys.MYSQL_DATABASE || null,
    port: keys.MYSQL_PORT ? Number(keys.MYSQL_PORT) : undefined,
    user: keys.MYSQL_USER || null,
    password: keys.MYSQL_PASSWORD || '',
    tls,
    // RDS, Aurora and DocumentDB host names verify against Amazon's bundle unless the connection
    // brings its own CA (#551, lib/databases/awsCa.js).
    ca: viaProxy ? null : keys.MYSQL_CA_PEM || (tls !== 'off' ? awsCaFor(keys.MYSQL_HOST) : null),
    ...(!keys.MYSQL_CA_PEM && tls !== 'off' && awsCaFor(keys.MYSQL_HOST) ? { caSource: 'aws' } : {}),
    policy,
    agentSchemas: agentSchemas(keys.MYSQL_AGENT_SCHEMAS),
    maskColumns: maskFragments(keys.MYSQL_MASK_COLUMNS),
    // The write user runs only changes a person approved in KUA (#534); it is never used to read.
    writer: keys.MYSQL_WRITE_USER ? { user: keys.MYSQL_WRITE_USER, password: keys.MYSQL_WRITE_PASSWORD || '' } : null,
    allowDdl: ['1', 'true', 'yes'].includes(String(keys.MYSQL_ALLOW_DDL || '').toLowerCase()),
    // The person chooses to record the workload of a connection (#541); it is sampled while KUA runs.
    workload: ['1', 'true', 'yes', 'on'].includes(String(keys.MYSQL_WORKLOAD || '').toLowerCase()),
  };
}

/** The MySQL connections that record their workload (lib/mysql/workloadSampler.js). */
async function listWorkloadTargets(store = getStore()) {
  const profiles = (await store.listProfiles()).filter(profile => profile.provider === 'mysql');
  const targets = [];
  for (const profile of profiles) {
    const keys = (await store.getRawKeys(profile.id)) || {};
    // Each engine samples its own counters (lib/postgres/workload.js, #546; lib/redis/workload.js and
    // lib/mongo/workload.js, #603). Redis and MongoDB may connect without a user.
    const engine = engineOf(keys);
    const reachable = engine === 'redis' || engine === 'mongo'
      ? Boolean(keys.MYSQL_HOST || keys.MYSQL_SOCKET)
      : Boolean((keys.MYSQL_HOST || keys.MYSQL_SOCKET) && keys.MYSQL_USER);
    if (WORKLOAD_ENGINES.has(engine) && ['1', 'true', 'yes', 'on'].includes(String(keys.MYSQL_WORKLOAD || '').toLowerCase()) && reachable) targets.push(profile.id);
  }
  return targets;
}

/** The MySQL profiles and their agent policy, read from the store: no server is contacted. */
async function listMysqlConnections(store = getStore()) {
  const profiles = (await store.listProfiles()).filter(profile => profile.provider === 'mysql');
  return Promise.all(profiles.map(async profile => {
    const keys = (await store.getRawKeys(profile.id)) || {};
    // The cloud resources the connection was imported from (ARNs or GCP keys, space-separated: an
    // Aurora cluster and its instances) link it to KUApps (#551).
    const cloudResources = String(keys.DB_CLOUD_RESOURCE || '').split(/\s+/).filter(Boolean).slice(0, 32).map(item => item.slice(0, 512));
    return { id: profile.id, name: profile.name, engine: engineOf(keys), policy: policyOf(keys), ...(keys.MYSQL_AGENT_SCHEMAS ? { agentSchemas: agentSchemas(keys.MYSQL_AGENT_SCHEMAS) } : {}), ...(cloudResources.length ? { cloudResources } : {}) };
  }));
}

const isAgent = req => String(req.get('X-KUA-Actor') || '').toLowerCase() === 'mcp';

// A MySQL message that can carry a value is answered with its code only (lib/mysql/safeError.js).
const readError = safeError;
// Only the user, in KUA, changes the level: an agent is told so instead of retrying.
const POLICY_HINT = 'The user can change it in KUA → Databases → the connection\'s Overview; do not retry until they do';

// What the connect dialog shows to edit a connection (#544): every setting but the passwords.
const DIALOG_KEYS = ['DB_ENGINE', 'MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_USER', 'MYSQL_SOCKET', 'MYSQL_DATABASE', 'MYSQL_TLS', 'MYSQL_CA_PEM', 'MYSQL_ENVIRONMENT',
  'MYSQL_AI_LEVEL', 'MYSQL_AGENT_SCHEMAS', 'MYSQL_MASK_COLUMNS', 'MYSQL_WRITE_USER', 'MYSQL_ALLOW_DDL', 'MYSQL_WORKLOAD',
  'DB_CLOUD_RESOURCE', 'DB_TRANSPORT', 'DB_SSM_TARGET', 'DB_CLOUDSQL_INSTANCE', 'DB_CLOUDSQL_PRIVATE_IP', 'DB_SSH_HOST', 'DB_SSH_PORT', 'DB_SSH_USER', 'DB_SSH_HOST_KEY', 'DB_PROXY_HOST', 'DB_PROXY_PORT', 'DB_PROXY_USER',
  'DB_MSSQL_AUTH', 'DB_MSSQL_INSTANCE', 'DB_MSSQL_TENANT', 'DB_MSSQL_DOMAIN',
  'DB_REDIS_MODE', 'DB_REDIS_MASTER', 'DB_REDIS_SENTINELS', 'DB_REDIS_SENTINEL_USER', 'DB_REDIS_NODES',
  'DB_MONGO_SRV', 'DB_MONGO_HOSTS', 'DB_MONGO_REPLICA_SET', 'DB_MONGO_AUTH_SOURCE', 'DB_SQLITE_PATH', 'DB_SQLITE_WRITES', 'DB_DYNAMODB_WRITE_PROFILE', 'DB_FIRESTORE_WRITE_PROFILE',
  'DB_AWS_PROFILE', 'DB_AWS_REGION', 'DB_DYNAMODB_ENDPOINT', 'DB_AUTH', 'DB_GCP_PROFILE', 'DB_GCP_PROJECT', 'DB_FIRESTORE_DATABASE', 'DB_FIRESTORE_EMULATOR', 'DB_CACHE_NAME', 'DB_CACHE_KIND'];
const DIALOG_SECRETS = ['MYSQL_PASSWORD', 'MYSQL_WRITE_PASSWORD', 'DB_SSH_PASSWORD', 'DB_SSH_PRIVATE_KEY', 'DB_SSH_PASSPHRASE', 'DB_PROXY_PASSWORD', 'DB_REDIS_SENTINEL_PASSWORD'];

function createMysqlRouter({
  readKeys = profileId => getStore().getRawKeys(profileId),
  resolveProfile = resolveMysqlProfile,
  listConnections = listMysqlConnections,
  audit = require('../lib/auditLog'),
  changes = null,
  createClient = createDatabaseClient,
  overview = readOverview,
  schema = readSchema,
  health = readHealth,
  postgres = { overview: postgresReads.readOverview, schema: postgresReads.readSchema, health: postgresReads.readHealth },
  mssql = { overview: mssqlReads.readOverview, schema: mssqlReads.readSchema, health: mssqlReads.readHealth },
  redis = { overview: redisReads.readOverview, schema: redisReads.readKeyspace, health: redisReads.readHealth, scan: redisReads.scanKeys, value: readRedisValue },
  redisAdvisor = { facts: readRedisAdvisorFacts, evaluate: evaluateRedisAdvisor },
  mongo = { overview: mongoReads.readOverview, schema: mongoReads.readDatabase, health: mongoReads.readHealth },
  mongoAdvisor = { facts: readMongoAdvisorFacts, evaluate: evaluateMongoAdvisor },
  sqlite = { overview: sqliteReads.readOverview, schema: sqliteReads.readSchema, health: sqliteReads.readHealth },
  sqliteAdvisor = { facts: readSqliteAdvisorFacts, evaluate: evaluateSqliteAdvisor },
  dynamodb = { overview: dynamoReads.readOverview, schema: dynamoReads.readTable, health: dynamoReads.readHealth },
  dynamoAdvisor = { facts: readDynamoAdvisorFacts, evaluate: evaluateDynamoAdvisor },
  firestore = { overview: firestoreReads.readOverview, schema: firestoreReads.readCollection, health: firestoreReads.readHealth },
  firestoreAdvisor = { facts: readFirestoreAdvisorFacts, evaluate: evaluateFirestoreAdvisor },
  listCloudDatabases = listAwsDatabases,
  listGcpCloudSql = listGcpDatabases,
  listCaches = { aws: listAwsCaches, gcp: listGcpCaches },
  advisorFacts = readAdvisorFacts,
  postgresAdvisor = { facts: readPostgresAdvisorFacts, evaluate: evaluatePostgresAdvisor },
  mssqlAdvisor = { facts: readMssqlAdvisorFacts, evaluate: evaluateMssqlAdvisor },
  workload = null,
  undo = memoryUndoStore(),
  now = () => Date.now(),
} = {}) {
  const router = express.Router();
  const cache = new Map();

  const fail = (res, error) => res.status(STATUS_BY_KIND[error.kind] || 500).json({
    error: error.kind === 'policy' ? `${error.message}. ${POLICY_HINT}` : (error.message || 'MySQL request failed'),
    ...(error.kind ? { code: error.kind } : {}),
    ...(error.needed !== undefined ? { needed: error.needed, level: error.level } : {}),
  });

  /** The profile, checked against the agent level when an agent asks. */
  async function profileFor(req, needed) {
    const profile = await resolveProfile(req.get('X-Profile-Id') || '');
    if (isAgent(req)) requireLevel(profile.policy, needed);
    return profile;
  }

  function record(req, action, details, level = 'info') {
    try {
      audit?.log({ category: 'mysql', action, resource: req.get('X-Profile-Id') || '', context: 'mysql', level, details });
    } catch { /* the audit log never breaks a read */ }
  }

  // One cached read per profile and key; ?refresh=1 reads again.
  const cached = (key, ttl, read) => async (req, res) => {
    const profileId = req.get('X-Profile-Id') || '';
    const cacheKey = `${profileId}\u0000${key(req)}`;
    try {
      // The profile is read on every request, so a changed agent level shows at once.
      const profile = await profileFor(req, 1);
      const hit = cache.get(cacheKey);
      // hasWriter: whether approved changes can run (the Redis view says so at level 3).
      const hasWriter = Boolean(profile.writer?.user);
      if (hit && req.query.refresh !== '1' && now() - hit.at < ttl) return res.json({ ...hit.body, policy: profile.policy, hasWriter, cached: true });
      const body = { ...(await read(createClient(profile), req)), readAt: new Date(now()).toISOString() };
      cache.set(cacheKey, { at: now(), body });
      res.json({ ...body, policy: profile.policy, hasWriter });
    } catch (error) { fail(res, error); }
  };

  router.get('/test', async (req, res) => {
    try {
      const profile = await profileFor(req, 1);
      res.json({ ...(await createClient(profile).testConnection()), tls: profile.tls, policy: profile.policy });
    } catch (error) { fail(res, error); }
  });

  // ── Connect dialog (#544): only the person, never an agent ────────────────────
  const personOnly = (req, res) => {
    if (!isAgent(req)) return true;
    res.status(403).json({ error: 'Only the person configures connections in KUA', code: 'forbidden' });
    return false;
  };

  /** The settings of a stored connection without its passwords, to edit it. */
  router.get('/connection', async (req, res) => {
    if (!personOnly(req, res)) return;
    try {
      const keys = await readKeys(req.get('X-Profile-Id') || '');
      if (!keys) return res.status(404).json({ error: 'Credential profile not found', code: 'not_found' });
      const settings = Object.fromEntries(DIALOG_KEYS.filter(key => keys[key] !== undefined).map(key => [key, String(keys[key])]));
      res.json({ settings, stored: Object.fromEntries(DIALOG_SECRETS.map(key => [key, Boolean(keys[key])])) });
    } catch (error) { fail(res, error); }
  });

  /**
   * Tests the keys typed in the dialog without saving them. With profileId, a blank password keeps
   * the stored one. Answers the version, the latency, the user's grants and whether
   * performance_schema is on; nothing is written and no key reaches the audit log.
   */
  router.post('/test', async (req, res) => {
    if (!personOnly(req, res)) return;
    const typed = Object.fromEntries(Object.entries(req.body?.keys || {}).filter(([key, value]) => /^(MYSQL|DB)_[A-Z_]+$/.test(key) && typeof value === 'string'));
    try {
      let keys = typed;
      if (req.body?.profileId) {
        const stored = await readKeys(String(req.body.profileId));
        if (!stored) return res.status(404).json({ error: 'Credential profile not found', code: 'not_found' });
        keys = { ...stored, ...Object.fromEntries(Object.entries(typed).filter(([key, value]) => !(DIALOG_SECRETS.includes(key) && value === ''))) };
      }
      const profile = profileFromKeys(keys);
      const started = now();
      const client = createClient(profile);
      const result = await client.session(async (query, server) => {
        const latencyMs = now() - started;
        if (profile.engine === 'redis') {
          // A Redis user's "grants": who it is (ACL WHOAMI), and the database it opens.
          const user = await query('ACL', 'WHOAMI').catch(() => null);
          return { version: server.version, engine: server.engine, latencyMs, grants: [...(user ? [`user ${user}`] : []), `db ${profile.db}`, ...(server.sentinel ? [`master ${server.sentinel} via Sentinel`] : []), ...(client.session.cluster ? [`cluster, ${(await client.session.cluster.topology()).length} masters`] : [])], performanceSchema: null };
        }
        if (profile.engine === 'mongo') {
          // A MongoDB user's "grants": its roles, as role@database.
          const status = await query.command('admin', { connectionStatus: 1 }).catch(() => null);
          const roles = (status?.authInfo?.authenticatedUserRoles || []).map(role => `${role.role}@${role.db}`);
          const users = (status?.authInfo?.authenticatedUsers || []).map(user => `user ${user.user}@${user.db}`);
          return { version: server.version, engine: 'mongo', flavor: server.flavor, topology: server.topology, latencyMs, grants: [...users, ...roles, server.topology === 'replicaset' ? `replica set ${server.setName}` : server.topology], performanceSchema: null };
        }
        if (server.engine === 'dynamodb') {
          // The AWS profile's "grants": where KUA reads, and that only free calls are made.
          return { version: server.version, engine: 'dynamodb', latencyMs, grants: [`region ${server.region}`, server.local ? `DynamoDB Local ${server.endpoint}` : (server.endpoint ? `endpoint ${server.endpoint}` : 'AWS'), 'ListTables, DescribeTable (no cost)', 'GetItem, Query, Scan at level 2 (billed, cost in each answer)'], performanceSchema: null };
        }
        if (server.engine === 'firestore') {
          // The GCP profile's "grants": where KUA reads, and what each call costs.
          await query('listCollectionIds');
          return { version: server.version, engine: 'firestore', latencyMs, grants: [`project ${server.project}`, `database ${server.database}`, server.emulator ? `emulator ${server.endpoint}` : 'Google Cloud', 'Database, composite indexes, TTL policies (Admin API, no cost listed)', 'listCollectionIds: 1 billed document read per page', 'Documents at level 2: 1 billed read per document returned'], performanceSchema: null };
        }
        if (server.engine === 'sqlite') {
          // A SQLite file has no user: what KUA may do with it is read it.
          return { version: server.version, engine: 'sqlite', latencyMs, grants: [`read-only ${server.file.name}`, ...(server.file.writable ? [] : ['the file is read-only on disk'])], performanceSchema: null };
        }
        if (server.engine === 'mssql') {
          // A SQL Server user's "grants": its server and database permissions that matter to KUA.
          const permissions = (await query(`SELECT permission_name AS name, 'server' AS scope FROM fn_my_permissions(NULL, 'SERVER') WHERE permission_name IN ('VIEW SERVER STATE', 'VIEW ANY DEFINITION', 'CONTROL SERVER', 'VIEW SERVER PERFORMANCE STATE')
            UNION ALL SELECT permission_name, 'database' FROM fn_my_permissions(NULL, 'DATABASE') WHERE permission_name IN ('VIEW DATABASE STATE', 'VIEW DEFINITION', 'SELECT', 'INSERT', 'UPDATE', 'DELETE', 'CONTROL', 'VIEW DATABASE PERFORMANCE STATE')`).catch(() => []))
            .map(row => `${row.name} (${row.scope})`);
          return { version: server.version, engine: 'mssql', flavor: server.flavor, edition: server.edition, latencyMs, grants: [`database ${server.database}`, ...permissions], performanceSchema: null };
        }
        if (server.engine === 'postgres') {
          // A PostgreSQL user's "grants": the roles it belongs to (pg_monitor shows others' activity).
          const roles = (await query("SELECT rolname FROM pg_roles WHERE pg_has_role(current_user, oid, 'member') ORDER BY rolname").catch(() => [])).map(row => row.rolname);
          const [{ statements = null } = {}] = await query("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS statements").catch(() => [{}]);
          return { version: server.version, engine: server.engine, latencyMs, grants: roles.map(role => `member of ${role}`), statements, performanceSchema: null };
        }
        const grants = (await query('SHOW GRANTS').catch(() => [])).map(row => String(Object.values(row)[0] || ''));
        const [{ ps = null } = {}] = await query('SELECT @@performance_schema AS ps').catch(() => [{}]);
        return { version: server.version, engine: server.engine, latencyMs, grants, performanceSchema: ps === null ? null : Number(ps) === 1 };
      });
      let writer = null;
      if (profile.writer?.user) {
        writer = await createClient(profile).writeSession(async (query, server) => ({ ok: true, version: server.version }))
          .catch(error => ({ ok: false, error: error.message, code: error.kind || 'failed' }));
      }
      res.json({ ok: true, ...result, tls: profile.tls, transport: profile.transport?.kind || 'direct', auth: profile.iam ? `${profile.iam.provider}-iam` : 'password', ...(profile.caSource ? { caSource: profile.caSource } : {}), writer });
    } catch (error) {
      // hop says which part failed (ssh, proxy or the database); an unknown SSH host key comes with
      // its fingerprint so the person can compare it and pin it.
      res.status(200).json({
        ok: false, error: error.message || 'Connection failed', code: error.kind || 'failed', hop: error.hop || 'database',
        ...(error.fingerprint ? { fingerprint: error.fingerprint } : {}),
      });
    }
  });

  router.get('/connections', async (req, res) => {
    try {
      const connections = await listConnections();
      // An agent on Free works at level 1 whatever a connection allows (lib/agentPlanGuard.js, #558).
      if (req.agentLevelLimit) {
        return res.json({ connections, agentLevelLimit: req.agentLevelLimit, note: 'The KUA plan is Free: agents work at level 1 (structure and health) on every connection. Levels 2 and 3 need the Pro or Team plan.' });
      }
      res.json({ connections });
    } catch (error) { fail(res, error); }
  });

  // Reads of rows and plans run with an sql_mode the statement checker reads the same way as the
  // server, and only after the schema qualifiers of the statement pass the connection's list.
  async function safeSession(profile, parsed, fn) {
    return createClient(profile).session(async (query, server) => {
      const [{ mode = '' } = {}] = await query('SELECT @@SESSION.sql_mode AS mode');
      await query('SET SESSION sql_mode = ?', [lexerSafeSqlMode(mode)]);
      if (profile.agentSchemas && parsed.schemas.length) {
        // No schema is selected, so every table is written with its schema: a qualifier that
        // names a visible schema outside the list means the statement reads it.
        const visible = (await query('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA')).map(row => String(row.name).toLowerCase());
        const outside = parsed.schemas.filter(name => visible.includes(name) && !profile.agentSchemas.includes(name));
        if (outside.length) {
          throw Object.assign(new Error(`The query reads schema ${outside.join(', ')}, outside the schemas this connection lets agents read (${profile.agentSchemas.join(', ')})`), { kind: 'schema_not_allowed' });
        }
      }
      return fn(query, server);
    });
  }

  /**
   * /explain and /query hold every caller to the connection's level, whatever headers it sends:
   * the UI does not use them, and an agent with a shell could call the API without the MCP server.
   */
  const readRoute = (action, read) => async (req, res) => {
    const sql = req.body?.sql;
    const statement = String(sql ?? '').slice(0, 2000);
    let profile;
    try {
      profile = await resolveProfile(req.get('X-Profile-Id') || '');
      requireSqlEngine(profile, 'Reading values');
      requireLevel(profile.policy, 2);
      const { answer, details } = await read(profile, req);
      record(req, action, { sql: statement, ...details });
      res.json({ ...answer, policy: profile.policy });
    } catch (error) {
      const safe = readError(error);
      record(req, 'MySQL query refused', { sql: statement, reason: safe.kind || 'failed', ...(safe.mysqlCode ? { mysqlCode: safe.mysqlCode } : {}), error: safe.message }, 'warning');
      fail(res, safe);
    }
  };

  router.post('/explain', readRoute('MySQL query explained', async (profile, req) => {
    // PostgreSQL (#546): its own guard, schemas and column origins (lib/postgres/agentRead.js).
    if (profile.engine === 'postgres') return runAgentRead(createClient(profile).session, profile, { sql: req.body?.sql, mode: 'explain' });
    // SQL Server (#627): its own guard, schemas and column origins (lib/mssql/agentRead.js).
    if (profile.engine === 'mssql') return runMssqlAgentRead(createClient(profile).session, profile, { sql: req.body?.sql, mode: 'explain' });
    // SQLite (#549): the read-only reader decides what runs (lib/sqlite/agentRead.js).
    if (profile.engine === 'sqlite') {
      const answer = await sqliteAgentExplain(createClient(profile).session, { sql: req.body?.sql });
      return { answer, details: { steps: answer.plan.length } };
    }
    const parsed = parseReadStatement(req.body?.sql, { mode: 'explain' });
    const answer = await safeSession(profile, parsed, async (query, server) => {
      // MariaDB has no FORMAT=TRADITIONAL.
      const prefix = server.engine === 'mariadb' ? 'EXPLAIN ' : 'EXPLAIN FORMAT=TRADITIONAL ';
      return { engine: server.engine, version: server.version, plan: await query(`${prefix}${parsed.sql}`, [], { dateStrings: true }) };
    });
    return { answer, details: { steps: answer.plan.length } };
  }));

  router.post('/query', readRoute('MySQL rows read', async (profile, req) => {
    if (profile.engine === 'postgres') return runAgentRead(createClient(profile).session, profile, { sql: req.body?.sql, limit: req.body?.limit, mode: 'read' });
    if (profile.engine === 'mssql') return runMssqlAgentRead(createClient(profile).session, profile, { sql: req.body?.sql, limit: req.body?.limit, mode: 'read' });
    if (profile.engine === 'sqlite') {
      const answer = await sqliteAgentRead(createClient(profile).session, { sql: req.body?.sql, limit: req.body?.limit }, { mask: profile.maskColumns || [] });
      return { answer, details: { statement: answer.statement, rows: answer.rowCount, truncated: answer.truncated, masked: answer.masked } };
    }
    const parsed = parseReadStatement(req.body?.sql, { mode: 'read', limit: req.body?.limit });
    const answer = await safeSession(profile, parsed, async (query, server) => {
      const result = await query(parsed.sql, [], {
        withFields: true, rowsAsArray: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
      });
      return {
        engine: server.engine,
        statement: parsed.statement,
        limit: parsed.limit,
        ...shapeResult(result, { limit: parsed.limit, extraMask: profile.maskColumns, allowedSchemas: profile.agentSchemas }),
      };
    });
    return { answer, details: { statement: answer.statement, rows: answer.rowCount, truncated: answer.truncated, masked: answer.masked } };
  }));

  if (changes) {
    // The KUA UI never proposes changes: a request without the MCP header still comes from a
    // program using the KUA API, and is shown as one (lib/agentPlanGuard.js guards it as an agent).
    const requesterOf = req => (isAgent(req) ? 'mcp' : 'api');
    // An agent reads only the plans of connections that still allow it level 3.
    // An undo (revertOf) holds the table's real values and is the person's own: agents never see it.
    const agentMayRead = async plan => {
      if (plan.revertOf || plan.requestedBy === 'ui') return false;
      try { return (await resolveProfile(plan.profileId)).policy.level >= 3; } catch { return false; }
    };
    // Its statement is shown only to the desktop app (the browser build sees that it exists).
    const shown = (req, plan) => (plan.sealed && desktopGate.allows(req) ? changes.reveal(plan) : plan);
    router.post('/changes', async (req, res) => {
      try {
        res.json(await changes.preview({ profileId: req.get('X-Profile-Id') || '', sql: req.body?.sql, reason: req.body?.reason, actor: requesterOf(req) }));
      } catch (error) {
        const safe = readError(error);
        record(req, 'MySQL change refused', { sql: String(req.body?.sql ?? '').slice(0, 4000), reason: safe.kind || 'failed', error: safe.message }, 'warning');
        fail(res, safe);
      }
    });
    router.get('/changes', async (req, res) => {
      try {
        const profileId = req.get('X-Profile-Id');
        // Plans of a connection deleted before #556 stop counting as pending.
        try { changes.cancelOrphans((await listConnections()).map(connection => connection.id)); } catch { /* the list still answers */ }
        let plans = changes.list({ status: req.query.status || undefined }).filter(plan => !profileId || plan.profileId === profileId);
        if (isAgent(req)) {
          const allowed = await Promise.all(plans.map(agentMayRead));
          plans = plans.filter((_, index) => allowed[index]);
        }
        res.json({ changes: plans.map(plan => shown(req, plan)) });
      } catch (error) { fail(res, error); }
    });
    router.get('/changes/:id', async (req, res) => {
      try {
        const plan = changes.get(req.params.id);
        if (isAgent(req) && !(await agentMayRead(plan))) {
          if (plan.revertOf || plan.requestedBy === 'ui') throw Object.assign(new Error(`No MySQL change "${req.params.id}"`), { kind: 'not_found' });
          throw Object.assign(new Error(`This connection no longer lets agents request changes. ${POLICY_HINT}`), { kind: 'policy' });
        }
        res.json(shown(req, plan));
      } catch (error) { fail(res, error); }
    });
    // Rejecting is the person's decision too: from the KUA UI.
    router.post('/changes/:id/reject', (req, res) => {
      try {
        if (isAgent(req)) throw Object.assign(new Error('Only the user rejects a change, in KUA → Databases → Requests'), { kind: 'policy' });
        res.json(changes.reject(req.params.id, { by: 'ui' }));
      } catch (error) { fail(res, error); }
    });
    // Undoing a change is the person's decision, in the desktop app: the undo carries the rows as
    // they were. It is a new plan, approved like any other.
    router.post('/changes/:id/revert', async (req, res) => {
      try {
        if (isAgent(req)) throw Object.assign(new Error('Only the user undoes a change, in KUA → Databases → Requests'), { kind: 'policy' });
        if (!desktopGate.require(req, res, 'undo a MySQL change')) return;
        res.json(changes.reveal(await changes.revert(req.params.id)));
      } catch (error) { fail(res, readError(error)); }
    });
  }

  // Each engine reads its own catalogs into the same shapes.
  const readsOf = client => ({ postgres, mssql, redis, mongo, sqlite, dynamodb, firestore }[client.engine] || { overview, schema, health });
  router.get('/overview', cached(() => 'overview', STRUCTURE_CACHE_MS, client => readsOf(client).overview(client.session)));
  router.get('/schemas/:schema', cached(req => `schema:${req.params.schema}`, STRUCTURE_CACHE_MS, (client, req) => readsOf(client).schema(client.session, req.params.schema)));
  router.get('/health', cached(() => 'health', HEALTH_CACHE_MS, client => readsOf(client).health(client.session)));

  // Import from AWS (#551): the RDS instances and Aurora/DocumentDB clusters of an AWS profile, for
  // the connect dialog to fill a connection. Free Describe calls; the person's dialog only.
  router.get('/import/aws', async (req, res) => {
    if (isAgent(req)) return res.status(403).json({ error: 'Importing databases is done by the person in KUA', code: 'forbidden' });
    try {
      // ?what=caches lists ElastiCache and MemoryDB instead of RDS (#551).
      const list = req.query.what === 'caches' ? listCaches.aws : listCloudDatabases;
      res.json(await list({ profile: String(req.query.profile || ''), region: String(req.query.region || '') || null }));
    } catch (error) { fail(res, error); }
  });

  // Import from GCP (#551): the Cloud SQL instances of a GCP profile's project, with their CA.
  router.get('/import/gcp', async (req, res) => {
    if (isAgent(req)) return res.status(403).json({ error: 'Importing databases is done by the person in KUA', code: 'forbidden' });
    try {
      // ?what=caches lists Memorystore for Redis instead of Cloud SQL (#551).
      const list = req.query.what === 'caches' ? listCaches.gcp : listGcpCloudSql;
      res.json(await list({ profile: String(req.query.profile || ''), project: String(req.query.project || '') || null }));
    } catch (error) { fail(res, error); }
  });

  // Redis key names (#547, level 1): one SCAN page with type, TTL and size, never a value.
  router.get('/keys', async (req, res) => {
    try {
      const profile = await profileFor(req, 1);
      if (profile.engine !== 'redis') throw Object.assign(new Error('Key names are read from Redis connections'), { kind: 'unsupported_engine' });
      const page = await redis.scan(createClient(profile).session, { db: req.query.db ?? profile.db ?? 0, match: req.query.match, cursor: req.query.cursor, count: req.query.count });
      if (isAgent(req)) record(req, 'Redis keys listed', { db: page.db, match: page.match, keys: page.keys.length });
      res.set('Cache-Control', 'no-store');
      res.json({ ...page, policy: profile.policy });
    } catch (error) { fail(res, readError(error)); }
  });

  // The value of one Redis key (#547, level 2), cut to a size and masked by key and field name.
  // Like /query, every caller is held to the connection's level, whatever headers it sends.
  router.post('/keys/value', async (req, res) => {
    const { db, key } = req.body || {};
    try {
      const profile = await resolveProfile(req.get('X-Profile-Id') || '');
      if (profile.engine !== 'redis') throw Object.assign(new Error('Key values are read from Redis connections'), { kind: 'unsupported_engine' });
      requireLevel(profile.policy, 2);
      const answer = await redis.value(createClient(profile).valueSession, { db: db ?? profile.db ?? 0, key }, { mode: 'agent', mask: profile.maskColumns || [] });
      record(req, 'Redis value read', { db: answer.db, key: answer.key, type: answer.type, masked: Boolean(answer.masked) });
      res.set('Cache-Control', 'no-store');
      res.json({ ...answer, policy: profile.policy });
    } catch (error) {
      record(req, 'Redis value refused', { db: db ?? null, key: typeof key === 'string' ? key.slice(0, 200) : null, reason: error.kind || 'failed' }, 'warning');
      fail(res, readError(error));
    }
  });

  // Documents of one MongoDB collection (#548, level 2): a checked find or read-only pipeline,
  // masked by field name. Like /query, every caller is held to the connection's level.
  router.post('/documents', async (req, res) => {
    const { database, collection } = req.body || {};
    try {
      const profile = await resolveProfile(req.get('X-Profile-Id') || '');
      // Firestore (#550, level 2): billed reads, each answered and audited with its cost.
      if (profile.engine === 'firestore') return await firestoreDocuments(req, res, profile);
      if (profile.engine !== 'mongo') throw Object.assign(new Error('Documents are read from MongoDB connections'), { kind: 'unsupported_engine' });
      requireLevel(profile.policy, 2);
      const answer = await readMongoDocuments(createClient(profile).session, req.body || {}, { mask: profile.maskColumns || [], allowedDatabases: profile.agentSchemas?.length ? profile.agentSchemas : null });
      record(req, 'MongoDB documents read', { database: answer.database, collection: answer.collection, documents: answer.count, pipeline: Boolean(req.body?.pipeline), masked: answer.masked });
      res.set('Cache-Control', 'no-store');
      res.json({ ...answer, policy: profile.policy });
    } catch (error) {
      record(req, 'MongoDB documents refused', { database: typeof database === 'string' ? database.slice(0, 64) : null, collection: typeof collection === 'string' ? collection.slice(0, 120) : null, reason: error.kind || 'failed' }, 'warning');
      fail(res, readError(error));
    }
  });

  async function firestoreDocuments(req, res, profile) {
    const { path, collection, operation } = req.body || {};
    try {
      requireLevel(profile.policy, 2);
      const answer = await readFirestoreDocuments(createClient(profile).documentSession, req.body || {}, { mask: profile.maskColumns || [] });
      record(req, 'Firestore documents read', { operation: answer.operation, path: answer.path || null, collection: answer.collection || null, documents: answer.documents?.length ?? null, count: answer.count ?? null, reads: answer.cost.reads, usd: answer.cost.usd, masked: Boolean(answer.masked) });
      res.set('Cache-Control', 'no-store');
      res.json({ ...answer, policy: profile.policy });
    } catch (error) {
      record(req, 'Firestore documents refused', { operation: typeof operation === 'string' ? operation.slice(0, 16) : null, path: typeof path === 'string' ? path.slice(0, 300) : null, collection: typeof collection === 'string' ? collection.slice(0, 300) : null, reason: error.kind || 'failed' }, 'warning');
      fail(res, readError(error));
    }
  }

  // DynamoDB items (#550, level 2): billed reads, each answered and audited with its cost.
  router.post('/items', async (req, res) => {
    const { table, operation } = req.body || {};
    try {
      const profile = await resolveProfile(req.get('X-Profile-Id') || '');
      if (profile.engine !== 'dynamodb') throw Object.assign(new Error('Items are read from DynamoDB connections'), { kind: 'unsupported_engine' });
      requireLevel(profile.policy, 2);
      const answer = await readDynamoItems(createClient(profile).session, req.body || {}, { mask: profile.maskColumns || [] });
      record(req, 'DynamoDB items read', { table: answer.table, operation: answer.operation, index: answer.index || null, items: answer.count, scanned: answer.scanned, readUnits: answer.cost.readUnits, usd: answer.cost.usd, masked: answer.masked });
      res.set('Cache-Control', 'no-store');
      res.json({ ...answer, policy: profile.policy });
    } catch (error) {
      record(req, 'DynamoDB items refused', { table: typeof table === 'string' ? table.slice(0, 255) : null, operation: typeof operation === 'string' ? operation.slice(0, 16) : null, reason: error.kind || 'failed' }, 'warning');
      fail(res, readError(error));
    }
  });

  // ── Data viewer (#557): rows of one table, read and edited by the person only ──
  // An agent with a shell could call the API without the MCP header, so these routes need the
  // desktop app's token; agents read rows through /query and request changes through /changes,
  // held to the connection's level.
  const viewerGate = (req, res, what) => personOnly(req, res) && desktopGate.require(req, res, what);
  // The person sees the server's own message about their rows (a duplicate key, a foreign key);
  // the audit log and agents never do. Constraint and data errors are the person's to fix: 409.
  // SQL Server (#627): foreign key or check, unique key or index, NULL, type, date and length.
  const MSSQL_CONSTRAINT_CODES = new Set([547, 2627, 2601, 515, 245, 8114, 241, 2628, 8152]);
  const CONSTRAINT_CODES = new Set(['ER_ROW_IS_REFERENCED_2', 'ER_NO_REFERENCED_ROW_2', 'ER_DUP_ENTRY', 'ER_BAD_NULL_ERROR', 'ER_DATA_TOO_LONG', 'ER_TRUNCATED_WRONG_VALUE', 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD', 'ER_WARN_DATA_OUT_OF_RANGE', 'ER_CHECK_CONSTRAINT_VIOLATED', 'ER_NO_DEFAULT_FOR_FIELD']);
  const viewerError = error => {
    const constraint = CONSTRAINT_CODES.has(error?.mysqlCode) || /^2[23]/.test(String(error?.postgresCode || '')) || MSSQL_CONSTRAINT_CODES.has(error?.mssqlCode);
    if (!error?.serverMessage && !constraint) return readError(error);
    return Object.assign(new Error(error.serverMessage || error.message), { kind: constraint ? 'constraint' : error.kind });
  };
  const engineName = client => (['postgres', 'sqlite', 'mssql'].includes(client.engine) ? client.engine : 'mysql');

  /** The connection, its client and the table as the catalog lists it (names are checked against it). */
  async function viewerTable(req) {
    const { schema: schemaName, table: tableName } = req.body || {};
    if (typeof schemaName !== 'string' || typeof tableName !== 'string' || !tableName) throw Object.assign(new Error('Choose a schema and a table'), { kind: 'invalid_request' });
    const profile = await resolveProfile(req.get('X-Profile-Id') || '');
    requireSqlEngine(profile, 'The table viewer');
    const client = createClient(profile);
    const described = await describeSchema(req, client, schemaName);
    return { profile, client, table: tableFromSchema(described, tableName) };
  }
  // The structure of a schema, from the Schemas section's cache when it is fresh.
  async function describeSchema(req, client, schemaName) {
    const hit = cache.get(`${req.get('X-Profile-Id') || ''}\u0000schema:${schemaName}`);
    return hit && now() - hit.at < STRUCTURE_CACHE_MS ? hit.body : readsOf(client).schema(client.session, schemaName);
  }

  // The read user is meant not to read rows: say which user lacks what, and how to fix it.
  const viewerForbidden = (profile, table) => Object.assign(new Error(profile.writer?.user
    ? `The write user ${profile.writer.user} cannot read ${table.schema}.${table.name}: grant it SELECT on that table`
    : `The read user of this connection cannot read the rows of ${table.schema}.${table.name}, by design. Add a write user in the connection's AI agents tab, or grant the read user SELECT on the table`), { kind: 'forbidden' });
  const viewerRead = async (profile, table, read) => {
    try { return await read(); } catch (error) {
      if (error.kind === 'forbidden') throw viewerForbidden(profile, table);
      throw error;
    }
  };

  // The value of one Redis key in the person's desktop viewer (#547): bigger pages, nothing masked,
  // read with the write user when the connection has one.
  router.post('/data/key', async (req, res) => {
    if (!viewerGate(req, res, 'read the value of a key')) return;
    try {
      const profile = await resolveProfile(req.get('X-Profile-Id') || '');
      if (profile.engine !== 'redis') throw Object.assign(new Error('Key values are read from Redis connections'), { kind: 'unsupported_engine' });
      const client = createClient(profile);
      const answer = await redis.value(client.viewerSession || client.valueSession, { db: req.body?.db ?? profile.db ?? 0, key: req.body?.key, cursor: req.body?.cursor }, { mode: 'person' });
      record(req, 'Redis value viewed', { db: answer.db, key: answer.key, type: answer.type });
      res.set('Cache-Control', 'no-store');
      res.json({ ...answer, writer: profile.writer?.user || null, readAt: new Date(now()).toISOString() });
    } catch (error) { fail(res, readError(error)); }
  });

  router.post('/data/rows', async (req, res) => {
    if (!viewerGate(req, res, 'read the rows of a table')) return;
    try {
      const { profile, client, table } = await viewerTable(req);
      const page = await viewerRead(profile, table, () => readRows(client.viewerSession || client.session, engineName(client), table, req.body));
      record(req, 'Database rows viewed', { schema: table.schema, table: table.name, rows: page.rows.length, offset: page.offset, filters: Array.isArray(req.body.filters) ? req.body.filters.length : 0 });
      res.set('Cache-Control', 'no-store');
      res.json({ ...page, engine: profile.engine, keyKind: table.keyKind, editable: Boolean(table.keyKind && profile.writer?.user), writer: profile.writer?.user || null, production: Boolean(profile.policy?.production), readAt: new Date(now()).toISOString() });
    } catch (error) { fail(res, viewerError(error)); }
  });

  // Items of a DynamoDB table and documents of a Firestore collection (entities, in Datastore mode)
  // for the person's viewer. Each page is billed: the answer and the audit log carry its cost, and
  // the log names the table and the number of filters, never a key or a value.
  router.post('/data/documents', async (req, res) => {
    if (!viewerGate(req, res, 'read documents')) return;
    try {
      const profile = await resolveProfile(req.get('X-Profile-Id') || '');
      if (!['dynamodb', 'firestore'].includes(profile.engine)) throw Object.assign(new Error('The document viewer reads DynamoDB and Firestore connections'), { kind: 'unsupported_engine' });
      const client = createClient(profile);
      const answer = profile.engine === 'dynamodb' ? await viewDynamoItems(client.session, req.body || {}) : await viewFirestoreDocuments(client.documentSession, req.body || {});
      record(req, 'Database documents viewed', {
        engine: profile.engine, collection: answer.collection || null, ...(answer.collections ? { operation: 'collections' } : { operation: answer.operation, documents: answer.documents.length, filters: Array.isArray(req.body?.filters) ? req.body.filters.length : 0 }),
        ...(answer.cost.reads !== undefined ? { reads: answer.cost.reads } : { readUnits: answer.cost.readUnits }), usd: answer.cost.usd, billing: answer.cost.billing,
      });
      res.set('Cache-Control', 'no-store');
      res.json({ ...answer, engine: profile.engine, readAt: new Date(now()).toISOString() });
    } catch (error) { fail(res, readError(error)); }
  });

  // The whole value of a cell the grid cut, to read or edit it.
  router.post('/data/cell', async (req, res) => {
    if (!viewerGate(req, res, 'read the value of a cell')) return;
    try {
      const { profile, client, table } = await viewerTable(req);
      const answer = await viewerRead(profile, table, () => readCell(client.viewerSession || client.session, engineName(client), table, req.body));
      res.set('Cache-Control', 'no-store');
      res.json(answer);
    } catch (error) { fail(res, viewerError(error)); }
  });

  // The statements the edits will run, for the person to read; nothing is sent to the server.
  router.post('/data/edits/preview', async (req, res) => {
    if (!viewerGate(req, res, 'preview changes to a table')) return;
    try {
      const { profile, client, table } = await viewerTable(req);
      requireWritableEngine(profile);
      res.set('Cache-Control', 'no-store');
      res.json(previewEdits(engineName(client), table, req.body.edits));
    } catch (error) { fail(res, viewerError(error)); }
  });

  // The person's SQL editor (#560): one read-only statement, in the viewer's read-only session.
  // The audit log records the kind of statement and the row count, never the SQL or the values.
  router.post('/data/query', async (req, res) => {
    if (!viewerGate(req, res, 'run SQL')) return;
    try {
      const profile = await resolveProfile(req.get('X-Profile-Id') || '');
      requireConsoleEngine(profile);
      const client = createClient(profile);
      // MongoDB (#623): one mongosh statement, parsed and never evaluated, read-only.
      // Redis and Valkey (#624): one read command, bounded; the audit names the command and database only.
      const answer = profile.engine === 'mongo'
        ? await runMongoConsole(client.session, req.body || {}, { now })
        : profile.engine === 'redis'
          ? await runRedisConsole(client.consoleSession, req.body || {}, { now })
          // DynamoDB (#625): one PartiQL SELECT; a scan runs only once the person confirms it.
          : profile.engine === 'dynamodb'
            ? await runDynamoConsole(client.consoleSession, req.body || {}, { now })
            // Firestore (#626): one chained read, parsed (never evaluated), with its billed reads.
            : profile.engine === 'firestore'
              ? await runFirestoreConsole(client.documentSession, req.body || {}, { now })
              : await runConsoleQuery(client.viewerSession || client.session, engineName(client), req.body || {}, { now });
      const where = profile.engine === 'mongo' ? { engine: 'mongo', database: answer.database || null, collection: answer.collection || null }
        : profile.engine === 'redis' ? { engine: 'redis', database: answer.database || null }
          : profile.engine === 'dynamodb' ? { engine: 'dynamodb', table: answer.table, index: answer.index || null, operation: answer.operation, ...(answer.confirm ? { confirm: answer.confirm } : { readUnits: answer.cost?.readUnits ?? null, usd: answer.cost?.usd ?? null, billing: answer.cost?.billing || null }) }
            : profile.engine === 'firestore' ? { engine: 'firestore', collection: answer.collection || null, path: answer.path || null, group: Boolean(answer.group), reads: answer.cost?.reads ?? null, usd: answer.cost?.usd ?? null, billing: answer.cost?.billing || null, needsIndex: Boolean(answer.needsIndex) } : {};
      record(req, 'Database query run', { statement: answer.statement, rows: answer.rowCount, truncated: answer.truncated, elapsedMs: answer.elapsedMs, ...where });
      res.set('Cache-Control', 'no-store');
      res.json({ ...answer, readAt: new Date(now()).toISOString() });
    } catch (error) {
      if (error.kind === 'invalid_query') record(req, 'Database query refused', { reason: 'invalid_query' }, 'warning');
      const shown = viewerError(error);
      // The server refused the statement itself (syntax, unknown column): the person's to fix.
      fail(res, shown.kind === 'failed' && error.serverMessage ? Object.assign(shown, { kind: 'query_failed' }) : shown);
    }
  });

  // Writes from the SQL editor (#560): one INSERT, UPDATE or DELETE on one keyed table, reviewed
  // like the viewer's edits. The preview runs the statement and rolls it back, so the person sees
  // the rows it touches; apply runs it again and commits only if it touches as many rows.
  async function sqlWriteContext(req) {
    const profile = await resolveProfile(req.get('X-Profile-Id') || '');
    requireSqlEngine(profile, 'The SQL editor');
    requireWritableEngine(profile);
    const client = createClient(profile);
    const engine = engineName(client);
    if (!profile.writer?.user) throw Object.assign(new Error('This connection has no write user: add one in its AI agents tab to change rows'), { kind: 'no_writer' });
    const parsed = parseWriteStatement(engine, req.body?.sql);
    const chosen = typeof req.body?.schema === 'string' && req.body.schema ? req.body.schema.slice(0, 128) : null;
    // Unqualified names: the editor's schema, then public on PostgreSQL (the search_path KUA sets).
    const candidates = [...new Set(parsed.schema ? [parsed.schema] : [chosen, engine === 'postgres' ? 'public' : engine === 'sqlite' ? 'main' : engine === 'mssql' ? 'dbo' : null].filter(Boolean))];
    if (!candidates.length) throw Object.assign(new Error('Choose a schema, or name the table with its schema'), { kind: 'invalid_request' });
    for (const schemaName of candidates) {
      const described = await describeSchema(req, client, schemaName);
      const names = [...new Set((described?.columns?.items || []).map(column => column.table))];
      // MySQL compares table names as the server's file system does; KUA accepts any case.
      const name = names.find(item => item === parsed.table) || (engine === 'mysql' ? names.find(item => item.toLowerCase() === parsed.table.toLowerCase()) : null);
      if (name) return { profile, client, engine, parsed, schema: chosen, table: tableFromSchema(described, name) };
    }
    throw Object.assign(new Error(`Table ${parsed.schema ? `${parsed.schema}.` : ''}${parsed.table} was not found in ${candidates.join(' or ')}`), { kind: 'not_found' });
  }
  const sqlWriteError = error => {
    const shown = viewerError(error);
    return shown.kind === 'failed' && error.serverMessage ? Object.assign(shown, { kind: 'query_failed' }) : shown;
  };

  router.post('/data/sql/preview', async (req, res) => {
    if (!viewerGate(req, res, 'preview a change from the SQL editor')) return;
    try {
      const { profile, client, engine, parsed, schema, table } = await sqlWriteContext(req);
      const answer = await runSqlWrite(client.writeSession, engine, { parsed, table, schema, mode: 'preview' });
      record(req, 'Database write previewed', { source: 'sql', schema: table.schema, table: table.name, op: answer.op, rows: answer.rows });
      res.set('Cache-Control', 'no-store');
      res.json({ ...answer, schema: table.schema, table: table.name, primaryKey: table.primaryKey, writer: profile.writer.user, production: Boolean(profile.policy?.production) });
    } catch (error) {
      if (error.kind === 'invalid_query') record(req, 'Database write refused', { source: 'sql', reason: 'invalid_query' }, 'warning');
      fail(res, sqlWriteError(error));
    }
  });

  router.post('/data/sql/apply', async (req, res) => {
    if (!viewerGate(req, res, 'apply a change from the SQL editor')) return;
    let context = null;
    try {
      context = await sqlWriteContext(req);
      const { profile, client, engine, parsed, schema, table } = context;
      const expect = Number(req.body?.expect);
      if (!Number.isInteger(expect) || expect < 0) throw Object.assign(new Error('Review the change before applying it'), { kind: 'invalid_request' });
      if (profile.policy?.production && String(req.body.confirm || '') !== table.name) {
        throw Object.assign(new Error(`This is a production connection: type the table name (${table.name}) to apply`), { kind: 'confirm_required' });
      }
      const copy = {};
      const { inverse, ...answer } = await runSqlWrite(reviewedWriter(client, copy), engine, { parsed, table, schema, mode: 'apply', expect });
      const undoId = inverse.length ? newUndoId() : null;
      if (undoId) undo.save(undoId, { kind: 'viewer-edits', profileId: req.get('X-Profile-Id') || '', schema: table.schema, table: table.name, edits: inverse, at: new Date(now()).toISOString() });
      record(req, 'Database rows edited', { source: 'sql', schema: table.schema, table: table.name, [answer.op]: answer.rows, undo: undoId });
      res.json({ op: answer.op, rows: answer.rows, schema: table.schema, table: table.name, undoId, ...(copy.backup || copy.backupSkipped ? { backup: copy.backup || null } : {}) });
    } catch (error) {
      record(req, 'Database edit refused', { source: 'sql', ...(context ? { schema: context.table.schema, table: context.table.name } : {}), reason: error.kind || 'failed' }, 'warning');
      fail(res, sqlWriteError(error));
    }
  });

  /** Applies edits as the write user, seals their undo and logs counts only. */
  async function applyViewerEdits(req, { profile, client, table }, edits, { revertOf = null } = {}) {
    requireWritableEngine(profile);
    if (!profile.writer?.user) throw Object.assign(new Error('This connection has no write user: add one in its AI agents tab to edit rows'), { kind: 'no_writer' });
    // Production: the person types the table's name to apply.
    if (profile.policy?.production && String(req.body.confirm || '') !== table.name) {
      throw Object.assign(new Error(`This is a production connection: type the table name (${table.name}) to apply`), { kind: 'confirm_required' });
    }
    try {
      const copy = {};
      const { counts, inverse } = await applyEdits(reviewedWriter(client, copy), engineName(client), table, edits);
      const undoId = newUndoId();
      if (inverse.length) undo.save(undoId, { kind: 'viewer-edits', profileId: req.get('X-Profile-Id') || '', schema: table.schema, table: table.name, edits: inverse, at: new Date(now()).toISOString() });
      record(req, revertOf ? 'Database edits undone' : 'Database rows edited', { schema: table.schema, table: table.name, ...counts, ...(revertOf ? { revertOf } : {}), undo: inverse.length ? undoId : null });
      return { counts, undoId: inverse.length ? undoId : null, ...(copy.backup || copy.backupSkipped ? { backup: copy.backup || null } : {}) };
    } catch (error) {
      record(req, 'Database edit refused', { schema: table.schema, table: table.name, reason: error.kind || 'failed', ...(error.index !== undefined ? { index: error.index } : {}) }, 'warning');
      throw error;
    }
  }

  router.post('/data/edits/apply', async (req, res) => {
    if (!viewerGate(req, res, 'change the rows of a table')) return;
    try {
      const context = await viewerTable(req);
      res.json(await applyViewerEdits(req, context, req.body.edits));
    } catch (error) { fail(res, viewerError(error)); }
  });

  // Undo: the sealed inverse edits, applied with the same checks (rows written since are not overwritten).
  router.post('/data/edits/undo', async (req, res) => {
    if (!viewerGate(req, res, 'undo changes to a table')) return;
    try {
      const kept = typeof req.body?.undoId === 'string' ? undo.load(req.body.undoId) : null;
      if (kept?.kind !== 'viewer-edits' || kept.profileId !== (req.get('X-Profile-Id') || '')) throw Object.assign(new Error('KUA no longer keeps the undo of these changes'), { kind: 'not_found' });
      req.body = { ...req.body, schema: kept.schema, table: kept.table };
      const context = await viewerTable(req);
      res.json(await applyViewerEdits(req, context, kept.edits, { revertOf: req.body.undoId }));
    } catch (error) { fail(res, viewerError(error)); }
  });

  // ── Workload and advisor (#541): level 1, never values ──────────────────────────
  const windowOf = req => {
    const hours = Math.min(MAX_WINDOW_HOURS, Math.max(1, Number.parseInt(req.query.hours, 10) || 24));
    return { hours, from: now() - hours * 3600 * 1000, to: now() };
  };
  // An agent sees only the schemas its connection lets it use.
  const scopeFor = (req, profile) => (isAgent(req) && profile.agentSchemas ? profile.agentSchemas : null);
  const summaryFor = (profileId, window, schemas, engine = 'mysql') => {
    if (!workload) return null;
    const summary = summarizeWorkload(workload.store.read(profileId, window), WORKLOAD_COUNTERS[engine] ? { counters: WORKLOAD_COUNTERS[engine] } : {});
    if (!schemas) return summary;
    return { ...summary, digests: summary.digests.filter(digest => !digest.schema || schemas.includes(String(digest.schema).toLowerCase())), tables: summary.tables.filter(table => schemas.includes(String(table.schema).toLowerCase())) };
  };
  const recordingOf = (profileId, profile) => ({
    recording: Boolean(profile.workload),
    everyMinutes: 5,
    ...(workload ? { coverage: workload.store.coverage(profileId), lastError: workload.sampler?.lastError(profileId) || null } : { available: false }),
  });

  router.get('/workload', async (req, res) => {
    try {
      const profileId = req.get('X-Profile-Id') || '';
      const profile = await profileFor(req, 1);
      const window = windowOf(req);
      const summary = summaryFor(profileId, window, scopeFor(req, profile), profile.engine);
      const { latest, ...rest } = summary || {};
      const trends = trendsFor(profileId, profile, scopeFor(req, profile));
      res.json({ ...recordingOf(profileId, profile), window: { hours: window.hours }, ...(summary ? { workload: { ...rest, latestAt: latest?.takenAt ?? null, digestsReason: latest?.digestsReason ?? null } } : {}), ...(trends ? { trends } : {}), policy: profile.policy });
    } catch (error) { fail(res, readError(error)); }
  });

  // Baselines, regressions and growth over the whole history (#541), whatever the window: MySQL and
  // MariaDB only. Computed again when there is a new sample.
  const trendsCache = new Map();
  function trendsFor(profileId, profile, schemas) {
    if (!workload?.store?.trendRows || (profile.engine || 'mysql') !== 'mysql') return null;
    const last = workload.store.lastSampleAt(profileId);
    if (last == null) return null;
    let hit = trendsCache.get(profileId);
    if (hit?.last !== last) {
      const rows = workload.store.trendRows(profileId, { from: now() - MAX_WINDOW_HOURS * 3600 * 1000, to: now() });
      hit = { last, trends: buildTrends(rows, { textOf: (schema, digest) => workload.store.digestText(profileId, schema, digest) }) };
      trendsCache.set(profileId, hit);
    }
    return scopeTrends(hit.trends, schemas);
  }

  /** The MySQL advisor's report. `hours` and `refresh` come from the request. */
  async function mysqlReport({ profileId, profile, window, schemas, refresh }) {
    const summary = summaryFor(profileId, window, schemas);
    const tables = indexTables(summary);
    const hit = factsCache.get(profileId);
    const covered = tables.every(item => hit?.tables?.some(known => known.schema === item.schema && known.table === item.table));
    let facts = hit && hit.engine === profile.engine && !refresh && covered && now() - hit.at < ADVISOR_CACHE_MS ? hit.facts : null;
    if (!facts) {
      facts = await advisorFacts(createClient(profile).session, { tables });
      factsCache.set(profileId, { at: now(), engine: profile.engine, facts, tables });
    }
    const trends = trendsFor(profileId, profile, schemas);
    const report = evaluateAdvisor({ facts, workload: summary, trends, production: profile.policy.production, schemas });
    // Which suggestions KUA can run after an approval: not SET GLOBAL, for example.
    const requestable = sql => { try { return Boolean(parseChange(sql)); } catch { return false; } };
    return { ...report, findings: report.findings.map(item => ({ ...item, requestable: item.suggestions.filter(requestable) })), ...(trends ? { trends } : {}) };
  }

  const factsCache = new Map();
  router.get('/advisor', async (req, res) => {
    try {
      const profileId = req.get('X-Profile-Id') || '';
      const profile = await profileFor(req, 1);
      if ((profile.engine || 'mysql') === 'mysql') {
        const window = windowOf(req);
        const report = await mysqlReport({ profileId, profile, window, schemas: scopeFor(req, profile), refresh: req.query.refresh === '1' });
        if (isAgent(req)) record(req, 'MySQL advisor read', { findings: report.findings.length, hours: window.hours });
        return res.json({ ...report, ...recordingOf(profileId, profile), hasWriter: Boolean(profile.writer?.user), window: { hours: window.hours }, readAt: new Date(now()).toISOString(), policy: profile.policy });
      }
      const isPostgres = profile.engine === 'postgres';
      const isRedis = profile.engine === 'redis';
      const isMongo = profile.engine === 'mongo';
      const isSqlite = profile.engine === 'sqlite';
      const isDynamo = profile.engine === 'dynamodb';
      const isFirestore = profile.engine === 'firestore';
      const hit = factsCache.get(profileId);
      let facts = hit && hit.engine === profile.engine && req.query.refresh !== '1' && now() - hit.at < ADVISOR_CACHE_MS ? hit.facts : null;
      if (!facts) {
        facts = await (isFirestore ? firestoreAdvisor.facts : isDynamo ? dynamoAdvisor.facts : isSqlite ? sqliteAdvisor.facts : isMongo ? mongoAdvisor.facts : isRedis ? redisAdvisor.facts : isPostgres ? postgresAdvisor.facts : mssqlAdvisor.facts)(createClient(profile).session);
        factsCache.set(profileId, { at: now(), engine: profile.engine, facts });
      }
      const window = windowOf(req);
      const schemas = scopeFor(req, profile);
      // PostgreSQL (#546): its own checks on its catalogs and statistics (lib/postgres/advisor.js).
      // Redis (#547): metrics and a sample of key names, and its recorded workload (#603).
      // MongoDB (#548): metrics, collections, indexes and the profiler's entries by field name, and
      // its recorded workload (#603).
      // SQLite (#549): the file's structure and pages; it keeps no statement statistics.
      // DynamoDB (#550): tables, backups and limits from free calls; no CloudWatch metrics.
      // Firestore (#550): the database's settings, composite indexes and TTL policies.
      // SQL Server (#627): its catalogs and DMVs (lib/mssql/advisor.js), and its recorded workload.
      const report = isFirestore ? firestoreAdvisor.evaluate({ facts, production: profile.policy.production }) : isDynamo ? dynamoAdvisor.evaluate({ facts, production: profile.policy.production }) : isSqlite ? sqliteAdvisor.evaluate({ facts }) : isMongo ? mongoAdvisor.evaluate({ facts, production: profile.policy.production, workload: summaryFor(profileId, window, schemas, profile.engine) }) : isRedis
        ? redisAdvisor.evaluate({ facts, production: profile.policy.production, workload: summaryFor(profileId, window, schemas, profile.engine) })
        : (isPostgres ? postgresAdvisor.evaluate : mssqlAdvisor.evaluate)({ facts, workload: summaryFor(profileId, window, schemas, profile.engine), production: profile.policy.production, schemas });
      if (isAgent(req)) record(req, 'MySQL advisor read', { findings: report.findings.length, hours: window.hours });
      res.json({ ...report, ...recordingOf(profileId, profile), window: { hours: window.hours }, readAt: new Date(now()).toISOString(), policy: profile.policy });
    } catch (error) { fail(res, readError(error)); }
  });

  // The person turns a suggestion into a request (#541, stage 3), approved like any other in the
  // native dialog. Only a statement the advisor suggests now is taken: this is not a way to run SQL.
  if (changes) {
    router.post('/advisor/requests', async (req, res) => {
      try {
        if (isAgent(req)) throw Object.assign(new Error('Agents request a change with preview_database_change'), { kind: 'policy' });
        if (!desktopGate.require(req, res, 'turn an advisor suggestion into a request')) return;
        const profileId = req.get('X-Profile-Id') || '';
        const profile = await resolveProfile(profileId);
        if ((profile.engine || 'mysql') !== 'mysql') throw Object.assign(new Error('Suggestions become requests on MySQL and MariaDB connections only'), { kind: 'unsupported_engine' });
        const report = await mysqlReport({ profileId, profile, window: windowOf({ query: { hours: req.body?.hours } }), schemas: null, refresh: false });
        const suggested = report.findings.find(item => item.id === req.body?.finding)?.requestable.includes(req.body?.sql);
        if (!suggested) throw Object.assign(new Error('The advisor no longer suggests this statement: read its findings again'), { kind: 'invalid_request' });
        const plan = await changes.requestSuggestion({ profileId, sql: req.body.sql, reason: String(req.body.reason || req.body.finding).slice(0, 200) });
        factsCache.delete(profileId);
        res.json(plan);
      } catch (error) { fail(res, readError(error)); }
    });
  }

  // The person takes a sample now or forgets the history, from the MySQL view; agents only read.
  router.post('/workload/sample', async (req, res) => {
    try {
      if (isAgent(req)) throw Object.assign(new Error('Only the user records the workload, in KUA → Databases → Advisor'), { kind: 'policy' });
      if (!workload?.sampler) throw Object.assign(new Error('Workload recording is not available'), { kind: 'not_found' });
      requireWorkloadEngine(await resolveProfile(req.get('X-Profile-Id') || ''));
      res.json(await workload.sampler.sampleNow(req.get('X-Profile-Id')));
    } catch (error) { fail(res, readError(error)); }
  });
  router.delete('/workload', async (req, res) => {
    try {
      if (isAgent(req)) throw Object.assign(new Error('Only the user forgets the workload history, in KUA → Databases → Advisor'), { kind: 'policy' });
      if (!workload) throw Object.assign(new Error('Workload recording is not available'), { kind: 'not_found' });
      await resolveProfile(req.get('X-Profile-Id') || '');
      workload.store.forget(req.get('X-Profile-Id'));
      trendsCache.delete(req.get('X-Profile-Id'));
      res.json({ forgotten: true });
    } catch (error) { fail(res, readError(error)); }
  });

  /**
   * A deleted connection (#556): its pending requests are cancelled, and its workload history, the
   * undo of its viewer edits and of its changes, and its cached structure are forgotten.
   */
  router.forgetConnection = profileId => {
    const id = String(profileId || '');
    const result = { cancelled: 0 };
    if (!id) return result;
    try { Object.assign(result, changes?.forgetConnection(id) || {}); } catch (error) { console.warn('[mysql] could not cancel the requests of a deleted connection:', error.message); }
    try { undo.removeWhere?.(record => record?.kind === 'viewer-edits' && record.profileId === id); } catch { /* best effort */ }
    try { workload?.store?.forget(id); } catch { /* best effort */ }
    for (const key of cache.keys()) if (key.startsWith(`${id}\u0000`)) cache.delete(key);
    factsCache.delete(id);
    trendsCache.delete(id);
    return result;
  };

  return router;
}

module.exports = { createDatabaseClient, createMysqlRouter, listMysqlConnections, listWorkloadTargets, profileFromKeys, resolveMysqlProfile };
