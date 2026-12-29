'use strict';
/**
 * lib/mongo/client.js
 * Short sessions against MongoDB, Atlas and AWS DocumentDB (#548, epic #552), with the contract
 * routes/mysql.js serves every engine with:
 *
 *   createMongoClient(profile, { tunnels, MongoClient }) → { engine: 'mongo', session(fn), testConnection() }
 *   session(async (mongo, server) => …)
 *     mongo.command(db, { serverStatus: 1 })               one command of READ_COMMANDS
 *     mongo.aggregate(db, collection | 1, pipeline, { limit })   a pipeline that starts with a
 *                                                          metadata stage ($collStats, $indexStats,
 *                                                          $currentOp) or $sample, never $out or $merge
 *     mongo.profile(db, { limit })                         the newest entries of system.profile
 *     mongo.readDocuments(db, collection, pipeline)        level 2: documents, through a pipeline
 *                                                          lib/mongo/documents.js checked
 *     mongo.consoleReads.aggregate / explain / …           the person's query editor (#623), through
 *                                                          what lib/mongo/console.js parsed and checked
 *   writeSession(async (write, server) => …)               level 3, with the connection's write user,
 *                                                          only for a change a person approved
 *     write.findOne / insertOne / findOneAndUpdate / findOneAndDelete / findOneAndReplace
 *                                                          one document each (lib/mongo/changes.js)
 *
 * Every session opens one client, runs the reads and closes it. Level 1 never returns a value:
 * $sample documents and profiler entries are read inside KUA and only their field names and types
 * leave lib/mongo/reads.js. Writes, $out, $merge, JavaScript ($where, $function, $accumulator) and
 * administration commands are refused at every level.
 *
 * TLS: verify checks the chain and the host name, verify-ca the chain against the profile's CA
 * only, off is plain. Through an SSH tunnel or a proxy (#545) the driver connects directly to the
 * tunnel's local port and TLS still checks the server's name. mongodb+srv and replica sets with
 * several hosts connect directly: their hosts are other addresses.
 */

const tls = require('tls');
const net = require('net');
const { defaultRegistry } = require('../databases/transport');

const DEFAULT_PORT = 27017;
const CONNECT_TIMEOUT_MS = 10 * 1000;
const SOCKET_TIMEOUT_MS = 20 * 1000;
const MAX_TIME_MS = 10 * 1000;
const MAX_DOCS = 1000;

// The commands a read may run: none changes data or settings. profile only reads its level (-1).
const READ_COMMANDS = new Set([
  'ping', 'hello', 'isMaster', 'buildInfo', 'serverStatus', 'hostInfo', 'listDatabases', 'listCollections', 'listIndexes',
  'dbStats', 'collStats', 'connectionStatus', 'replSetGetStatus', 'profile', 'getParameter',
  // Operations and time per collection, for the workload history (#603): names and numbers only.
  'top',
]);
// The first stage a level 1 pipeline may have, and the stages that may follow it.
const FIRST_STAGES = new Set(['$collStats', '$indexStats', '$currentOp', '$sample']);
const NEXT_STAGES = new Set(['$match', '$project', '$limit', '$group', '$sort', '$count']);
// Never, anywhere in a pipeline or a filter, at any level.
const NEVER_OPERATORS = new Set(['$out', '$merge', '$where', '$function', '$accumulator', '$lookup', '$graphLookup', '$unionWith']);

// What KUA keeps of a profiler entry: what ran, where, how long and how, and the filter's field names.
const filterOf = { $ifNull: ['$command.filter', { $ifNull: ['$command.q', { $ifNull: ['$command.query', {}] }] }] };
const PROFILE_PROJECTION = {
  _id: 0, op: 1, ns: 1, millis: 1, ts: 1, planSummary: 1, keysExamined: 1, docsExamined: 1, nreturned: 1, appName: 1,
  filterFields: { $cond: [{ $eq: [{ $type: filterOf }, 'object'] }, { $map: { input: { $slice: [{ $objectToArray: filterOf }, 20] }, as: 'p', in: '$$p.k' } }, []] },
  sortFields: { $cond: [{ $eq: [{ $type: '$command.sort' }, 'object'] }, { $map: { input: { $slice: [{ $objectToArray: '$command.sort' }, 10] }, as: 's', in: '$$s.k' } }, []] },
};

function readError(message) {
  return Object.assign(new Error(message), { kind: 'invalid_query', safe: true });
}

/** Throws when a document holds an operator KUA never runs, at any depth. */
function assertNoForbiddenOperators(value, depth = 0) {
  if (depth > 32) throw readError('The pipeline is nested too deeply');
  if (Array.isArray(value)) { value.forEach(item => assertNoForbiddenOperators(item, depth + 1)); return; }
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value) || value instanceof Date) return;
  for (const key of Object.keys(value)) {
    if (NEVER_OPERATORS.has(key)) throw readError(`KUA does not run ${key}`);
    assertNoForbiddenOperators(value[key], depth + 1);
  }
}

// What the person's query editor (#623) never sends: writes to a collection and JavaScript.
const CONSOLE_NEVER_OPERATORS = new Set(['$out', '$merge', '$where', '$function', '$accumulator']);
function assertConsoleSafe(value, depth = 0) {
  if (depth > 64) throw readError('The pipeline is nested too deeply');
  if (Array.isArray(value)) { value.forEach(item => assertConsoleSafe(item, depth + 1)); return; }
  if (!value || typeof value !== 'object' || Buffer.isBuffer(value) || value instanceof Date || value._bsontype) return;
  for (const key of Object.keys(value)) {
    if (CONSOLE_NEVER_OPERATORS.has(key)) throw readError(`KUA does not run ${key}`);
    assertConsoleSafe(value[key], depth + 1);
  }
}

/** The name of a command document: its first key. */
const commandName = doc => (doc && typeof doc === 'object' ? Object.keys(doc)[0] : '') || '';

function checkCommand(doc) {
  const name = commandName(doc);
  if (!READ_COMMANDS.has(name)) throw readError(`KUA does not run ${String(name).slice(0, 64)} from a read`);
  // profile: -1 reads the level; 0, 1 and 2 change it.
  if (name === 'profile' && doc.profile !== -1) throw readError('KUA reads the profiler level, it never changes it');
  assertNoForbiddenOperators(doc);
}

function checkPipeline(pipeline) {
  if (!Array.isArray(pipeline) || !pipeline.length || pipeline.length > 8) throw readError('A pipeline has between 1 and 8 stages');
  pipeline.forEach((stage, index) => {
    const keys = stage && typeof stage === 'object' ? Object.keys(stage) : [];
    if (keys.length !== 1) throw readError('Each stage of a pipeline has one operator');
    const allowed = index === 0 ? FIRST_STAGES : NEXT_STAGES;
    if (!allowed.has(keys[0])) throw readError(`KUA does not run ${String(keys[0]).slice(0, 64)} ${index === 0 ? 'as the first stage' : 'in a read'}`);
  });
  assertNoForbiddenOperators(pipeline);
}

function classifyMongoError(error) {
  const code = Number(error?.code);
  const name = String(error?.name || '');
  const message = String(error?.message || '');
  const cause = String(error?.cause?.message || error?.reason?.error?.message || '');
  const text = `${message} ${cause}`;
  if (name === 'MongoParseError' || name === 'MongoInvalidArgumentError' || name === 'MongoAPIError') return 'invalid_profile';
  if (code === 18 || /Authentication failed|auth(entication)? error|SCRAM/i.test(text)) return 'invalid_credentials';
  if (code === 13 || code === 8000 || /not authorized|Unauthorized|requires authentication/i.test(text)) return 'forbidden';
  if (code === 50 || code === 262 || /MaxTimeMSExpired|operation exceeded time limit/i.test(text)) return 'timeout';
  if (/\b(ssl|tls|certificate|self[- ]signed|unable to verify|ERR_TLS|CERT_|DEPTH_ZERO)/i.test(text)) return 'tls';
  if (name === 'MongoNetworkTimeoutError' || /timed? ?out/i.test(text)) return name === 'MongoServerSelectionError' && /ECONNREFUSED|ENOTFOUND|EAI_AGAIN/.test(text) ? 'unreachable' : 'timeout';
  if (name === 'MongoServerSelectionError' || name === 'MongoNetworkError' || name === 'MongoTopologyClosedError' || /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|ECONNRESET|EAI_AGAIN|querySrv/i.test(text)) return 'unreachable';
  if (code === 26 || /ns does not exist|NamespaceNotFound/i.test(text)) return 'not_found';
  if (code === 59 || code === 115 || /no such (command|cmd)|CommandNotFound|not supported/i.test(text)) return 'unsupported';
  return 'failed';
}

const SAFE_MESSAGE = {
  invalid_profile: 'The MongoDB connection settings are not valid',
  invalid_credentials: 'MongoDB refused the user or password',
  forbidden: 'The MongoDB user lacks a role for this: it needs clusterMonitor and read on the databases',
  timeout: 'MongoDB did not answer in time',
  tls: 'The TLS connection to MongoDB failed',
  unreachable: 'MongoDB cannot be reached',
  not_found: 'That database or collection does not exist',
  unsupported: 'This server does not support that read',
  failed: 'The MongoDB request failed',
};

/** A classified error with a message that carries no document, filter or password. */
function mongoError(error) {
  if (error?.kind && error.safe) return error;
  const kind = classifyMongoError(error);
  // A collection's validator (121) names the document's fields and values: only that it refused.
  if (Number(error?.code) === 121) return Object.assign(new Error('The collection\'s schema validation refused the document'), { kind: 'failed', safe: true, mongoCode: 121 });
  // The server's own words about a query it refused (an unknown operator, a bad stage) are the
  // person's to read in the query editor (#623); agents and the audit log never get them.
  const serverMessage = kind === 'failed' && error?.name === 'MongoServerError' && error.message ? { serverMessage: String(error.message).slice(0, 500) } : {};
  return Object.assign(new Error(SAFE_MESSAGE[kind]), { kind, safe: true, ...serverMessage, ...(Number.isFinite(Number(error?.code)) ? { mongoCode: Number(error.code) } : {}) });
}

/** The connection string of a profile and the endpoint it connects to; credentials go as options. */
function connectionOf(profile, endpoint) {
  const srv = Boolean(profile.mongo?.srv);
  const hosts = endpoint
    ? [`${net.isIPv6(endpoint.host) ? `[${endpoint.host}]` : endpoint.host}:${endpoint.port}`]
    : srv ? [profile.host] : [`${profile.host}:${profile.port || DEFAULT_PORT}`, ...(profile.mongo?.hosts || []).map(item => `${net.isIPv6(item.host) ? `[${item.host}]` : item.host}:${item.port}`)];
  return `${srv && !endpoint ? 'mongodb+srv' : 'mongodb'}://${[...new Set(hosts)].join(',')}/`;
}

function clientOptions(profile, { direct, credentials }) {
  const user = credentials ? credentials.user : profile.user;
  const password = credentials ? credentials.password : profile.password;
  const secure = profile.tls !== 'off';
  return {
    appName: 'kua',
    ...(user ? { auth: { username: user, password: password || '' }, authSource: profile.mongo?.authSource || 'admin' } : {}),
    ...(profile.mongo?.replicaSet && !direct ? { replicaSet: profile.mongo.replicaSet } : {}),
    // One host (or a tunnel's local port) is read as it is; a replica set finds its members.
    directConnection: Boolean(direct),
    readPreference: 'primaryPreferred',
    // DocumentDB refuses retryable writes; a level 3 write is one approved call, never retried.
    retryWrites: false,
    retryReads: false,
    maxPoolSize: 2,
    minPoolSize: 0,
    serverSelectionTimeoutMS: CONNECT_TIMEOUT_MS,
    connectTimeoutMS: CONNECT_TIMEOUT_MS,
    socketTimeoutMS: SOCKET_TIMEOUT_MS,
    monitorCommands: false,
    tls: secure,
    ...(secure && profile.ca ? { ca: profile.ca } : {}),
    // verify-ca: the chain against the profile's CA, without the host name (a server known by IP).
    ...(secure && profile.tls === 'verify-ca' ? { tlsAllowInvalidHostnames: true } : {}),
    // Through a tunnel the socket goes to 127.0.0.1: TLS still checks the server's own name.
    ...(secure && profile.transport && profile.tls !== 'verify-ca'
      ? { servername: net.isIP(profile.host) ? undefined : profile.host, checkServerIdentity: (_host, cert) => tls.checkServerIdentity(profile.host, cert) }
      : {}),
  };
}

/** The server's kind and version: DocumentDB and Atlas say so in their own ways. */
function serverOf(build, hello, host) {
  const documentdb = /docdb|documentdb/i.test(String(host || '')) || Boolean(hello?.msg === 'isdbgrid' && build?.documentdb) || Boolean(build?.documentdb);
  const atlas = /\.mongodb\.net$/i.test(String(host || ''));
  const topology = hello?.msg === 'isdbgrid' ? 'sharded' : hello?.setName ? 'replicaset' : 'standalone';
  return {
    engine: 'mongo',
    flavor: documentdb ? 'documentdb' : atlas ? 'atlas' : 'mongodb',
    version: build?.version || null,
    topology,
    setName: hello?.setName || null,
    role: hello?.isWritablePrimary || hello?.ismaster ? 'primary' : hello?.secondary ? 'secondary' : hello?.msg === 'isdbgrid' ? 'mongos' : null,
  };
}

function createMongoClient(profile, { tunnels = defaultRegistry, MongoClient = require('mongodb').MongoClient } = {}) {
  const port = profile.port || DEFAULT_PORT;

  async function run(endpoint, fn, { credentials = null, writes = false } = {}) {
    const single = !profile.mongo?.srv && !(profile.mongo?.hosts || []).length;
    const client = new MongoClient(connectionOf(profile, endpoint), clientOptions(profile, { direct: Boolean(endpoint) || (single && !profile.mongo?.replicaSet), credentials }));
    try {
      await client.connect();
      const admin = client.db('admin');
      const command = async (dbName, doc) => {
        checkCommand(doc);
        return client.db(String(dbName)).command(doc, { maxTimeMS: MAX_TIME_MS });
      };
      const aggregate = async (dbName, collection, pipeline, { limit = MAX_DOCS } = {}) => {
        checkPipeline(pipeline);
        const target = client.db(String(dbName));
        const cursor = collection === 1
          ? target.aggregate(pipeline, { maxTimeMS: MAX_TIME_MS, batchSize: Math.min(limit, 200) })
          : target.collection(String(collection)).aggregate(pipeline, { maxTimeMS: MAX_TIME_MS, batchSize: Math.min(limit, 200) });
        try {
          const docs = [];
          for await (const doc of cursor) { docs.push(doc); if (docs.length >= Math.min(limit, MAX_DOCS)) break; }
          return docs;
        } finally { await cursor.close().catch(() => {}); }
      };
      // The newest profiler entries, projected on the server: the filter's field names, never its values.
      const profileEntries = async (dbName, { limit = 200 } = {}) => client.db(String(dbName)).collection('system.profile').aggregate([
        // KUA's own reads are not the application's workload.
        { $match: { appName: { $ne: 'kua' } } },
        { $sort: { ts: -1 } },
        { $limit: Math.min(limit, MAX_DOCS) },
        { $project: PROFILE_PROJECTION },
      ], { maxTimeMS: MAX_TIME_MS }).toArray();
      const [build, hello] = await Promise.all([
        admin.command({ buildInfo: 1 }, { maxTimeMS: MAX_TIME_MS }),
        admin.command({ hello: 1 }, { maxTimeMS: MAX_TIME_MS }).catch(() => admin.command({ isMaster: 1 }, { maxTimeMS: MAX_TIME_MS })),
      ]);
      const server = serverOf(build, hello, profile.host);
      // Level 2 (#548): documents of one collection, through a pipeline lib/mongo/documents.js
      // checked. KUA checks the operators that never run again here.
      const readDocuments = async (dbName, collection, pipeline, { limit = 101 } = {}) => {
        assertNoForbiddenOperators(pipeline);
        const cursor = client.db(String(dbName)).collection(String(collection)).aggregate(pipeline, { maxTimeMS: MAX_TIME_MS, batchSize: Math.min(limit, 200) });
        try {
          const docs = [];
          for await (const doc of cursor) { docs.push(doc); if (docs.length >= Math.min(limit, MAX_DOCS)) break; }
          return docs;
        } finally { await cursor.close().catch(() => {}); }
      };
      if (writes) {
        // Level 3 (#548): one document per call, with the write user, acknowledged by a majority.
        const collectionOf = (dbName, collection) => client.db(String(dbName)).collection(String(collection));
        const options = { maxTimeMS: MAX_TIME_MS, writeConcern: { w: 'majority', wtimeoutMS: MAX_TIME_MS } };
        const write = {
          findOne: (dbName, collection, filter) => collectionOf(dbName, collection).findOne(filter, { maxTimeMS: MAX_TIME_MS }),
          insertOne: async (dbName, collection, doc) => { await collectionOf(dbName, collection).insertOne(doc, options); },
          findOneAndUpdate: (dbName, collection, filter, update) => collectionOf(dbName, collection).findOneAndUpdate(filter, update, { ...options, returnDocument: 'after', upsert: false, includeResultMetadata: false }),
          findOneAndDelete: (dbName, collection, filter) => collectionOf(dbName, collection).findOneAndDelete(filter, { ...options, includeResultMetadata: false }),
          findOneAndReplace: (dbName, collection, filter, doc) => collectionOf(dbName, collection).findOneAndReplace(filter, doc, { ...options, returnDocument: 'after', upsert: false, includeResultMetadata: false }),
        };
        return await fn(write, server);
      }
      // The person's query editor (#623): reads of any collection the user may read, through a
      // pipeline lib/mongo/console.js checked. Writes and JavaScript are refused again here;
      // $lookup, $graphLookup and $unionWith are allowed for a person, never for an agent.
      const consoleCollection = (dbName, collection) => client.db(String(dbName)).collection(String(collection));
      const consoleOptions = ({ hint, collation } = {}) => ({ maxTimeMS: MAX_TIME_MS, ...(hint ? { hint } : {}), ...(collation ? { collation } : {}) });
      const consoleReads = {
        aggregate: async (dbName, collection, pipeline, { limit = 101, ...options } = {}) => {
          assertConsoleSafe(pipeline);
          const cursor = consoleCollection(dbName, collection).aggregate(pipeline, { ...consoleOptions(options), batchSize: Math.min(limit, 200) });
          try {
            const docs = [];
            for await (const doc of cursor) { docs.push(doc); if (docs.length >= Math.min(limit, MAX_DOCS)) break; }
            return docs;
          } finally { await cursor.close().catch(() => {}); }
        },
        explain: async (dbName, collection, pipeline, options = {}) => {
          assertConsoleSafe(pipeline);
          return consoleCollection(dbName, collection).aggregate(pipeline, consoleOptions(options)).explain('queryPlanner');
        },
        estimatedCount: (dbName, collection) => consoleCollection(dbName, collection).estimatedDocumentCount({ maxTimeMS: MAX_TIME_MS }),
        listCollections: dbName => client.db(String(dbName)).listCollections({}, { nameOnly: true, authorizedCollections: true }).toArray(),
        listDatabases: () => admin.command({ listDatabases: 1, nameOnly: true, authorizedDatabases: true }, { maxTimeMS: MAX_TIME_MS }),
        dbStats: dbName => client.db(String(dbName)).command({ dbStats: 1 }, { maxTimeMS: MAX_TIME_MS }),
      };
      return await fn({ command, aggregate, profile: profileEntries, readDocuments, consoleReads }, server);
    } catch (error) {
      throw mongoError(error);
    } finally {
      await client.close(true).catch(() => {});
    }
  }

  function open(fn, options = {}) {
    const many = profile.mongo?.srv || (profile.mongo?.hosts || []).length;
    if (!profile.transport) return run(null, fn, options);
    if (many) return Promise.reject(Object.assign(new Error('mongodb+srv and several hosts cannot go through a tunnel or a proxy yet'), { kind: 'invalid_profile', safe: true }));
    return tunnels.through(profile.transport, { host: profile.host, port }, endpoint => run(endpoint, fn, options));
  }
  const session = fn => open(fn);
  const writeSession = fn => (profile.writer?.user
    ? open(fn, { credentials: profile.writer, writes: true })
    : Promise.reject(Object.assign(new Error('This MongoDB connection has no write user'), { kind: 'no_writer', safe: true })));

  return {
    engine: 'mongo',
    session,
    writeSession,
    testConnection: () => session(async (mongo, server) => ({ version: server.version, engine: 'mongo', flavor: server.flavor })),
  };
}

module.exports = {
  DEFAULT_PORT, FIRST_STAGES, NEVER_OPERATORS, READ_COMMANDS,
  assertConsoleSafe, assertNoForbiddenOperators, checkCommand, checkPipeline, classifyMongoError, clientOptions, connectionOf, createMongoClient, mongoError, serverOf,
};
