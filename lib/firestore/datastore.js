'use strict';
/**
 * lib/firestore/datastore.js
 * Entities of a Firestore database in Datastore mode, for the person's document viewer
 * (lib/firestore/viewer.js): one kind of one namespace, filtered, ordered and paged with
 * Datastore's runQuery. Read only.
 *
 * An entity's id is its key path ("Customer:ana/Order:77"), parents first. Each entity returned is
 * one billed read; KUA counts at least one per query. Values use the viewer's shapes: { $timestamp },
 * { $key }, { $geo }, { $bytes }.
 */

const { literalOf, refuse } = require('../databases/documentValues');
const { seal, unseal } = require('./documents');

const OPS = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'startsWith', 'in', 'isNull', 'notNull'];
const NAMES = { eq: 'EQUAL', ne: 'NOT_EQUAL', lt: 'LESS_THAN', lte: 'LESS_THAN_OR_EQUAL', gt: 'GREATER_THAN', gte: 'GREATER_THAN_OR_EQUAL', in: 'IN' };
const NAMESPACE = /^[0-9A-Za-z._-]{0,100}$/;

const keyText = key => (key?.path || []).map(part => `${part.kind}:${part.name ?? part.id ?? ''}`).join('/');

function decode(value = {}) {
  if ('entityValue' in value) return decodeProperties(value.entityValue.properties);
  if ('arrayValue' in value) return (value.arrayValue.values || []).map(decode);
  if ('integerValue' in value) {
    const number = Number(value.integerValue);
    return Number.isSafeInteger(number) ? number : String(value.integerValue);
  }
  if ('doubleValue' in value) return Number(value.doubleValue);
  if ('timestampValue' in value) return { $timestamp: value.timestampValue };
  if ('keyValue' in value) return { $key: keyText(value.keyValue) };
  if ('geoPointValue' in value) return { $geo: { lat: value.geoPointValue.latitude ?? 0, lng: value.geoPointValue.longitude ?? 0 } };
  if ('blobValue' in value) return { $bytes: `${String(value.blobValue).length} base64 chars` };
  return value.stringValue ?? value.booleanValue ?? null;
}
const decodeProperties = (properties = {}) => Object.fromEntries(Object.entries(properties).map(([name, value]) => [name, decode(value)]));

function encode(value) {
  if (value === null) return { nullValue: null };
  if (typeof value === 'string') return { stringValue: value };
  if (typeof value === 'boolean') return { booleanValue: value };
  if (typeof value === 'number') return Number.isInteger(value) ? { integerValue: String(value) } : { doubleValue: value };
  if (typeof value.$timestamp === 'string' && !Number.isNaN(Date.parse(value.$timestamp))) return { timestampValue: new Date(value.$timestamp).toISOString() };
  throw refuse('A Datastore filter takes text, a number, true, false, null or {"$timestamp": "…"}');
}

function filterOf({ field, op, value }) {
  const one = (name, typed) => ({ propertyFilter: { property: { name: field }, op: name, value: typed } });
  if (op === 'isNull') return [one('EQUAL', { nullValue: null })];
  if (op === 'notNull') return [one('NOT_EQUAL', { nullValue: null })];
  if (op === 'startsWith') return [one('GREATER_THAN_OR_EQUAL', { stringValue: value }), one('LESS_THAN', { stringValue: `${value}\uf8ff` })];
  const literal = literalOf(value);
  if (op !== 'in') return [one(NAMES[op], encode(literal))];
  const list = Array.isArray(literal) ? literal : [literal];
  if (!list.length || list.length > 30) throw refuse('"in" takes a list of 1 to 30 values, such as ["open", "paid"]');
  return [one('IN', { arrayValue: { values: list.map(encode) } })];
}

/** The query of a page: { kind, filter, order, limit }. */
function entityQuery({ kind, filters, sort, limit }) {
  const list = filters.flatMap(filterOf);
  // An inequality orders by its property first, as Datastore asks.
  const ranged = filters.find(filter => ['ne', 'lt', 'lte', 'gt', 'gte', 'startsWith', 'notNull'].includes(filter.op))?.field;
  const order = [...(ranged && ranged !== sort?.field ? [{ field: ranged }] : []), ...(sort ? [sort] : [])];
  return {
    kind: [{ name: kind }],
    limit,
    ...(list.length ? { filter: list.length === 1 ? list[0] : { compositeFilter: { op: 'AND', filters: list } } } : {}),
    ...(order.length ? { order: order.map(item => ({ property: { name: item.field }, direction: item.dir === 'desc' ? 'DESCENDING' : 'ASCENDING' })) } : {}),
  };
}

/** One page of entities: { documents: [{ id, path, fields }], cursor }. */
async function readEntities(session, { kind, namespace = '', filters, sort, limit, cursor, maxBytes }) {
  if (typeof kind !== 'string' || !kind || kind.length > 1500 || /^__.*__$/.test(kind)) throw refuse('That is not a Datastore kind', 'invalid_schema');
  if (typeof namespace !== 'string' || !NAMESPACE.test(namespace)) throw refuse('That is not a Datastore namespace', 'invalid_schema');
  const query = entityQuery({ kind, filters, sort, limit });
  const scope = JSON.stringify([namespace, query]);
  const startCursor = cursor ? unseal(cursor, scope).at : null;
  return session(async call => {
    const batch = (await call('queryEntities', { namespace, query: { ...query, ...(startCursor ? { startCursor } : {}) } })).batch || {};
    const results = batch.entityResults || [];
    call.bill(Math.max(1, results.length));
    const documents = [];
    let bytes = 0;
    let next = ['NOT_FINISHED', 'MORE_RESULTS_AFTER_LIMIT', 'MORE_RESULTS_AFTER_CURSOR'].includes(batch.moreResults) ? batch.endCursor : null;
    for (const [position, { entity, cursor: at }] of results.entries()) {
      const document = { id: keyText(entity.key), path: null, fields: decodeProperties(entity.properties) };
      bytes += Buffer.byteLength(JSON.stringify(document));
      documents.push(document);
      if (bytes >= maxBytes && at && position < results.length - 1) { next = at; break; }
    }
    return { documents, cursor: next && next !== startCursor ? seal({ scope, at: next }) : null };
  });
}

module.exports = { OPS, decode, entityQuery, readEntities };
