'use strict';
/**
 * lib/firestore/documents.js
 * Level 2 of a Firestore connection (#550): an agent reads documents, built by KUA from a few
 * checked fields; the agent never sends a request of its own.
 *
 *   get        one document by its path ("orders/o1", "users/u1/notes/n1")
 *   query      documents of one collection (or every collection with that id, group: true):
 *              where filters, orderBy, select, limit (default 20, at most 100) and a cursor
 *   count      how many documents a query matches (an aggregation, no document returned)
 *   collections the subcollections of one document
 *
 * Firestore bills every document read: a get or a query is one read per document returned, and at
 * least one read when nothing comes back; count is one read per 1,000 index entries it reads, at
 * least one; listing subcollections is one read per page. Each answer says what it cost.
 *
 * Fields whose names look sensitive (lib/mysql/readQuery.js plus the connection's
 * MYSQL_MASK_COLUMNS) come back "[masked]", nested maps included. As with MySQL an agent may
 * filter by them; Firestore has no query that copies a field under another name. The cursor of the
 * next page is sealed (AES-GCM, a key of this process) to the query it came from, so a value that
 * is masked in the answer does not come back readable in the cursor.
 */

const crypto = require('node:crypto');
const { isSensitiveColumn } = require('../mysql/readQuery');
const { costOf } = require('./client');

const DEFAULT_DOCUMENTS = 20;
const MAX_DOCUMENTS = 100;
const MAX_FILTERS = 10;
const MAX_ORDER = 4;
const MAX_SELECT = 50;
const MAX_BYTES = 256 * 1024;
const MAX_STRING = 2000;
const MAX_DEPTH = 20;
const MASKED = '[masked]';
const OPERATIONS = new Set(['get', 'query', 'count', 'collections']);
const OPS = {
  '==': 'EQUAL', '!=': 'NOT_EQUAL', '<': 'LESS_THAN', '<=': 'LESS_THAN_OR_EQUAL', '>': 'GREATER_THAN', '>=': 'GREATER_THAN_OR_EQUAL',
  'array-contains': 'ARRAY_CONTAINS', in: 'IN', 'not-in': 'NOT_IN', 'array-contains-any': 'ARRAY_CONTAINS_ANY',
};
const LIST_OPS = new Set(['in', 'not-in', 'array-contains-any']);
// A path segment: no slash, not "." or "..", not reserved (__name__), at most 1,500 bytes.
const SEGMENT = /^(?!\.\.?$)(?!__.*__$)[^/]{1,1500}$/;
// A field path: dotted names, each a plain name or a `quoted` one.
const FIELD = /^(?:[A-Za-z_][A-Za-z_0-9]*|`(?:[^`\\]|\\.)+`)(?:\.(?:[A-Za-z_][A-Za-z_0-9]*|`(?:[^`\\]|\\.)+`))*$/;
const CURSOR_KEY = crypto.randomBytes(32);

const refuse = (message, kind = 'invalid_query') => Object.assign(new Error(message), { kind, safe: true });

/** A path of segments; documents have an even number of them, collections an odd one. */
function pathOf(value, kind) {
  if (typeof value !== 'string' || !value.trim()) throw refuse(`${kind === 'document' ? 'path' : 'collection'} is a Firestore ${kind} path`, 'invalid_schema');
  // Firestore takes document names of at most 6 KiB.
  if (Buffer.byteLength(value) > 6144) throw refuse(`A Firestore ${kind} path is at most 6 KiB`, 'invalid_schema');
  // Leading and trailing slashes trimmed without a regular expression (no backtracking on "////…").
  let start = 0;
  let end = value.length;
  while (start < end && value[start] === '/') start++;
  while (end > start && value[end - 1] === '/') end--;
  const segments = value.slice(start, end).split('/');
  if (segments.length > 100 || !segments.every(segment => SEGMENT.test(segment))) throw refuse(`Not a Firestore ${kind} path`, 'invalid_schema');
  if ((kind === 'document') !== (segments.length % 2 === 0)) throw refuse(kind === 'document' ? 'A document path has an even number of segments: collection/document' : 'A collection path has an odd number of segments: collection or collection/document/subcollection', 'invalid_schema');
  return segments;
}

function fieldOf(value, what = 'field') {
  if (typeof value !== 'string' || value.length > 1500 || (value !== '__name__' && !FIELD.test(value))) throw refuse(`${what} is a Firestore field path, such as "status" or "address.city"`);
  return value;
}

function limitOf(value, max = MAX_DOCUMENTS) {
  if (value === undefined || value === null || value === '') return DEFAULT_DOCUMENTS;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw refuse('limit is a whole number from 1');
  return Math.min(limit, max);
}

// ── Values: plain JSON in, plain JSON out ───────────────────────────────────────

/** A plain JSON value as Firestore's typed value. */
function toValue(value, depth = 0) {
  if (depth > MAX_DEPTH) throw refuse('A value nests too deep');
  if (value === null) return { nullValue: null };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw refuse('Numbers must be finite');
    return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  }
  if (typeof value === 'string') return { stringValue: value };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(item => toValue(item, depth + 1)) } };
  if (typeof value === 'object') {
    // {"$timestamp": "2026-12-25T00:00:00Z"} and {"$ref": "users/u1"} for the two types JSON lacks.
    if (Object.keys(value).length === 1 && typeof value.$timestamp === 'string') {
      if (Number.isNaN(Date.parse(value.$timestamp))) throw refuse('$timestamp is an ISO date');
      return { timestampValue: new Date(value.$timestamp).toISOString() };
    }
    return { mapValue: { fields: Object.fromEntries(Object.entries(value).map(([key, item]) => [key, toValue(item, depth + 1)])) } };
  }
  throw refuse('Values are plain JSON');
}

/** Firestore's typed value as plain JSON, masking fields whose names look sensitive. */
function fromValue(value, mask, state, name = '') {
  if (name && mask && isSensitiveColumn(name, mask)) { state.masked = true; return MASKED; }
  if (!value || typeof value !== 'object') return null;
  if ('nullValue' in value) return null;
  if ('booleanValue' in value) return value.booleanValue;
  if ('integerValue' in value) {
    const number = Number(value.integerValue);
    return Number.isSafeInteger(number) ? number : String(value.integerValue);
  }
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('stringValue' in value) {
    const text = String(value.stringValue);
    if (text.length > (state.maxString ?? MAX_STRING)) { state.cut = true; return `${text.slice(0, state.maxString ?? MAX_STRING)}…`; }
    return text;
  }
  if ('timestampValue' in value) return { $timestamp: value.timestampValue };
  if ('referenceValue' in value) return { $ref: String(value.referenceValue).replace(/^projects\/[^/]+\/databases\/[^/]+\/documents\//, '') };
  if ('geoPointValue' in value) return { $geo: { lat: value.geoPointValue.latitude ?? 0, lng: value.geoPointValue.longitude ?? 0 } };
  if ('bytesValue' in value) return { $bytes: `${String(value.bytesValue).length} base64 chars` };
  if (value.mapValue?.fields?.__type__?.stringValue === '__vector__') return { $vector: true };
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(item => fromValue(item, mask, state));
  if ('mapValue' in value) return fieldsOf(value.mapValue.fields || {}, mask, state);
  return null;
}

function fieldsOf(fields, mask, state) {
  return Object.fromEntries(Object.entries(fields).map(([key, item]) => [key, fromValue(item, mask, state, key)]));
}

/** A document as the answer shows it: its path under the database, id, times and fields. */
function documentOf(doc, mask, state) {
  const path = String(doc.name || '').replace(/^projects\/[^/]+\/databases\/[^/]+\/documents\//, '');
  return { path, id: path.split('/').pop(), updateTime: doc.updateTime || null, fields: fieldsOf(doc.fields || {}, mask, state) };
}

// ── The structured query ────────────────────────────────────────────────────────

function filterOf(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) throw refuse('Each where is {"field": "status", "op": "==", "value": "open"}');
  const op = OPS[item.op];
  if (!op) throw refuse(`op is one of ${Object.keys(OPS).join(', ')}`);
  const field = fieldOf(item.field, 'where.field');
  if (LIST_OPS.has(item.op) && (!Array.isArray(item.value) || !item.value.length || item.value.length > 30)) throw refuse(`${item.op} takes a list of 1 to 30 values`);
  // == null and != null are unary filters in Firestore.
  if (item.value === null && (op === 'EQUAL' || op === 'NOT_EQUAL')) return { unaryFilter: { op: op === 'EQUAL' ? 'IS_NULL' : 'IS_NOT_NULL', field: { fieldPath: field } } };
  return { fieldFilter: { field: { fieldPath: field }, op, value: toValue(item.value) } };
}

function whereOf(where) {
  if (where === undefined || where === null) return undefined;
  const list = Array.isArray(where) ? where : [where];
  if (list.length > MAX_FILTERS) throw refuse(`At most ${MAX_FILTERS} where filters`);
  const filters = list.map(filterOf);
  if (!filters.length) return undefined;
  return filters.length === 1 ? filters[0] : { compositeFilter: { op: 'AND', filters } };
}

function orderOf(orderBy) {
  if (orderBy === undefined || orderBy === null) return undefined;
  const list = Array.isArray(orderBy) ? orderBy : [orderBy];
  if (list.length > MAX_ORDER) throw refuse(`At most ${MAX_ORDER} orderBy fields`);
  return list.map(item => {
    const spec = typeof item === 'string' ? { field: item } : item;
    if (!spec || typeof spec !== 'object') throw refuse('Each orderBy is "field" or {"field": "created", "direction": "desc"}');
    if (spec.direction !== undefined && !['asc', 'desc'].includes(spec.direction)) throw refuse('direction is asc or desc');
    if (spec.field === '__name__') throw refuse('Documents come in name order already; orderBy takes fields');
    return { field: { fieldPath: fieldOf(spec.field, 'orderBy.field') }, direction: spec.direction === 'desc' ? 'DESCENDING' : 'ASCENDING' };
  });
}

function selectOf(select) {
  if (select === undefined || select === null) return undefined;
  if (!Array.isArray(select) || !select.length || select.length > MAX_SELECT) throw refuse(`select is a list of 1 to ${MAX_SELECT} field paths`);
  return { fields: select.map(field => ({ fieldPath: fieldOf(field, 'select') })) };
}

/** The parent path and collection id of a collection path. */
function parentOf(segments) {
  return { parent: segments.slice(0, -1).join('/'), collectionId: segments.at(-1) };
}

function seal(payload) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', CURSOR_KEY, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(payload)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), data]).toString('base64url');
}

function unseal(cursor, scope) {
  try {
    const raw = Buffer.from(String(cursor), 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', CURSOR_KEY, raw.subarray(0, 12));
    decipher.setAuthTag(raw.subarray(12, 28));
    const payload = JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString());
    if (payload.scope !== scope) throw new Error('scope');
    return payload;
  } catch { throw refuse('That cursor is not one KUA gave for this query, or KUA restarted since'); }
}

/** What an input asks for: a checked description that the cursor is sealed to. */
function querySpec(input) {
  const segments = pathOf(input.collection, 'collection');
  const group = input.group === true;
  if (group && segments.length !== 1) throw refuse('A collection group query takes a collection id, not a path');
  const where = whereOf(input.where);
  let orderBy = orderOf(input.orderBy);
  // With a range or != filter Firestore orders by that field first; KUA says it, so a cursor
  // carries the value it continues from.
  const ranged = (where?.compositeFilter?.filters || (where ? [where] : [])).map(item => item.fieldFilter).filter(item => item && ['LESS_THAN', 'LESS_THAN_OR_EQUAL', 'GREATER_THAN', 'GREATER_THAN_OR_EQUAL', 'NOT_EQUAL', 'NOT_IN'].includes(item.op)).map(item => item.field.fieldPath);
  if (ranged.length && !orderBy?.some(item => item.field.fieldPath === ranged[0])) orderBy = [{ field: { fieldPath: ranged[0] }, direction: 'ASCENDING' }, ...(orderBy || [])];
  const select = selectOf(input.select);
  const { parent, collectionId } = parentOf(segments);
  const structuredQuery = {
    from: [{ collectionId, ...(group ? { allDescendants: true } : {}) }],
    ...(where ? { where } : {}),
    ...(orderBy ? { orderBy } : {}),
    ...(select ? { select } : {}),
  };
  return { parent, structuredQuery, scope: crypto.createHash('sha256').update(JSON.stringify({ parent, structuredQuery })).digest('hex') };
}

/**
 * Reads documents for one request. The session's call takes the level-2 calls (lib/firestore/client.js
 * documentSession): getDocument, runQuery, runAggregationQuery and listCollectionIds of a document.
 */
// mask false: the person's editor (lib/firestore/console.js), which shows values as they are; it may
// also read up to maxDocuments a page, and count no further than countLimit (limit(n).count()).
// The person's viewer (lib/firestore/viewer.js) also raises maxBytes and maxString, and a page cut by
// its size answers a cursor to go on from (resume).
async function readDocuments(session, input = {}, { mask = [], maxDocuments = MAX_DOCUMENTS, countLimit = null, maxBytes = MAX_BYTES, maxString = MAX_STRING, resume = false } = {}) {
  const operation = input.operation === undefined ? (input.path ? 'get' : 'query') : input.operation;
  if (!OPERATIONS.has(operation)) throw refuse('operation is get, query, count or collections');
  const masks = mask === false ? null : Array.isArray(mask) ? mask : [];
  const state = { masked: false, cut: false, maxString };

  if (operation === 'get' || operation === 'collections') {
    const segments = pathOf(input.path, 'document');
    const path = segments.join('/');
    return session(async call => {
      if (operation === 'collections') {
        const page = await call('listDocumentCollections', { path });
        return { operation, path, collections: (page.collectionIds || []).sort(), truncated: Boolean(page.nextPageToken) };
      }
      const select = selectOf(input.select);
      let doc = null;
      try { doc = await call('getDocument', { path, select: select?.fields.map(field => field.fieldPath) }); } catch (error) { if (error.kind !== 'not_found') throw error; }
      const documents = doc ? [documentOf(doc, masks, state)] : [];
      return { operation, path, documents, count: documents.length, masked: state.masked, cut: state.cut };
    });
  }

  const spec = querySpec(input);
  if (operation === 'count') {
    return session(async call => {
      const answer = await call('runAggregationQuery', { parent: spec.parent, body: { structuredAggregationQuery: { structuredQuery: { ...spec.structuredQuery, ...(countLimit ? { limit: countLimit } : {}) }, aggregations: [{ alias: 'n', count: {} }] } } });
      const row = (Array.isArray(answer) ? answer : [answer]).find(item => item?.result)?.result;
      const count = Number(row?.aggregateFields?.n?.integerValue ?? 0);
      // One read per 1,000 index entries, at least one: KUA counts it from the count it got.
      call.bill(Math.max(1, Math.ceil(count / 1000)));
      return { operation, collection: input.collection, group: input.group === true, count };
    });
  }

  const limit = limitOf(input.limit, maxDocuments);
  const after = input.cursor ? unseal(input.cursor, spec.scope) : null;
  return session(async call => {
    const body = {
      structuredQuery: {
        ...spec.structuredQuery,
        limit,
      },
    };
    // A cursor continues after the last document: its orderBy values plus its name, which
    // Firestore adds as the last order itself.
    if (after) {
      const order = spec.structuredQuery.orderBy || [];
      body.structuredQuery.orderBy = [...order, { field: { fieldPath: '__name__' }, direction: order.at(-1)?.direction || 'ASCENDING' }];
      body.structuredQuery.startAt = { values: [...after.values, { referenceValue: after.name }], before: false };
    }
    const rows = await call('runQuery', { parent: spec.parent, body });
    const raw = (Array.isArray(rows) ? rows : [rows]).filter(item => item?.document).map(item => item.document);
    // Firestore bills each document returned, and one read when none is.
    call.bill(Math.max(1, raw.length));
    const documents = [];
    let bytes = 0;
    let cut = false;
    for (const doc of raw) {
      const shown = documentOf(doc, masks, state);
      bytes += Buffer.byteLength(JSON.stringify(shown));
      if (bytes > maxBytes && documents.length) { cut = true; break; }
      documents.push(shown);
    }
    const last = raw[documents.length - 1];
    let cursor = null;
    if (last && (cut ? resume : raw.length === limit)) {
      const values = (spec.structuredQuery.orderBy || []).filter(item => item.field.fieldPath !== '__name__').map(item => valueAt(last.fields || {}, item.field.fieldPath));
      cursor = seal({ scope: spec.scope, name: last.name, values });
    }
    return { operation, collection: input.collection, group: input.group === true, documents, count: documents.length, cursor, masked: state.masked, cut: state.cut || cut };
  });
}

/** The typed value of a field path in raw fields, for a cursor (never shown to the agent). */
function valueAt(fields, fieldPath) {
  let value = { mapValue: { fields } };
  for (const part of fieldPath.match(/`(?:[^`\\]|\\.)+`|[^.`]+/g) || []) {
    value = value?.mapValue?.fields?.[part[0] === '`' ? part.slice(1, -1).replace(/\\(.)/g, '$1') : part];
  }
  return value || { nullValue: null };
}

module.exports = { DEFAULT_DOCUMENTS, FIELD, MASKED, MAX_DOCUMENTS, OPS, costOf, fromValue, pathOf, querySpec, readDocuments, seal, toValue, unseal };
