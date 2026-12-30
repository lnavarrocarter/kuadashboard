'use strict';
/**
 * lib/dynamodb/viewer.js
 * The items of one table for the person's document viewer: pages of whole, unmasked items, with
 * what each page cost. Desktop only (routes/mysql.js /data/documents); agents read items through
 * lib/dynamodb/items.js, held to the connection's level and masked.
 *
 * With "partition key = value" among the filters KUA sends a Query (and one condition on the sort
 * key goes with it); otherwise a Scan. A page without filters is one call that reads at most the
 * rows of the page. A filter runs after DynamoDB read (and billed) the items, so a filtered page
 * makes at most MAX_CALLS calls of up to 1 MB; it can come back short, even empty, with a cursor to
 * go on from. Reads are eventually consistent, which costs half.
 */

const { marshall, unmarshall } = require('@aws-sdk/util-dynamodb');
const crypto = require('node:crypto');
const { columnsOf, filtersOf, literalOf, refuse, rowsLimit } = require('../databases/documentValues');
const { plain } = require('./console');
const { costOf, openCursor, sealCursor, tableNameOf } = require('./items');
const { tableOf } = require('./reads');

const MAX_CALLS = 4;
const MAX_BYTES = 4 * 1024 * 1024;
const VALUELESS = ['exists', 'missing'];
const COMPARE = { eq: '=', ne: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' };
const OPS = [...Object.keys(COMPARE), 'contains', 'startsWith', ...VALUELESS];
const NUMBER = /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/;

/** A typed value: a key's by its declared type, any other as JSON (numbers keep every digit). */
function attributeValue(text, type, field) {
  const trimmed = text.trim();
  if (type === 'S') return { S: text };
  if (type === 'N') {
    if (!NUMBER.test(trimmed)) throw refuse(`${field} is a number`);
    return { N: trimmed };
  }
  if (type === 'B') return { B: Buffer.from(trimmed, 'base64') };
  if (NUMBER.test(trimmed)) return { N: trimmed };
  return marshall({ value: literalOf(text) }).value;
}

/** The request's expressions: which filters go to the key and which run after the read. */
function requestOf(filters, keys, types) {
  const names = {};
  const values = {};
  const nameOf = field => { const key = `#f${Object.keys(names).length}`; names[key] = field; return key; };
  const valueOf = value => { const key = `:v${Object.keys(values).length}`; values[key] = value; return key; };
  const condition = ({ field, op, value }) => {
    const name = nameOf(field);
    if (op === 'exists') return `attribute_exists(${name})`;
    if (op === 'missing') return `attribute_not_exists(${name})`;
    if (op === 'startsWith') return `begins_with(${name}, ${valueOf({ S: value })})`;
    const typed = valueOf(attributeValue(value, types[field], field));
    return op === 'contains' ? `contains(${name}, ${typed})` : `${name} ${COMPARE[op]} ${typed}`;
  };

  const partition = keys.partition?.name;
  const sort = keys.sort?.name;
  const query = filters.find(filter => filter.field === partition && filter.op === 'eq');
  if (!query) return { operation: 'Scan', filter: filters.map(condition).join(' AND '), names, values };
  if (filters.some(filter => filter !== query && filter.field === partition)) throw refuse(`Keep one condition on the partition key ${partition}`);
  // DynamoDB takes key attributes in the key condition only, and one condition on the sort key.
  const onSort = sort ? filters.filter(filter => filter.field === sort) : [];
  const from = onSort.find(filter => filter.op === 'gte');
  const to = onSort.find(filter => filter.op === 'lte');
  let sortCondition = null;
  if (onSort.length === 2 && from && to) {
    sortCondition = `${nameOf(sort)} BETWEEN ${valueOf(attributeValue(from.value, types[sort], sort))} AND ${valueOf(attributeValue(to.value, types[sort], sort))}`;
  } else if (onSort.length) {
    if (onSort.length > 1 || !['eq', 'lt', 'lte', 'gt', 'gte', 'startsWith'].includes(onSort[0].op)) throw refuse(`With the partition key, DynamoDB takes one condition on ${sort}: =, <, ≤, >, ≥, starts with, or ≥ and ≤ together`);
    sortCondition = condition(onSort[0]);
  }
  return {
    operation: 'Query',
    key: [condition(query), sortCondition].filter(Boolean).join(' AND '),
    filter: filters.filter(filter => filter !== query && !onSort.includes(filter)).map(condition).join(' AND '),
    names,
    values,
  };
}

/** body: { collection, index, limit, cursor, filters: [{ field, op, value }], sort: { dir } }. */
async function viewItems(session, body = {}) {
  const name = tableNameOf(body.collection);
  const indexName = body.index ? tableNameOf(body.index, 'index') : null;
  const limit = rowsLimit(body.limit);
  const filters = filtersOf(body.filters, OPS, VALUELESS);
  const descending = body.sort?.dir === 'desc';
  const scope = `viewer:${name}:${crypto.createHash('sha256').update(JSON.stringify([indexName, filters, descending])).digest('hex')}`;
  let start = openCursor(scope, body.cursor);

  return session(async (call, server) => {
    const described = (await call('DescribeTable', { TableName: name })).Table || {};
    const table = tableOf(described);
    const indexes = [...table.globalIndexes, ...table.localIndexes];
    const index = indexName ? indexes.find(item => item.name === indexName) : null;
    if (indexName && !index) throw refuse(`${name} has no index ${indexName}`, 'not_found');
    const keys = index || table;
    const types = Object.fromEntries((described.AttributeDefinitions || []).map(item => [item.AttributeName, item.AttributeType]));
    const keyNames = [...new Set([keys.partition, keys.sort, table.partition, table.sort].filter(Boolean).map(key => key.name))];
    const request = requestOf(filters, keys, types);
    const input = {
      TableName: name,
      ReturnConsumedCapacity: 'TOTAL',
      ...(index ? { IndexName: index.name } : {}),
      ...(request.key ? { KeyConditionExpression: request.key } : {}),
      ...(request.filter ? { FilterExpression: request.filter } : {}),
      ...(filters.length ? { ExpressionAttributeNames: request.names } : {}),
      ...(Object.keys(request.values).length ? { ExpressionAttributeValues: request.values } : {}),
      ...(request.operation === 'Query' && descending ? { ScanIndexForward: false } : {}),
      ...(request.filter ? {} : { Limit: limit }),
    };

    const documents = [];
    let units = 0;
    let scanned = 0;
    let bytes = 0;
    let calls = 0;
    let full = false;
    do {
      let answer;
      try {
        answer = await call(request.operation, { ...input, ...(start ? { ExclusiveStartKey: start } : {}) });
      } catch (error) {
        if (error?.awsCode === 'ValidationException') throw refuse(`DynamoDB refused the filter: ${String(error.message).slice(0, 300)}`);
        throw error;
      }
      calls += 1;
      units += Number(answer.ConsumedCapacity?.CapacityUnits ?? 0);
      scanned += answer.ScannedCount ?? 0;
      start = answer.LastEvaluatedKey;
      const items = answer.Items || [];
      for (const [position, item] of items.entries()) {
        const fields = plain(unmarshall(item, { wrapNumbers: true }));
        bytes += Buffer.byteLength(JSON.stringify(fields));
        documents.push({ id: keyNames.slice(0, 2).map(key => String(typeof fields[key] === 'object' ? JSON.stringify(fields[key]) : fields[key])).join(' · '), fields });
        // Stopping before the end of what DynamoDB answered: the next page goes on after this item.
        if ((documents.length >= limit || bytes >= MAX_BYTES) && position < items.length - 1) {
          start = Object.fromEntries(keyNames.map(key => [key, item[key]]));
          full = true;
          break;
        }
      }
      full ||= documents.length >= limit || bytes >= MAX_BYTES;
    } while (start && !full && request.filter && calls < MAX_CALLS);

    const { columns, truncated } = columnsOf(documents, keyNames);
    const billing = table.capacity.mode === 'on-demand' ? 'PAY_PER_REQUEST' : 'PROVISIONED';
    return {
      mode: 'dynamodb',
      collection: name,
      index: index?.name || null,
      indexes: indexes.map(item => ({ name: item.name, partition: item.partition?.name || null, sort: item.sort?.name || null })),
      keys: { partition: keys.partition?.name || null, sort: keys.sort?.name || null },
      operation: request.operation.toLowerCase(),
      sortable: request.operation === 'Query' && keys.sort ? [keys.sort.name] : [],
      ops: OPS,
      columns,
      columnsTruncated: truncated,
      documents,
      scanned,
      limit,
      cursor: start ? sealCursor(scope, start) : null,
      cost: costOf({ CapacityUnits: units }, { local: server.local, billing }),
    };
  }, { itemReads: true });
}

module.exports = { MAX_CALLS, OPS, requestOf, viewItems };
