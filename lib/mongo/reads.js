'use strict';
/**
 * lib/mongo/reads.js
 * Level 1 reads of a MongoDB connection (#548): the shapes routes/mysql.js answers for
 * /overview, /schemas/:database and /health. Nothing here returns a value of a document:
 *
 *   readOverview(session)            server, connections, memory, cache, operations, replica set, databases
 *   readDatabase(session, name)      collections with counts, sizes, indexes and their use, and the
 *                                    structure of a few sampled documents: field paths and types only
 *   readHealth(session)              operations running now and the profiler's slow ones, without filters
 *
 * The structure is computed on the server: $sample picks a few documents and $project turns each
 * into its field names and $type, so no value crosses the network. Operations running now keep
 * their kind, namespace, duration and plan summary, never their command.
 */

const SYSTEM_DATABASES = new Set(['admin', 'config', 'local']);
const MAX_COLLECTIONS = 100;
const SAMPLED_COLLECTIONS = 30;
const SAMPLE_SIZE = 20;
const MAX_FIELDS = 300;
const FIELDS_PER_LEVEL = 100;
const NESTED_LEVELS = 3;
const PARALLEL = 4;
const MAX_PROFILED_DATABASES = 20;

const num = value => (value === undefined || value === null || Number.isNaN(Number(value)) ? null : Number(value));
const reasonOf = error => (error?.kind === 'forbidden' ? 'forbidden' : error?.kind === 'unsupported' ? 'unsupported' : 'failed');

/** A MongoDB database name as KUA accepts it in a route. */
function databaseName(name) {
  const value = String(name ?? '');
  if (!value || value.length > 64 || /[/\\. "$*<>:|?\0]/.test(value)) throw Object.assign(new Error('Not a MongoDB database name'), { kind: 'invalid_schema' });
  return value;
}

async function inParallel(items, read) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      results[index] = await read(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(PARALLEL, items.length) }, worker));
  return results;
}

async function readOverview(session) {
  return session(async (mongo, server) => {
    const status = await mongo.command('admin', { serverStatus: 1, repl: 1, metrics: 0, locks: 0 }).catch(error => ({ error }));
    let databases = [];
    let databasesReason = null;
    try {
      const listed = await mongo.command('admin', { listDatabases: 1, nameOnly: false, authorizedDatabases: true });
      databases = (listed.databases || []).map(db => ({ name: db.name, sizeOnDisk: num(db.sizeOnDisk), empty: Boolean(db.empty), system: SYSTEM_DATABASES.has(db.name) }))
        .sort((a, b) => Number(a.system) - Number(b.system) || a.name.localeCompare(b.name));
    } catch (error) { databasesReason = reasonOf(error); }
    let replication = null;
    if (server.topology === 'replicaset') {
      try {
        const repl = await mongo.command('admin', { replSetGetStatus: 1 });
        const primary = (repl.members || []).find(member => member.stateStr === 'PRIMARY');
        replication = {
          available: true, setName: repl.set || server.setName,
          members: (repl.members || []).map(member => ({
            name: String(member.name), state: member.stateStr || null, health: num(member.health), self: Boolean(member.self),
            lagSeconds: primary && member.optimeDate && primary.optimeDate && member.stateStr === 'SECONDARY' ? Math.max(0, Math.round((primary.optimeDate - member.optimeDate) / 1000)) : null,
          })),
        };
      } catch (error) { replication = { available: false, reason: reasonOf(error), setName: server.setName }; }
    }
    const s = status.error ? {} : status;
    const cache = s.wiredTiger?.cache;
    return {
      server: { ...server, uptimeSeconds: num(s.uptime), process: s.process || null },
      statusAvailable: !status.error,
      ...(status.error ? { statusReason: reasonOf(status.error) } : {}),
      connections: s.connections ? { current: num(s.connections.current), available: num(s.connections.available), totalCreated: num(s.connections.totalCreated), active: num(s.connections.active) } : null,
      memory: s.mem ? { residentBytes: num(s.mem.resident) === null ? null : num(s.mem.resident) * 1024 * 1024, virtualBytes: num(s.mem.virtual) === null ? null : num(s.mem.virtual) * 1024 * 1024 } : null,
      cache: cache ? {
        usedBytes: num(cache['bytes currently in the cache']), maxBytes: num(cache['maximum bytes configured']), dirtyBytes: num(cache['tracked dirty bytes in the cache']),
        readIntoBytes: num(cache['bytes read into cache']),
      } : null,
      opcounters: s.opcounters ? Object.fromEntries(['insert', 'query', 'update', 'delete', 'getmore', 'command'].map(key => [key, num(s.opcounters[key])])) : null,
      queue: s.globalLock?.currentQueue ? { readers: num(s.globalLock.currentQueue.readers), writers: num(s.globalLock.currentQueue.writers) } : null,
      replication,
      databases,
      ...(databasesReason ? { databasesReason } : {}),
      totalSizeBytes: databases.reduce((total, db) => total + (db.sizeOnDisk || 0), 0),
      readAt: new Date().toISOString(),
    };
  });
}

/**
 * $project that turns a document into its field names and types, NESTED_LEVELS deep, on the
 * server. Arrays keep the types of their first 20 elements.
 */
function typeTree(expression, depth) {
  const node = { t: { $type: expression } };
  if (depth <= 0) return node;
  const field = `f${depth}`;
  const element = `e${depth}`;
  node.o = { $cond: [{ $eq: [{ $type: expression }, 'object'] }, { $map: { input: { $slice: [{ $objectToArray: expression }, FIELDS_PER_LEVEL] }, as: field, in: { k: `$$${field}.k`, ...typeTree(`$$${field}.v`, depth - 1) } } }, null] };
  node.a = { $cond: [{ $isArray: expression }, { $setUnion: [{ $map: { input: { $slice: [expression, 20] }, as: element, in: { $type: `$$${element}` } } }] }, null] };
  return node;
}
const STRUCTURE_PIPELINE = size => [
  { $sample: { size } },
  { $project: { _id: 0, f: { $map: { input: { $slice: [{ $objectToArray: '$$ROOT' }, FIELDS_PER_LEVEL] }, as: 'root', in: { k: '$$root.k', ...typeTree('$$root.v', NESTED_LEVELS - 1) } } } } },
];

/** The field paths of sampled documents with their types and how many documents have them. */
function structureOf(samples) {
  const fields = new Map();
  const visit = (items, prefix) => {
    for (const item of items || []) {
      const path = prefix ? `${prefix}.${item.k}` : String(item.k);
      if (!fields.has(path)) {
        if (fields.size >= MAX_FIELDS) continue;
        fields.set(path, { path, types: {}, present: 0, arrayOf: new Set() });
      }
      const field = fields.get(path);
      field.present += 1;
      field.types[item.t] = (field.types[item.t] || 0) + 1;
      for (const type of item.a || []) field.arrayOf.add(type);
      if (Array.isArray(item.o)) visit(item.o, path);
    }
  };
  for (const sample of samples) visit(sample.f, '');
  return {
    sampled: samples.length,
    fields: [...fields.values()].map(field => ({ path: field.path, types: field.types, share: samples.length ? field.present / samples.length : 0, ...(field.arrayOf.size ? { arrayOf: [...field.arrayOf].sort() } : {}) })),
    truncated: fields.size >= MAX_FIELDS,
  };
}

/** An index without the values of its partial filter: its keys, options and use since the restart. */
function indexOf(spec, usage) {
  return {
    name: spec.name,
    keys: Object.entries(spec.key || {}).map(([field, kind]) => ({ field, kind: typeof kind === 'number' ? (kind < 0 ? -1 : 1) : String(kind) })),
    unique: Boolean(spec.unique),
    sparse: Boolean(spec.sparse),
    hidden: Boolean(spec.hidden),
    ...(spec.partialFilterExpression ? { partialFields: Object.keys(spec.partialFilterExpression).slice(0, 20) } : {}),
    ...(spec.expireAfterSeconds !== undefined ? { ttlSeconds: num(spec.expireAfterSeconds) } : {}),
    ...(usage ? { ops: num(usage.accesses?.ops), since: usage.accesses?.since ? new Date(usage.accesses.since).toISOString() : null } : {}),
  };
}

async function readDatabase(session, name, { structure = true } = {}) {
  const db = databaseName(name);
  return session(async mongo => {
    const listed = await mongo.command(db, { listCollections: 1, nameOnly: false, authorizedCollections: true });
    const all = (listed.cursor?.firstBatch || []).filter(item => !String(item.name).startsWith('system.'));
    const chosen = all.sort((a, b) => String(a.name).localeCompare(String(b.name))).slice(0, MAX_COLLECTIONS);
    const collections = await inParallel(chosen, async item => {
      const base = { name: String(item.name), type: item.type || 'collection', ...(item.options?.capped ? { capped: true } : {}), ...(item.options?.timeseries ? { timeseries: { timeField: item.options.timeseries.timeField } } : {}), ...(item.type === 'view' ? { viewOn: item.options?.viewOn || null } : {}) };
      if (item.type === 'view') return base;
      const [stats, indexes, usage] = await Promise.all([
        mongo.aggregate(db, item.name, [{ $collStats: { storageStats: {} } }], { limit: 1 })
          .then(([doc]) => doc?.storageStats || {})
          .catch(() => mongo.command(db, { collStats: item.name }).catch(error => ({ error }))),
        mongo.command(db, { listIndexes: item.name }).then(reply => reply.cursor?.firstBatch || []).catch(error => ({ error })),
        mongo.aggregate(db, item.name, [{ $indexStats: {} }], { limit: 200 }).catch(() => null),
      ]);
      const usageByName = new Map((usage || []).map(entry => [entry.name, entry]));
      return {
        ...base,
        ...(stats.error ? { statsReason: reasonOf(stats.error) } : {
          count: num(stats.count), sizeBytes: num(stats.size), storageBytes: num(stats.storageSize), indexBytes: num(stats.totalIndexSize), avgDocumentBytes: num(stats.avgObjSize),
        }),
        ...(indexes.error ? { indexesReason: reasonOf(indexes.error), indexes: [] } : { indexes: indexes.map(spec => indexOf(spec, usageByName.get(spec.name))) }),
        indexUsage: usage ? 'available' : 'unavailable',
      };
    });
    if (structure) {
      // The largest collections first: the structure of a few documents of each.
      const sampled = collections.filter(item => item.type !== 'view' && item.count).sort((a, b) => b.count - a.count).slice(0, SAMPLED_COLLECTIONS);
      await inParallel(sampled, async item => {
        try { item.structure = structureOf(await mongo.aggregate(db, item.name, STRUCTURE_PIPELINE(SAMPLE_SIZE), { limit: SAMPLE_SIZE })); } catch (error) { item.structure = { reason: reasonOf(error) }; }
      });
    }
    return { schema: db, database: db, collections, totalCollections: all.length, truncated: all.length > MAX_COLLECTIONS, readAt: new Date().toISOString() };
  });
}

/** The databases worth reading for the profiler and the advisor: the user's, not admin/config/local. */
async function userDatabases(mongo) {
  const listed = await mongo.command('admin', { listDatabases: 1, nameOnly: true, authorizedDatabases: true });
  return (listed.databases || []).map(db => db.name).filter(name => !SYSTEM_DATABASES.has(name)).sort().slice(0, MAX_PROFILED_DATABASES);
}

async function readHealth(session) {
  return session(async mongo => {
    let operations;
    try {
      const ops = await mongo.aggregate('admin', 1, [
        { $currentOp: { allUsers: true, idleConnections: false } },
        // KUA's own reads are not the application's work.
        { $match: { active: true, appName: { $ne: 'kua' } } },
        { $project: { _id: 0, op: 1, ns: 1, secs_running: 1, microsecs_running: 1, planSummary: 1, waitingForLock: 1, appName: 1, desc: 1 } },
      ], { limit: 500 });
      const user = ops.filter(op => !/^(conn|Cursor|monitoring|ReplBatcher|rsSync|WT|TTLMonitor|clientcursormon|LogicalSession|checkpointer|JournalFlusher|ftdc|waitForMajority|IndexBuildsCoordinator)/i.test(String(op.desc || '')) || op.ns);
      const byOp = {};
      for (const op of user) byOp[op.op || 'none'] = (byOp[op.op || 'none'] || 0) + 1;
      operations = {
        available: true,
        total: user.length,
        waitingForLock: user.filter(op => op.waitingForLock).length,
        collscans: user.filter(op => /COLLSCAN/.test(String(op.planSummary || ''))).length,
        byOp: Object.entries(byOp).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
        longest: user.filter(op => op.op && op.op !== 'none').sort((a, b) => (num(b.microsecs_running) || 0) - (num(a.microsecs_running) || 0)).slice(0, 10).map(op => ({
          op: op.op, ns: op.ns || null, seconds: num(op.secs_running) ?? 0, planSummary: op.planSummary ? String(op.planSummary).slice(0, 200) : null, waitingForLock: Boolean(op.waitingForLock), appName: op.appName ? String(op.appName).slice(0, 64) : null,
        })),
      };
    } catch (error) { operations = { available: false, reason: reasonOf(error) }; }

    let profiler;
    try {
      const databases = await userDatabases(mongo);
      const levels = await inParallel(databases, async db => {
        const reply = await mongo.command(db, { profile: -1 }).catch(error => ({ error }));
        return reply.error ? { name: db, level: null, reason: reasonOf(reply.error) } : { name: db, level: num(reply.was), slowMs: num(reply.slowms) };
      });
      const entries = [];
      for (const db of levels.filter(item => item.level > 0)) {
        try {
          for (const entry of await mongo.profile(db.name, { limit: 200 })) {
            entries.push({
              db: db.name, ns: entry.ns || null, op: entry.op || null, millis: num(entry.millis), at: entry.ts ? new Date(entry.ts).toISOString() : null,
              planSummary: entry.planSummary ? String(entry.planSummary).slice(0, 200) : null, keysExamined: num(entry.keysExamined), docsExamined: num(entry.docsExamined), returned: num(entry.nreturned),
              filterFields: (entry.filterFields || []).map(String).slice(0, 20), sortFields: (entry.sortFields || []).map(String).slice(0, 10),
              ...(entry.appName ? { appName: String(entry.appName).slice(0, 64) } : {}),
            });
          }
        } catch (error) { db.reason = reasonOf(error); }
      }
      profiler = { available: true, databases: levels, entries: entries.sort((a, b) => String(b.at).localeCompare(String(a.at))).slice(0, 500) };
    } catch (error) { profiler = { available: false, reason: reasonOf(error), databases: [], entries: [] }; }

    const status = await mongo.command('admin', { serverStatus: 1, repl: 0, metrics: 0, locks: 0 }).catch(() => null);
    const latency = kind => (status?.opLatencies?.[kind]?.ops ? Math.round(status.opLatencies[kind].latency / status.opLatencies[kind].ops) : null);
    return {
      status: status ? {
        connections: num(status.connections?.current), availableConnections: num(status.connections?.available),
        queue: status.globalLock?.currentQueue ? { readers: num(status.globalLock.currentQueue.readers), writers: num(status.globalLock.currentQueue.writers) } : null,
        latencyUs: { reads: latency('reads'), writes: latency('writes'), commands: latency('commands') },
        asserts: status.asserts ? { regular: num(status.asserts.regular), warning: num(status.asserts.warning), user: num(status.asserts.user) } : null,
      } : null,
      operations,
      profiler,
      readAt: new Date().toISOString(),
    };
  });
}

module.exports = { MAX_COLLECTIONS, SAMPLE_SIZE, STRUCTURE_PIPELINE, databaseName, indexOf, readDatabase, readHealth, readOverview, structureOf, userDatabases };
