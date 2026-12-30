'use strict';
/**
 * lib/firestore/reads.js
 * Level 1 reads of a Firestore connection (#550): the database's settings (type, location, edition,
 * point-in-time recovery, delete protection), its root collections, composite indexes and TTL
 * policies (lib/firestore/client.js). Never a document.
 *
 * The Admin API reads are free; listCollectionIds is billed as one document read per page of up
 * to 300 ids, and each answer says what it cost. A read the profile may not make, or that the
 * emulator does not offer, shows why without hiding the others.
 *
 * In Datastore mode the kinds of each namespace take the place of the root collections.
 */

const MAX_COLLECTION_PAGES = 4;
const MAX_INDEX_PAGES = 10;
const MAX_NAMESPACES = 50;
// A collection id: no slash, not reserved (__name__), at most 1,500 bytes.
const COLLECTION = /^(?!__.*__$)[^/]{1,1500}$/;

const reasonOf = error => (error?.kind === 'forbidden' ? 'forbidden' : error?.kind === 'unsupported' ? 'not_supported' : error?.kind === 'not_found' ? 'not_found' : 'failed');
const lastPart = name => String(name || '').split('/').pop();
const groupOf = name => {
  const parts = String(name || '').split('/');
  const at = parts.indexOf('collectionGroups');
  return at >= 0 ? decodeURIComponent(parts[at + 1] || '') : null;
};

/**
 * The kinds of a database in Datastore mode, by namespace: { name, kind, namespace }, where name is
 * what the tree shows ("Order", or "Order (eu)" in the namespace eu). Datastore's own kinds
 * (__Stat_Total__ and the like) are left out.
 */
async function listKinds(call) {
  const names = async (of, namespace) => {
    const items = [];
    let cursor;
    for (let page = 0; page < MAX_COLLECTION_PAGES; page++) {
      const batch = (await call('listDatastoreNames', { of, namespace, cursor })).batch || {};
      items.push(...(batch.entityResults || []).map(result => result.entity?.key?.path?.at(-1)?.name || ''));
      const more = ['NOT_FINISHED', 'MORE_RESULTS_AFTER_LIMIT'].includes(batch.moreResults);
      if (!more || !batch.endCursor || batch.endCursor === cursor) return { items, truncated: false };
      cursor = batch.endCursor;
    }
    return { items, truncated: true };
  };
  const namespaces = await names('namespace');
  // The default namespace is the empty name; it is always read, listed or not.
  const all = ['', ...namespaces.items.filter(Boolean)];
  const read = all.slice(0, MAX_NAMESPACES);
  let truncated = namespaces.truncated || all.length > read.length;
  const items = [];
  for (let at = 0; at < read.length; at += 8) {
    const batch = read.slice(at, at + 8);
    const kinds = await Promise.all(batch.map(namespace => names('kind', namespace)));
    kinds.forEach((page, position) => {
      truncated ||= page.truncated;
      const namespace = batch[position];
      for (const kind of page.items) if (kind && !/^__.*__$/.test(kind)) items.push({ name: namespace ? `${kind} (${namespace})` : kind, kind, namespace });
    });
  }
  return { items, truncated };
}

/** The settings of the database, from the Admin API's database resource. */
function databaseOf(db) {
  return {
    available: true,
    id: lastPart(db.name),
    type: db.type === 'DATASTORE_MODE' ? 'datastore' : 'native',
    location: db.locationId || null,
    edition: db.databaseEdition ? String(db.databaseEdition).toLowerCase() : 'standard',
    concurrency: db.concurrencyMode || null,
    pitr: db.pointInTimeRecoveryEnablement === 'POINT_IN_TIME_RECOVERY_ENABLED',
    versionRetention: db.versionRetentionPeriod || null,
    deleteProtection: db.deleteProtectionState === 'DELETE_PROTECTION_ENABLED',
    createdAt: db.createTime || null,
  };
}

/** A composite index: its collection group, scope, fields (names and order) and state. */
function indexOf(index) {
  return {
    id: lastPart(index.name),
    group: groupOf(index.name),
    scope: index.queryScope === 'COLLECTION_GROUP' ? 'collection-group' : index.queryScope === 'COLLECTION_RECURSIVE' ? 'recursive' : 'collection',
    fields: (index.fields || []).map(field => ({
      field: field.fieldPath,
      kind: field.order ? String(field.order).toLowerCase() : field.arrayConfig ? 'array-contains' : field.vectorConfig ? 'vector' : 'unknown',
    })),
    state: index.state ? String(index.state).toLowerCase() : null,
    density: index.density ? String(index.density).toLowerCase() : null,
  };
}

async function pages(call, name, input, maxPages, pick) {
  const items = [];
  let pageToken;
  let count = 0;
  do {
    const page = await call(name, { ...input, ...(pageToken ? { pageToken } : {}) });
    items.push(...pick(page));
    pageToken = page.nextPageToken;
    count++;
  } while (pageToken && count < maxPages);
  return { items, truncated: Boolean(pageToken) };
}

const guarded = promise => promise.then(value => ({ available: true, ...value })).catch(error => ({ available: false, reason: reasonOf(error), error: error.message, items: [] }));

async function readParts(call, { group = '-' } = {}) {
  const indexes = await guarded(pages(call, 'listIndexes', { group }, MAX_INDEX_PAGES, page => (page.indexes || []).map(indexOf)));
  const ttl = await guarded(pages(call, 'listTtlFields', { group }, MAX_INDEX_PAGES, page => (page.fields || []).filter(field => field.ttlConfig).map(field => ({
    group: groupOf(field.name), field: decodeURIComponent(lastPart(field.name)), state: String(field.ttlConfig.state || '').toLowerCase() || null,
  }))));
  return { indexes, ttl };
}

async function readOverview(session) {
  return session(async (call, server) => {
    const database = await call('getDatabase').then(databaseOf).catch(error => ({ available: false, reason: reasonOf(error), error: error.message }));
    let datastore = database.type === 'datastore';
    const collections = await guarded((async () => {
      if (datastore) return listKinds(call);
      try {
        return await pages(call, 'listCollectionIds', {}, MAX_COLLECTION_PAGES, page => (page.collectionIds || []).map(name => ({ name })));
      } catch (error) {
        // The profile may not read the settings, or the emulator has none: the refusal says the mode.
        if (!error.datastoreMode) throw error;
        datastore = true;
        return listKinds(call);
      }
    })());
    const { indexes, ttl } = await readParts(call);
    // The indexes and TTL policies of each root collection, for its row.
    for (const collection of collections.items) {
      collection.indexes = indexes.items.filter(index => index.group === (collection.kind || collection.name)).length;
      collection.ttl = ttl.items.filter(item => item.group === (collection.kind || collection.name)).map(item => item.field);
    }
    return {
      server,
      mode: datastore ? 'datastore' : 'native',
      database,
      collections,
      indexes,
      ttl,
      totals: { collections: collections.items.length, indexes: indexes.items.length, ttl: ttl.items.length },
    };
  });
}

/** One collection group: its composite indexes and TTL policies (no document is read). */
async function readCollection(session, name) {
  if (typeof name !== 'string' || !COLLECTION.test(name)) throw Object.assign(new Error('That is not a Firestore collection id'), { kind: 'invalid_schema' });
  return session(async (call, server) => {
    const { indexes, ttl } = await readParts(call, { group: name });
    return { server, schema: name, collection: { name, indexes, ttl } };
  });
}

/** The database's settings and the indexes that are not ready. */
async function readHealth(session) {
  return session(async (call, server) => {
    const database = await call('getDatabase').then(databaseOf).catch(error => ({ available: false, reason: reasonOf(error), error: error.message }));
    const { indexes } = await readParts(call);
    return { server, database, indexes: { ...indexes, items: indexes.items.filter(index => index.state && index.state !== 'ready') } };
  });
}

module.exports = { COLLECTION, MAX_COLLECTION_PAGES, databaseOf, indexOf, readCollection, readHealth, readOverview };
