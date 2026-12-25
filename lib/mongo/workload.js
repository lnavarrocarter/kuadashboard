'use strict';
/**
 * lib/mongo/workload.js
 * One workload sample of a MongoDB server (#603), in the shape the MySQL workload store keeps
 * (lib/mysql/workload.js): cumulative counters of serverStatus (opcounters, documents examined and
 * returned, operation latencies), gauges (connections, active clients, uptime) and, as "digests",
 * the admin command top: operations and time per collection. summarizeWorkload turns them into
 * deltas over a window.
 *
 * Only numbers and database.collection names are kept: never a document, a filter or a value.
 * top needs the clusterMonitor role and is not offered by every service (mongos, some managed
 * tiers): without it the sample keeps the counters and says why the collections are missing.
 */

const MAX_NAMESPACES = 200;
const SYSTEM_DATABASES = new Set(['admin', 'config', 'local']);

// Summed between samples. "questions" counts operations, for the rate the advisor view draws.
const MONGO_COUNTERS = [
  'questions', 'op_insert', 'op_query', 'op_update', 'op_delete', 'op_getmore', 'op_command',
  'scanned_keys', 'scanned_objects', 'returned_documents', 'read_latency_us', 'read_ops', 'write_latency_us', 'write_ops',
  'collection_scans',
];

const num = value => {
  if (value == null) return null;
  const number = Number(typeof value === 'object' && typeof value.toString === 'function' ? value.toString() : value);
  return Number.isFinite(number) ? number : null;
};

/** The status numbers of serverStatus. */
function statusOf(server) {
  const op = server.opcounters || {};
  const status = {
    op_insert: num(op.insert), op_query: num(op.query), op_update: num(op.update), op_delete: num(op.delete), op_getmore: num(op.getmore), op_command: num(op.command),
    scanned_keys: num(server.metrics?.queryExecutor?.scanned),
    scanned_objects: num(server.metrics?.queryExecutor?.scannedObjects),
    returned_documents: num(server.metrics?.document?.returned),
    collection_scans: num(server.metrics?.queryExecutor?.collectionScans?.total),
    read_latency_us: num(server.opLatencies?.reads?.latency), read_ops: num(server.opLatencies?.reads?.ops),
    write_latency_us: num(server.opLatencies?.writes?.latency), write_ops: num(server.opLatencies?.writes?.ops),
    uptime: num(server.uptime),
    threads_connected: num(server.connections?.current),
    threads_running: num(server.globalLock?.activeClients?.total),
    connections_available: num(server.connections?.available),
  };
  // Every operation the server counted, commands included.
  status.questions = ['op_insert', 'op_query', 'op_update', 'op_delete', 'op_getmore', 'op_command'].reduce((sum, name) => sum + (status[name] || 0), 0);
  return status;
}

/** top's namespaces as digests: one per user collection, its operations and time. */
function digestsOfTop(totals) {
  return Object.entries(totals || {})
    .filter(([namespace, value]) => namespace.includes('.') && value && typeof value === 'object' && value.total)
    .map(([namespace, value]) => {
      const db = namespace.slice(0, namespace.indexOf('.'));
      return { namespace, db, collection: namespace.slice(db.length + 1), value };
    })
    .filter(item => !SYSTEM_DATABASES.has(item.db) && !item.collection.startsWith('system.'))
    .map(item => ({
      digest: item.namespace,
      schema: item.db,
      text: item.collection,
      calls: num(item.value.total.count) || 0,
      // top reports microseconds.
      totalPs: (num(item.value.total.time) || 0) * 1e6,
      rowsExamined: 0,
      rowsSent: 0,
      noIndex: 0,
      tmpDisk: 0,
    }))
    .filter(item => item.calls > 0)
    .sort((a, b) => b.totalPs - a.totalPs)
    .slice(0, MAX_NAMESPACES);
}

/** One sample, read with the connection's level-1 session (serverStatus and top). */
async function readMongoWorkloadSample(session) {
  return session(async (mongo, server) => {
    const status = await mongo.command('admin', { serverStatus: 1, repl: 0, locks: 0 });
    let digests = [];
    let digestsReason = null;
    try {
      digests = digestsOfTop((await mongo.command('admin', { top: 1 })).totals);
    } catch (error) {
      digestsReason = error.kind === 'forbidden' || /not authorized|Unauthorized/i.test(String(error.message)) ? 'forbidden' : 'not_supported';
    }
    return {
      server: { engine: 'mongo', version: server?.version || status.version || null },
      status: statusOf(status),
      variables: {},
      digests,
      digestsReason,
      tables: [],
    };
  });
}

module.exports = { MAX_NAMESPACES, MONGO_COUNTERS, digestsOfTop, readMongoWorkloadSample, statusOf };
