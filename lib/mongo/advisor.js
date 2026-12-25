'use strict';
/**
 * lib/mongo/advisor.js
 * Deterministic findings for a MongoDB connection (#548), with the same shape as the other
 * advisors ({ findings, passed, sources }). Level 1: metrics, collections, indexes and the
 * profiler's entries, by field name only.
 *
 *   readMongoAdvisorFacts(session)   overview, health and the collections and indexes of the
 *                                    user's databases (no document sample)
 *   evaluateMongoAdvisor({ facts, production, workload })
 *
 * workload is the recorded history of the window (lib/mongo/workload.js, #603), or null: documents
 * examined per document returned and the collections that take the time, in that window.
 *
 * The COLLSCAN and filter checks need the profiler: with it off they are skipped and say so.
 * Suggestions are for the person to review; KUA does not run them.
 */

const { readDatabase, readHealth, readOverview, userDatabases } = require('./reads');

const MAX_ITEMS = 20;
const MAX_DATABASES = 10;
const UNUSED_INDEX_DAYS = 7;
const BIG_COLLECTION = 10000;
const SCAN_RATIO = 100;
const FREQUENT_FILTER = 5;
// Documents examined per document returned in the window, over enough documents returned.
const LOAD_SCAN_RATIO = 100;
const MIN_RETURNED = 1000;
// A collection that takes this share of the time, slower than this on average.
const HOT_SHARE = 0.5;
const HOT_AVERAGE_MS = 10;
const MIN_CALLS = 100;

// The reasons the advisor's sources speak in (mysql.advisor.source.* in the UI).
const reasonOf = reason => (reason === 'forbidden' ? 'forbidden' : reason === 'unsupported' ? 'not_supported' : 'failed');

function finding(id, severity, category, { params = {}, items = [], suggestions = [] } = {}) {
  return { id, severity, category, params, count: items.length, items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS, suggestions: suggestions.slice(0, MAX_ITEMS) };
}

const quote = name => JSON.stringify(String(name));
const collectionRef = (db, collection) => `db.getSiblingDB(${quote(db)}).getCollection(${quote(collection)})`;
const keysText = fields => `{ ${fields.map(field => `${quote(field)}: 1`).join(', ')} }`;

async function readMongoAdvisorFacts(session) {
  const overview = await readOverview(session);
  const health = await readHealth(session);
  let names = [];
  let databasesReason = null;
  try { names = await session(mongo => userDatabases(mongo)); } catch (error) { databasesReason = error.kind === 'forbidden' ? 'forbidden' : 'failed'; }
  const databases = [];
  for (const name of names.slice(0, MAX_DATABASES)) {
    try { databases.push(await readDatabase(session, name, { structure: false })); } catch (error) { databases.push({ database: name, collections: [], reason: error.kind === 'forbidden' ? 'forbidden' : 'failed' }); }
  }
  return { overview, health, databases, databasesReason, truncatedDatabases: names.length > MAX_DATABASES };
}

/** Whether an index serves a filter on these fields: its first key is one of them. */
const servesFilter = (indexes, fields) => indexes.some(index => index.keys.length && fields.includes(index.keys[0].field));

function evaluateMongoAdvisor({ facts, production = false, now = Date.now(), workload = null }) {
  const findings = [];
  const passed = [];
  const sources = [];
  const check = (id, result) => (result ? findings.push(result) : passed.push(id));
  const { overview, health, databases = [] } = facts;
  const collections = databases.flatMap(db => (db.collections || []).map(collection => ({ ...collection, db: db.database })));
  const byNamespace = new Map(collections.map(collection => [`${collection.db}.${collection.name}`, collection]));

  // ── Indexes ─────────────────────────────────────────────────────────────────
  // An index nobody used since it was built or the server started: it costs every write and memory.
  const unused = collections.flatMap(collection => (collection.indexes || [])
    .filter(index => index.name !== '_id_' && index.ops === 0 && !index.unique && index.ttlSeconds === undefined && index.since && now - Date.parse(index.since) >= UNUSED_INDEX_DAYS * 86400000)
    .map(index => ({ db: collection.db, collection: collection.name, index: index.name, since: index.since })));
  const usageKnown = collections.some(collection => collection.indexUsage === 'available');
  if (usageKnown) {
    check('mongo_unused_index', unused.length ? finding('mongo_unused_index', 'low', 'indexes', {
      params: { days: UNUSED_INDEX_DAYS }, items: unused,
      suggestions: unused.map(item => `${collectionRef(item.db, item.collection)}.hideIndex(${quote(item.index)})`),
    }) : null);
  } else sources.push({ id: 'index_usage', reason: 'not_supported' });

  // An index whose keys are the first keys of another one: the longer one serves the same queries.
  const redundant = [];
  for (const collection of collections) {
    const plain = (collection.indexes || []).filter(index => index.name !== '_id_' && !index.unique && !index.partialFields && index.ttlSeconds === undefined && !index.sparse);
    for (const index of plain) {
      const wider = (collection.indexes || []).find(other => other !== index && other.keys.length > index.keys.length && index.keys.every((key, i) => other.keys[i]?.field === key.field && other.keys[i]?.kind === key.kind));
      if (wider) redundant.push({ db: collection.db, collection: collection.name, index: index.name, coveredBy: wider.name });
    }
  }
  check('mongo_redundant_index', redundant.length ? finding('mongo_redundant_index', 'low', 'indexes', {
    items: redundant, suggestions: redundant.map(item => `${collectionRef(item.db, item.collection)}.dropIndex(${quote(item.index)})`),
  }) : null);

  // A big collection with the _id index only: every other filter reads the whole collection.
  const onlyId = collections.filter(collection => collection.type === 'collection' && collection.count >= BIG_COLLECTION && (collection.indexes || []).length === 1);
  check('mongo_big_collection_no_index', onlyId.length ? finding('mongo_big_collection_no_index', 'medium', 'indexes', {
    params: { documents: BIG_COLLECTION }, items: onlyId.map(collection => ({ db: collection.db, collection: collection.name, count: collection.count })),
  }) : null);

  // ── Queries (profiler) ──────────────────────────────────────────────────────
  const profiler = health.profiler || {};
  const profiled = (profiler.databases || []).filter(db => db.level > 0);
  if (!profiler.available || !profiled.length) {
    sources.push({ id: 'profiler', reason: profiler.available ? 'profiler_off' : reasonOf(profiler.reason) });
  } else {
    const entries = profiler.entries || [];
    // A query that read the whole collection: grouped by namespace and filter fields.
    const scans = new Map();
    for (const entry of entries.filter(item => /COLLSCAN/.test(String(item.planSummary || '')))) {
      const collection = byNamespace.get(entry.ns);
      if (collection && collection.count !== null && collection.count < 1000) continue;
      const key = `${entry.ns}\u0000${entry.filterFields.join(',')}`;
      const item = scans.get(key) || { ns: entry.ns, filterFields: entry.filterFields, count: 0, maxMillis: 0, docsExamined: 0 };
      item.count += 1;
      item.maxMillis = Math.max(item.maxMillis, entry.millis || 0);
      item.docsExamined = Math.max(item.docsExamined, entry.docsExamined || 0);
      scans.set(key, item);
    }
    const scanItems = [...scans.values()].sort((a, b) => b.count - a.count || b.maxMillis - a.maxMillis);
    check('mongo_collscan', scanItems.length ? finding('mongo_collscan', scanItems.some(item => item.maxMillis >= 1000) ? 'high' : 'medium', 'queries', {
      items: scanItems,
      suggestions: scanItems.filter(item => item.filterFields.length && !item.filterFields.some(field => field.startsWith('$'))).map(item => {
        const [db, ...rest] = String(item.ns).split('.');
        return `${collectionRef(db, rest.join('.'))}.createIndex(${keysText(item.filterFields.slice(0, 3))})`;
      }),
    }) : null);

    // Queries that examine far more documents than they return, even with an index.
    const wasteful = entries.filter(entry => entry.docsExamined >= 1000 && entry.docsExamined / Math.max(1, entry.returned || 0) >= SCAN_RATIO && !/COLLSCAN/.test(String(entry.planSummary || '')))
      .map(entry => ({ ns: entry.ns, filterFields: entry.filterFields, planSummary: entry.planSummary, docsExamined: entry.docsExamined, returned: entry.returned, millis: entry.millis }));
    check('mongo_low_selectivity', wasteful.length ? finding('mongo_low_selectivity', 'low', 'queries', { params: { ratio: SCAN_RATIO }, items: wasteful }) : null);

    // A filter that comes back often on a collection where no index starts with any of its fields.
    const filters = new Map();
    for (const entry of entries.filter(item => item.filterFields.length && ['query', 'update', 'remove', 'getmore', 'command'].includes(item.op))) {
      const collection = byNamespace.get(entry.ns);
      if (!collection || !collection.indexes || collection.count < 1000) continue;
      const fields = entry.filterFields.filter(field => !field.startsWith('$'));
      if (!fields.length || servesFilter(collection.indexes, fields)) continue;
      const key = `${entry.ns}\u0000${fields.join(',')}`;
      const item = filters.get(key) || { ns: entry.ns, db: collection.db, collection: collection.name, filterFields: fields, count: 0 };
      item.count += 1;
      filters.set(key, item);
    }
    const frequent = [...filters.values()].filter(item => item.count >= FREQUENT_FILTER).sort((a, b) => b.count - a.count);
    check('mongo_filter_without_index', frequent.length ? finding('mongo_filter_without_index', 'medium', 'indexes', {
      params: { times: FREQUENT_FILTER }, items: frequent,
      suggestions: frequent.map(item => `${collectionRef(item.db, item.collection)}.createIndex(${keysText(item.filterFields.slice(0, 3))})`),
    }) : null);
    sources.push({ id: 'profiler', reason: 'profiled', sampled: entries.length, databases: profiled.map(db => db.name) });
  }

  // ── Server ──────────────────────────────────────────────────────────────────
  const connections = overview.connections;
  if (connections && connections.current !== null && connections.available !== null) {
    const share = connections.current / Math.max(1, connections.current + connections.available);
    check('mongo_connections_near_limit', share >= 0.8 ? finding('mongo_connections_near_limit', share >= 0.95 ? 'high' : 'medium', 'configuration', {
      params: { current: connections.current, available: connections.available, share: Math.round(share * 1000) / 10 },
    }) : null);
  }
  const cache = overview.cache;
  if (cache?.maxBytes) {
    const dirty = (cache.dirtyBytes || 0) / cache.maxBytes;
    check('mongo_cache_dirty', dirty >= 0.2 ? finding('mongo_cache_dirty', 'medium', 'configuration', {
      params: { dirtyBytes: cache.dirtyBytes, maxBytes: cache.maxBytes, share: Math.round(dirty * 1000) / 10 },
    }) : null);
  }
  const queue = overview.queue;
  check('mongo_queued_operations', queue && (queue.readers || 0) + (queue.writers || 0) >= 10 ? finding('mongo_queued_operations', 'medium', 'availability', { params: queue }) : null);

  const operations = health.operations || {};
  const longRunning = (operations.longest || []).filter(op => op.seconds >= 60);
  check('mongo_long_operations', longRunning.length ? finding('mongo_long_operations', longRunning.some(op => op.seconds >= 600) ? 'high' : 'medium', 'queries', { items: longRunning }) : null);

  // ── Replica set ─────────────────────────────────────────────────────────────
  const replication = overview.replication;
  if (replication?.available) {
    const unhealthy = replication.members.filter(member => member.health === 0 || !['PRIMARY', 'SECONDARY', 'ARBITER'].includes(member.state));
    check('mongo_member_unhealthy', unhealthy.length ? finding('mongo_member_unhealthy', 'high', 'availability', { items: unhealthy.map(member => ({ name: member.name, state: member.state })) }) : null);
    const lagging = replication.members.filter(member => member.lagSeconds >= 60);
    check('mongo_replication_lag', lagging.length ? finding('mongo_replication_lag', lagging.some(member => member.lagSeconds >= 600) ? 'high' : 'medium', 'availability', { items: lagging.map(member => ({ name: member.name, lagSeconds: member.lagSeconds })) }) : null);
  } else if (replication && !replication.available) sources.push({ id: 'replication', reason: reasonOf(replication.reason) });
  // A production database on one server has no copy to fail over to.
  if (production) check('mongo_standalone_production', overview.server.topology === 'standalone' ? finding('mongo_standalone_production', 'medium', 'availability') : null);

  if (facts.databasesReason) sources.push({ id: 'databases', reason: reasonOf(facts.databasesReason) });
  // ── The recorded workload of the window (#603) ─────────────────────────────────
  if (!workload?.enough) sources.push({ id: 'workload', reason: workload ? 'not_enough_samples' : 'not_recorded' });
  else {
    const counters = workload.counters || {};
    const hours = Math.round((workload.seconds / 3600) * 10) / 10;
    const returned = counters.returned_documents || 0;
    const examined = counters.scanned_objects || 0;
    // Without the profiler: the server examined many documents for each one it returned.
    check('mongo_load_scans', returned >= MIN_RETURNED && examined / returned >= LOAD_SCAN_RATIO ? finding('mongo_load_scans', examined / returned >= 1000 ? 'high' : 'medium', 'queries', {
      params: { examined, returned, ratio: Math.round(examined / returned), collectionScans: counters.collection_scans || 0, hours },
    }) : null);
    const hot = (workload.digests || []).filter(item => item.calls >= MIN_CALLS && item.share >= HOT_SHARE && item.avgMs >= HOT_AVERAGE_MS)
      .map(item => ({ db: item.schema, collection: item.text, calls: item.calls, avgMs: item.avgMs, share: item.share }));
    check('mongo_load_hot_collection', hot.length ? finding('mongo_load_hot_collection', 'low', 'queries', { params: { hours }, items: hot }) : null);
    check('mongo_restarted', workload.restarts ? finding('mongo_restarted', 'low', 'availability', { params: { restarts: workload.restarts, hours } }) : null);
    if (workload.latest?.digestsReason) sources.push({ id: 'collections_load', reason: workload.latest.digestsReason === 'forbidden' ? 'forbidden_top' : 'not_supported' });
  }

  const rank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
  return { findings, passed, sources, server: overview.server, uptimeSeconds: overview.server.uptimeSeconds || 0 };
}

module.exports = { evaluateMongoAdvisor, readMongoAdvisorFacts };
