'use strict';
/**
 * lib/firestore/viewer.js
 * The documents of one collection for the person's document viewer: pages of whole, unmasked
 * documents with the reads each one billed, and the subcollections of a document. Desktop only
 * (routes/mysql.js /data/documents); agents read through lib/firestore/documents.js, held to the
 * connection's level and masked. A database in Datastore mode shows the entities of a kind
 * (lib/firestore/datastore.js).
 */

const { columnsOf, filtersOf, literalOf, refuse, rowsLimit } = require('../databases/documentValues');
const { costOf } = require('./client');
const { OPS: DATASTORE_OPS, readEntities } = require('./datastore');
const { indexLinkOf } = require('./console');
const { FIELD, readDocuments } = require('./documents');

const MAX_DOCUMENTS = 500;
const MAX_BYTES = 4 * 1024 * 1024;
const VALUELESS = ['isNull', 'notNull'];
const NAMES = { eq: '==', ne: '!=', lt: '<', lte: '<=', gt: '>', gte: '>=', arrayContains: 'array-contains', in: 'in' };
const OPS = [...Object.keys(NAMES), 'startsWith', ...VALUELESS];

/** A field as the person typed it: a path ("address.city") when it is one, else one quoted name. */
const fieldPath = field => (FIELD.test(field) ? field : `\`${field.replace(/[\\`]/g, '\\$&')}\``);

function whereOf({ field, op, value }) {
  const path = fieldPath(field);
  if (op === 'isNull') return [{ field: path, op: '==', value: null }];
  if (op === 'notNull') return [{ field: path, op: '!=', value: null }];
  if (op === 'startsWith') return [{ field: path, op: '>=', value }, { field: path, op: '<', value: `${value}\uf8ff` }];
  const literal = literalOf(value);
  return [{ field: path, op: NAMES[op], value: op === 'in' && !Array.isArray(literal) ? [literal] : literal }];
}

function sortOf(sort) {
  if (!sort || !sort.field) return null;
  if (typeof sort.field !== 'string' || sort.field.length > 1500 || !['asc', 'desc'].includes(sort.dir)) throw refuse('sort is a field and asc or desc', 'invalid_request');
  return { field: sort.field, dir: sort.dir };
}

/**
 * body: { collection, mode, namespace, limit, cursor, filters: [{ field, op, value }], sort: { field, dir } },
 * where mode 'datastore' (from the overview) makes collection a kind; or { operation: 'collections', path }.
 */
async function viewDocuments(session, body = {}) {
  let emulator = false;
  const watched = fn => session((call, server) => { emulator = Boolean(server?.emulator); return fn(call, server); });
  const priced = cost => (emulator ? { reads: cost.reads, usd: 0, billing: 'emulator' } : { ...costOf(cost.reads), billing: 'on-demand' });

  if (body.operation === 'collections') {
    const answer = await readDocuments(watched, { operation: 'collections', path: body.path });
    return { mode: 'native', path: answer.path, collections: answer.collections, truncated: answer.truncated, cost: priced(answer.cost) };
  }

  const limit = rowsLimit(body.limit, { max: MAX_DOCUMENTS });
  const sort = sortOf(body.sort);
  let mode = body.mode === 'datastore' ? 'datastore' : 'native';
  const entities = () => readEntities(watched, { kind: body.collection, namespace: body.namespace || '', filters: filtersOf(body.filters, DATASTORE_OPS, VALUELESS), sort, limit, cursor: body.cursor, maxBytes: MAX_BYTES });
  const documents = () => {
    const where = filtersOf(body.filters, OPS, VALUELESS).flatMap(whereOf);
    return readDocuments(watched, {
      operation: 'query', collection: body.collection, limit, cursor: body.cursor,
      ...(where.length ? { where } : {}),
      ...(sort ? { orderBy: [{ field: fieldPath(sort.field), direction: sort.dir }] } : {}),
    }, { mask: false, maxDocuments: MAX_DOCUMENTS, maxBytes: MAX_BYTES, maxString: Infinity, resume: true });
  };

  let answer;
  try {
    try {
      answer = await (mode === 'datastore' ? entities() : documents());
    } catch (error) {
      if (!error.datastoreMode || mode === 'datastore') throw error;
      mode = 'datastore';
      answer = await entities();
    }
  } catch (error) {
    const link = indexLinkOf(error);
    // Refused before reading anything: it bills nothing.
    if (link) answer = { documents: [], cursor: null, needsIndex: link, cost: { reads: 0 } };
    // Google's reason (a missing index, two fields in conflict) names fields, not values.
    else if (['invalid_argument', 'conflict'].includes(error.kind)) throw refuse(`Firestore refused the query: ${error.message}`);
    else throw error;
  }
  const shown = answer.documents.map(({ id, path, fields }) => ({ id, path: path || null, fields }));
  const { columns, truncated } = columnsOf(shown);
  return {
    mode,
    collection: body.collection,
    ...(mode === 'datastore' ? { namespace: body.namespace || '' } : {}),
    operation: 'query',
    // Any field can be ordered by; Firestore leaves out the documents without it.
    sortable: columns.map(column => column.name),
    ops: mode === 'datastore' ? DATASTORE_OPS : OPS,
    columns,
    columnsTruncated: truncated,
    documents: shown,
    scanned: shown.length,
    limit,
    cursor: answer.cursor || null,
    needsIndex: answer.needsIndex || null,
    cost: priced(answer.cost),
  };
}

module.exports = { OPS, viewDocuments };
