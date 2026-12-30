'use strict';
/**
 * lib/dynamodb/items.js
 * Level 2 of a DynamoDB connection (#550): an agent reads items of one table with GetItem, Query
 * or Scan, built by KUA from a few checked fields; the agent never sends a request of its own.
 *
 * These calls are billed by AWS (read request units on demand, or read capacity units taken from
 * a table's provisioned capacity), so every read:
 *   - reads at most limit items (default 20, at most 100) and one page (DynamoDB stops at 1 MB),
 *     eventually consistent unless the agent asks otherwise (half the units);
 *   - asks DynamoDB for the capacity it consumed and answers it, with its cost at the on-demand
 *     list price (DynamoDB Local costs nothing).
 * At most one page of 1 MB eventually consistent is 128 read units: about $0.000016 on demand.
 *
 * Attributes whose names look sensitive (lib/mysql/readQuery.js plus the connection's
 * MYSQL_MASK_COLUMNS) come back "[masked]", nested maps included. As with MySQL an agent may
 * filter by them; DynamoDB has no expression that copies an attribute under another name.
 * The cursor of the next page is sealed (AES-GCM, a key of this process) to the table it came from,
 * so a key value that is masked in the answer does not come back readable in the cursor.
 */

const crypto = require('node:crypto');
const { marshall, unmarshall } = require('@aws-sdk/util-dynamodb');
const { isSensitiveColumn } = require('../mysql/readQuery');

const DEFAULT_ITEMS = 20;
const MAX_ITEMS = 100;
const MAX_BYTES = 256 * 1024;
const MAX_STRING = 2000;
const MAX_EXPRESSION = 4096;
const MAX_PLACEHOLDERS = 50;
const MASKED = '[masked]';
// On-demand read request units, us-east-1 list price since November 2024; other regions differ a little.
const ON_DEMAND_USD_PER_MILLION_READS = 0.125;
const OPERATIONS = new Set(['get', 'query', 'scan']);
const TABLE_NAME = /^[A-Za-z0-9_.-]{3,255}$/;
const CURSOR_KEY = crypto.randomBytes(32);

const refuse = (message, kind = 'invalid_query') => Object.assign(new Error(message), { kind, safe: true });

function tableNameOf(value, what = 'table') {
  const name = String(value ?? '');
  if (!TABLE_NAME.test(name)) throw refuse(`Not a DynamoDB ${what} name`, 'invalid_schema');
  return name;
}

function limitOf(value) {
  if (value === undefined || value === null || value === '') return DEFAULT_ITEMS;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw refuse('limit is a whole number from 1');
  return Math.min(limit, MAX_ITEMS);
}

function expressionOf(value, what) {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw refuse(`${what} is a DynamoDB expression string`);
  if (value.length > MAX_EXPRESSION) throw refuse(`${what} is longer than ${MAX_EXPRESSION} characters`);
  return value;
}

/** #name → attribute name, as DynamoDB takes them. */
function namesOf(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw refuse('names maps #placeholders to attribute names');
  const entries = Object.entries(value);
  if (entries.length > MAX_PLACEHOLDERS) throw refuse(`At most ${MAX_PLACEHOLDERS} names`);
  for (const [key, name] of entries) {
    if (!/^#[A-Za-z0-9_]{1,64}$/.test(key) || typeof name !== 'string' || !name || name.length > 255) throw refuse('Each name is "#placeholder": "attribute name"');
  }
  return entries.length ? value : undefined;
}

/** :value → a plain JSON value, marshalled by KUA ("S", "N", "BOOL", "L", "M"). */
function valuesOf(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw refuse('values maps :placeholders to plain JSON values');
  const entries = Object.entries(value);
  if (entries.length > MAX_PLACEHOLDERS) throw refuse(`At most ${MAX_PLACEHOLDERS} values`);
  if (Buffer.byteLength(JSON.stringify(value)) > 16 * 1024) throw refuse('The values are longer than 16 KiB');
  for (const [key] of entries) if (!/^:[A-Za-z0-9_]{1,64}$/.test(key)) throw refuse('Each value is ":placeholder": value');
  try {
    return entries.length ? marshall(value, { removeUndefinedValues: true }) : undefined;
  } catch (error) {
    throw refuse(`A value DynamoDB cannot take: ${String(error.message).slice(0, 120)}`);
  }
}

function keyOf(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw refuse('get needs key: the item\'s partition key, and its sort key when the table has one');
  const names = Object.keys(value);
  if (!names.length || names.length > 2) throw refuse('A key has one or two attributes');
  try { return marshall(value); } catch (error) { throw refuse(`Not a key DynamoDB can take: ${String(error.message).slice(0, 120)}`); }
}

function sealCursor(table, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', CURSOR_KEY, iv);
  cipher.setAAD(Buffer.from(table));
  const body = Buffer.concat([cipher.update(JSON.stringify(key)), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
}

function openCursor(table, cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return undefined;
  try {
    const raw = Buffer.from(String(cursor), 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', CURSOR_KEY, raw.subarray(0, 12));
    decipher.setAAD(Buffer.from(table));
    decipher.setAuthTag(raw.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString());
  } catch {
    throw refuse('This cursor is not one KUA answered for this table, or KUA restarted since: read the first page again');
  }
}

/** One attribute value for an agent: masked by name, strings and binary cut, sets as arrays. */
function shapeValue(value, mask, state, depth = 0) {
  if (typeof value === 'string') return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}… [${value.length} characters]` : value;
  if (value instanceof Uint8Array) return `[binary, ${value.length} bytes]`;
  if (value instanceof Set) return shapeValue([...value], mask, state, depth);
  if (value && typeof value === 'object' && typeof value.value === 'string' && Object.keys(value).length === 1) {
    // A number DynamoDB stores with more digits than JavaScript keeps: as its text.
    const number = Number(value.value);
    return Number.isSafeInteger(number) || (!Number.isInteger(number) && String(number) === value.value) ? number : value.value;
  }
  if (depth > 32) return '[nested too deeply]';
  if (Array.isArray(value)) return value.map(item => shapeValue(item, mask, state, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [name, inner] of Object.entries(value)) {
      if (isSensitiveColumn(name, mask)) { out[name] = MASKED; state.masked.add(name); } else out[name] = shapeValue(inner, mask, state, depth + 1);
    }
    return out;
  }
  return value;
}

function shapeItems(items, { limit, mask }) {
  const state = { masked: new Set() };
  const out = [];
  let bytes = 2;
  let cut = false;
  for (const item of items.slice(0, limit)) {
    const shaped = shapeValue(unmarshall(item, { wrapNumbers: true }), mask, state);
    const size = Buffer.byteLength(JSON.stringify(shaped)) + 1;
    if (bytes + size > MAX_BYTES && out.length) { cut = true; break; }
    bytes += size;
    out.push(shaped);
  }
  return { items: out, count: out.length, cut, masked: [...state.masked].sort() };
}

/** What the read cost: the units DynamoDB reported and, on demand, their price; provisioned uses capacity. */
function costOf(consumed, { local, billing }) {
  const units = Number(consumed?.CapacityUnits ?? consumed?.ReadCapacityUnits ?? 0);
  if (local) return { readUnits: units, billing: 'local', usd: 0 };
  if (billing === 'PAY_PER_REQUEST') return { readUnits: units, billing: 'on-demand', usd: Number((units * ON_DEMAND_USD_PER_MILLION_READS / 1e6).toFixed(9)), price: `$${ON_DEMAND_USD_PER_MILLION_READS} per million read request units (us-east-1 list price)` };
  return { readUnits: units, billing: 'provisioned', usd: 0, note: 'Taken from the table\'s provisioned read capacity: no extra charge, but it competes with the application for that capacity' };
}

/**
 * Reads items for an agent. input: { table, operation: get | query | scan, key, index,
 * keyCondition, filter, projection, names, values, limit, cursor, consistent, descending }.
 */
async function readItems(session, input = {}, { mask = [] } = {}) {
  const table = tableNameOf(input.table);
  const operation = String(input.operation || (input.key ? 'get' : input.keyCondition ? 'query' : 'scan'));
  if (!OPERATIONS.has(operation)) throw refuse('operation is get, query or scan');
  const limit = limitOf(input.limit);
  const index = input.index === undefined || input.index === null || input.index === '' ? undefined : tableNameOf(input.index, 'index');
  const consistent = input.consistent === true;
  const names = namesOf(input.names);
  const values = valuesOf(input.values);
  const projection = expressionOf(input.projection, 'projection');
  const filter = expressionOf(input.filter, 'filter');
  const keyCondition = expressionOf(input.keyCondition, 'keyCondition');
  if (operation === 'get' && (index || filter || keyCondition || input.cursor)) throw refuse('get reads one item by its key: no index, filter, keyCondition or cursor');
  if (operation === 'query' && !keyCondition) throw refuse('query needs keyCondition, such as "#pk = :pk"');
  if (operation === 'scan' && keyCondition) throw refuse('keyCondition is for query');
  if (consistent && index) {
    // DynamoDB refuses it for global indexes and charges double for local ones: KUA does not ask.
    throw refuse('consistent reads are not taken on an index');
  }
  const start = operation === 'get' ? undefined : openCursor(table, input.cursor);
  const key = operation === 'get' ? keyOf(input.key) : undefined;

  return session(async (send, server) => {
    // A ValidationException is about the request the agent asked for (an expression, a key that
    // does not match the schema); DynamoDB's message names attributes, never item values.
    const call = async (name, request) => {
      try { return await send(name, request); } catch (error) {
        if (error?.awsCode === 'ValidationException') throw Object.assign(new Error(`DynamoDB refused the ${name}: ${String(error.message).slice(0, 300)}`), { kind: 'invalid_query', awsCode: error.awsCode });
        throw error;
      }
    };
    // Free: the table exists, its billing mode for the cost, and that the index is one of its own.
    const described = (await call('DescribeTable', { TableName: table })).Table || {};
    const indexes = [...(described.GlobalSecondaryIndexes || []), ...(described.LocalSecondaryIndexes || [])].map(item => item.IndexName);
    if (index && !indexes.includes(index)) throw refuse(`${table} has no index ${index}`, 'not_found');
    const billing = described.BillingModeSummary?.BillingMode || (described.ProvisionedThroughput?.ReadCapacityUnits ? 'PROVISIONED' : 'PAY_PER_REQUEST');
    const common = {
      TableName: table,
      ReturnConsumedCapacity: 'TOTAL',
      ...(projection ? { ProjectionExpression: projection } : {}),
      ...(names ? { ExpressionAttributeNames: names } : {}),
      ...(consistent ? { ConsistentRead: true } : {}),
    };
    let answer;
    if (operation === 'get') {
      answer = await call('GetItem', { ...common, Key: key });
      answer = { Items: answer.Item ? [answer.Item] : [], ConsumedCapacity: answer.ConsumedCapacity };
    } else {
      answer = await call(operation === 'query' ? 'Query' : 'Scan', {
        ...common,
        Limit: limit,
        ...(index ? { IndexName: index } : {}),
        ...(keyCondition ? { KeyConditionExpression: keyCondition } : {}),
        ...(filter ? { FilterExpression: filter } : {}),
        ...(values ? { ExpressionAttributeValues: values } : {}),
        ...(start ? { ExclusiveStartKey: start } : {}),
        ...(operation === 'query' && input.descending === true ? { ScanIndexForward: false } : {}),
      });
    }
    const shaped = shapeItems(answer.Items || [], { limit, mask });
    const next = answer.LastEvaluatedKey && !shaped.cut ? sealCursor(table, answer.LastEvaluatedKey) : null;
    return {
      table,
      operation,
      ...(index ? { index } : {}),
      items: shaped.items,
      count: shaped.count,
      // Scanned counts what DynamoDB read (and billed) before the filter.
      scanned: answer.ScannedCount ?? shaped.count,
      more: Boolean(next) || shaped.cut,
      cursor: next,
      ...(shaped.cut ? { cut: 'bytes' } : {}),
      masked: shaped.masked,
      consistent,
      cost: costOf(answer.ConsumedCapacity, { local: server.local, billing }),
    };
  }, { itemReads: true });
}

module.exports = { DEFAULT_ITEMS, MAX_ITEMS, ON_DEMAND_USD_PER_MILLION_READS, costOf, openCursor, readItems, sealCursor, shapeItems, tableNameOf };
