'use strict';
/**
 * lib/dynamodb/changes.js
 * Writes agents request on DynamoDB at level 3 (#550): one new item, or one item updated or deleted
 * by its key, approved by a person in the KUA desktop app. lib/mysql/changes.js keeps the plans, the
 * approval and the undo for every engine; this module checks, applies and undoes the DynamoDB ones.
 *
 * The statement is the plan's text, and the desktop app approves its hash. Values are plain JSON,
 * marshalled by KUA (strings, numbers, booleans, null, lists and maps):
 *
 *   putItem("table", { …item })                              a new item only: never overwrites one
 *   updateItem("table", { …key }, { "set": { … }, "remove": [ … ], "add": { "n": 1 } })
 *   deleteItem("table", { …key })
 *
 * Updates name top-level attributes only, never a key attribute; "add" takes numbers.
 *
 * DynamoDB has no rollback to rehearse with. The write profile reads the item (strongly consistent)
 * when the change is proposed and keeps its fingerprint (sha256 of its canonical form). Applying
 * reads it again, then writes with a condition that every attribute still holds that value, so an
 * item written in between makes the write fail its condition: the change is aborted. The item before
 * and after is sealed in the undo store; undoing checks the item still holds what the change left.
 *
 * Cost (billed by AWS, declared in #550): proposing reads the item once (1 read unit per 4 KB,
 * strongly consistent); applying reads it again and writes it (1 write unit per 1 KB of the larger
 * of the item before and after). On demand that is $0.125 per million read units and $0.625 per
 * million write units (us-east-1 list price): a 1 KB item costs about $0.00000088 to change.
 * Provisioned tables take it from their capacity; DynamoDB Local costs nothing.
 */

const crypto = require('node:crypto');
const { marshall } = require('@aws-sdk/util-dynamodb');
const { shapeItems } = require('./items');

const MAX_STATEMENT_BYTES = 64 * 1024;
// The condition names every attribute: DynamoDB takes expressions up to 4 KB.
const MAX_ATTRIBUTES = 150;
// A bigger item is not kept as an undo (DynamoDB items are at most 400 KB).
const MAX_UNDO_BYTES = 400 * 1024;
const PREVIEW_CHARS = 200;
const TABLE_NAME = /^[A-Za-z0-9_.-]{3,255}$/;
const ATTRIBUTE_NAME = /^[^\u0000]{1,255}$/;
const ON_DEMAND_USD_PER_MILLION_WRITES = 0.625;
const ON_DEMAND_USD_PER_MILLION_READS = 0.125;

const fail = (kind, message) => Object.assign(new Error(message), { kind, safe: true });
const isPlain = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

// ── Canonical form: an item as DynamoDB stores it, keys sorted, sets sorted, binary as base64 ──
function canonicalValue(value) {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (value instanceof Uint8Array) return { $b64: Buffer.from(value).toString('base64') };
  if (!isPlain(value)) return value;
  const out = {};
  for (const key of Object.keys(value).sort()) {
    const inner = value[key];
    out[key] = ['SS', 'NS'].includes(key) ? [...inner].sort() : key === 'BS' ? inner.map(canonicalValue).sort((a, b) => (a.$b64 < b.$b64 ? -1 : 1)) : canonicalValue(inner);
  }
  return out;
}
const canonical = item => JSON.stringify(canonicalValue(item));
/** An item back from its canonical text, binary included. */
const fromCanonical = text => JSON.parse(text, (key, value) => (isPlain(value) && Object.keys(value).length === 1 && typeof value.$b64 === 'string' ? new Uint8Array(Buffer.from(value.$b64, 'base64')) : value));
const sha256 = item => (item ? crypto.createHash('sha256').update(canonical(item)).digest('hex') : 'none');

function marshalled(value, what) {
  try { return marshall(value, { removeUndefinedValues: true, convertEmptyValues: false }); } catch (error) {
    throw fail('invalid_query', `${what} holds a value DynamoDB cannot take: ${String(error.message).slice(0, 120)}`);
  }
}
const marshalledValue = (value, what) => marshalled({ v: value }, what).v;

function checkNames(object, what) {
  for (const name of Object.keys(object)) if (!ATTRIBUTE_NAME.test(name)) throw fail('invalid_query', `${what}: "${name.slice(0, 40)}" is not an attribute name`);
}

/**
 * { op, table, key?, item?, update?, sql } for putItem, updateItem and deleteItem; anything else is
 * refused. sql is the canonical text the person approves. The key is checked against the table later.
 */
function parseDynamoStatement(text) {
  const source = String(text || '').trim().replace(/;\s*$/, '');
  if (Buffer.byteLength(source) > MAX_STATEMENT_BYTES) throw fail('invalid_query', 'A change KUA proposes is at most 64 KiB');
  const match = /^(putItem|updateItem|deleteItem)\s*\(([\s\S]*)\)$/.exec(source);
  if (!match) throw fail('invalid_query', 'KUA proposes one putItem("table", {…item}), updateItem("table", {…key}, {"set": {…}, "remove": […], "add": {…}}) or deleteItem("table", {…key})');
  let args;
  try { args = JSON.parse(`[${match[2]}]`); } catch { throw fail('invalid_query', 'The arguments are not valid JSON'); }
  const op = match[1];
  const expected = { putItem: 2, updateItem: 3, deleteItem: 2 }[op];
  if (args.length !== expected) throw fail('invalid_query', `${op} takes ${expected} arguments`);
  const table = String(args[0] ?? '');
  if (typeof args[0] !== 'string' || !TABLE_NAME.test(table)) throw fail('invalid_schema', 'The first argument is the table name');
  const head = JSON.stringify(table);
  if (op === 'putItem') {
    const item = args[1];
    if (!isPlain(item) || !Object.keys(item).length) throw fail('invalid_query', 'putItem takes one item: { "attribute": value, … }');
    checkNames(item, 'putItem');
    marshalled(item, 'The item');
    return { op: 'insert', table, item, sql: `putItem(${head}, ${JSON.stringify(item)})` };
  }
  const key = args[1];
  if (!isPlain(key) || !Object.keys(key).length || Object.keys(key).length > 2) throw fail('invalid_query', 'The key is the item\'s partition key, and its sort key when the table has one');
  marshalled(key, 'The key');
  if (op === 'deleteItem') return { op: 'delete', table, key, sql: `deleteItem(${head}, ${JSON.stringify(key)})` };
  const update = args[2];
  if (!isPlain(update) || !Object.keys(update).length) throw fail('invalid_query', 'The update is { "set": { … } }, with "remove": [ … ] or "add": { … } if needed');
  const clean = {};
  for (const [clause, value] of Object.entries(update)) {
    if (!['set', 'remove', 'add'].includes(clause)) throw fail('invalid_query', `KUA updates with "set", "remove" and "add" only, not "${clause.slice(0, 30)}"`);
    if (clause === 'remove') {
      if (!Array.isArray(value) || !value.length || value.some(name => typeof name !== 'string' || !ATTRIBUTE_NAME.test(name))) throw fail('invalid_query', '"remove" takes a list of attribute names');
      clean.remove = [...new Set(value)];
    } else {
      if (!isPlain(value) || !Object.keys(value).length) throw fail('invalid_query', `"${clause}" takes { "attribute": value }`);
      checkNames(value, clause);
      if (clause === 'add' && Object.values(value).some(number => typeof number !== 'number' || !Number.isFinite(number))) throw fail('invalid_query', '"add" takes numbers');
      marshalled(value, `"${clause}"`);
      clean[clause] = value;
    }
  }
  const named = [...Object.keys(clean.set || {}), ...(clean.remove || []), ...Object.keys(clean.add || {})];
  if (new Set(named).size !== named.length) throw fail('invalid_query', 'An attribute appears in more than one clause');
  return { op: 'update', table, key, update: clean, sql: `updateItem(${head}, ${JSON.stringify(key)}, ${JSON.stringify(clean)})` };
}

/** The table's key attributes, from DescribeTable. */
function keyNamesOf(described) {
  const names = (described.KeySchema || []).map(entry => entry.AttributeName);
  if (!names.length) throw fail('failed', 'DynamoDB did not describe the table\'s key');
  return names;
}

/** The parsed statement against the table: the key is the table's, and keys are never changed. */
function checkAgainstTable(parsed, keyNames) {
  if (parsed.op === 'insert') {
    const missing = keyNames.filter(name => !(name in parsed.item));
    if (missing.length) throw fail('invalid_query', `The item needs its key: ${missing.join(', ')}`);
    return Object.fromEntries(keyNames.map(name => [name, parsed.item[name]]));
  }
  const given = Object.keys(parsed.key).sort();
  if (given.join('\u0000') !== [...keyNames].sort().join('\u0000')) throw fail('invalid_query', `The key of ${parsed.table} is ${keyNames.join(' and ')}`);
  if (parsed.op === 'update') {
    const touched = [...Object.keys(parsed.update.set || {}), ...(parsed.update.remove || []), ...Object.keys(parsed.update.add || {})];
    const keyTouched = touched.find(name => keyNames.includes(name));
    if (keyTouched) throw fail('invalid_query', `KUA does not change a key attribute (${keyTouched})`);
  }
  return parsed.key;
}

/** The item after the update, computed by KUA for the preview (DynamoDB applies the real one). */
function applyUpdateLocally(before, update) {
  const after = { ...before };
  for (const [name, value] of Object.entries(update.set || {})) after[name] = marshalledValue(value, `"set" ${name}`);
  for (const name of update.remove || []) delete after[name];
  for (const [name, value] of Object.entries(update.add || {})) {
    const current = after[name];
    if (current && !('N' in current)) throw fail('invalid_query', `"add" ${name}: the attribute is not a number`);
    after[name] = { N: String(Number(current?.N ?? 0) + value) };
  }
  return after;
}

/** One item as the attribute/value table a request shows: masked by name, values cut. */
function sideTable(item, mask) {
  const columns = [{ name: 'attribute' }, { name: 'value' }];
  if (!item) return { columns, rows: [] };
  const [shaped] = shapeItems([item], { limit: 1, mask }).items;
  return {
    columns,
    rows: Object.keys(shaped).sort().map(name => {
      const value = shaped[name];
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return [name, text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text];
    }),
  };
}

const itemBytes = item => (item ? Buffer.byteLength(canonical(item)) : 0);

/** The estimated cost of applying it: one strongly consistent read and one write. */
function estimateCost({ before, after, billing, local }) {
  const readUnits = Math.max(1, Math.ceil(itemBytes(before) / 4096));
  const writeUnits = Math.max(1, Math.ceil(Math.max(itemBytes(before), itemBytes(after)) / 1024));
  if (local) return { readUnits, writeUnits, billing: 'local', usd: 0 };
  if (billing === 'PAY_PER_REQUEST') {
    return {
      readUnits, writeUnits, billing: 'on-demand',
      usd: Number(((readUnits * ON_DEMAND_USD_PER_MILLION_READS + writeUnits * ON_DEMAND_USD_PER_MILLION_WRITES) / 1e6).toFixed(9)),
      price: `$${ON_DEMAND_USD_PER_MILLION_WRITES} per million write units and $${ON_DEMAND_USD_PER_MILLION_READS} per million read units (us-east-1 list price)`,
    };
  }
  return { readUnits, writeUnits, billing: 'provisioned', usd: 0, note: 'Taken from the table\'s provisioned capacity' };
}

/** The condition that holds only while the item is exactly `item` (every attribute, same value). */
function exactly(item) {
  const names = Object.keys(item);
  if (names.length > MAX_ATTRIBUTES) throw fail('invalid_query', `The item has more than ${MAX_ATTRIBUTES} attributes: KUA could not check it is unchanged`);
  const attributeNames = {};
  const attributeValues = {};
  const parts = names.map((name, index) => {
    attributeNames[`#c${index}`] = name;
    attributeValues[`:c${index}`] = item[name];
    return `#c${index} = :c${index}`;
  });
  return { ConditionExpression: parts.join(' AND '), ExpressionAttributeNames: attributeNames, ExpressionAttributeValues: attributeValues };
}
/** The condition that holds only while there is no item with this key. */
const absent = keyNames => ({ ConditionExpression: `attribute_not_exists(#k0)`, ExpressionAttributeNames: { '#k0': keyNames[0] } });

const conditionFailed = error => error?.awsCode === 'ConditionalCheckFailedException' || error?.name === 'ConditionalCheckFailedException';

/** Calls that refuse a request (an item too big, a bad key) say so to the person. */
async function sent(send, name, request) {
  try { return await send(name, request); } catch (error) {
    if (conditionFailed(error)) throw error;
    if (error?.awsCode === 'ValidationException' || error?.kind === 'unsupported') throw fail('invalid_query', `DynamoDB refused the ${name}: ${String(error.message).slice(0, 300)}`);
    throw error;
  }
}

async function readCurrent(send, table, key) {
  const answer = await sent(send, 'GetItem', { TableName: table, Key: key, ConsistentRead: true });
  return answer.Item || null;
}

/**
 * Checks a proposed statement with the write profile and takes the item's fingerprint.
 * Answers { parsed, fingerprint, before, after, undoPossible, notes, cost }.
 */
async function prepareDynamoChange({ profile, client, sql, mask = [] }) {
  const parsed = parseDynamoStatement(sql);
  if (!profile.writer?.awsProfile) throw fail('no_writer', 'This DynamoDB connection has no write profile: the user chooses one in the connection\'s AI agents tab');
  return client.writeSession(async (send, server) => {
    const described = (await sent(send, 'DescribeTable', { TableName: parsed.table })).Table || {};
    const keyNames = keyNamesOf(described);
    const key = marshalled(checkAgainstTable(parsed, keyNames), 'The key');
    const current = await readCurrent(send, parsed.table, key);
    if (parsed.op === 'insert' && current) throw fail('invalid_query', 'An item with this key already exists: putItem only adds new items. Use updateItem to change it');
    if (parsed.op !== 'insert' && !current) throw fail('not_found', 'No item with this key');
    const after = parsed.op === 'insert' ? marshalled(parsed.item, 'The item') : parsed.op === 'delete' ? null : applyUpdateLocally(current, parsed.update);
    if (current) exactly(current);
    const billing = described.BillingModeSummary?.BillingMode || (described.ProvisionedThroughput?.WriteCapacityUnits ? 'PROVISIONED' : 'PAY_PER_REQUEST');
    const big = itemBytes(current) > MAX_UNDO_BYTES || itemBytes(after) > MAX_UNDO_BYTES;
    return {
      parsed,
      keyNames,
      fingerprint: sha256(current),
      before: sideTable(current, mask),
      after: sideTable(after, mask),
      undoPossible: !big,
      notes: big ? ['dynamo_no_undo_big'] : [],
      cost: estimateCost({ before: current, after, billing, local: server.local }),
    };
  });
}

/**
 * Runs an approved statement: the same item as when it was proposed, then one write conditioned on
 * that exact item. Answers { undo: { before, after, keyNames } | null, consumed }.
 */
async function applyDynamoChange({ client, parsed, fingerprint }) {
  return client.writeSession(async send => {
    const described = (await sent(send, 'DescribeTable', { TableName: parsed.table })).Table || {};
    const keyNames = keyNamesOf(described);
    const key = marshalled(checkAgainstTable(parsed, keyNames), 'The key');
    const current = await readCurrent(send, parsed.table, key);
    if (sha256(current) !== fingerprint) throw fail('row_changed', 'The item changed since the request: nothing was written. Ask for the change again');
    let after = null;
    let answer;
    try {
      if (parsed.op === 'insert') {
        after = marshalled(parsed.item, 'The item');
        answer = await sent(send, 'PutItem', { TableName: parsed.table, Item: after, ...absent(keyNames), ReturnConsumedCapacity: 'TOTAL' });
      } else if (parsed.op === 'update') {
        const condition = exactly(current);
        const names = { ...condition.ExpressionAttributeNames };
        const values = { ...condition.ExpressionAttributeValues };
        const clauses = [];
        const sets = Object.entries(parsed.update.set || {}).map(([name, value], index) => { names[`#s${index}`] = name; values[`:s${index}`] = marshalledValue(value, name); return `#s${index} = :s${index}`; });
        if (sets.length) clauses.push(`SET ${sets.join(', ')}`);
        const removes = (parsed.update.remove || []).map((name, index) => { names[`#r${index}`] = name; return `#r${index}`; });
        if (removes.length) clauses.push(`REMOVE ${removes.join(', ')}`);
        const adds = Object.entries(parsed.update.add || {}).map(([name, value], index) => { names[`#a${index}`] = name; values[`:a${index}`] = { N: String(value) }; return `#a${index} :a${index}`; });
        if (adds.length) clauses.push(`ADD ${adds.join(', ')}`);
        answer = await sent(send, 'UpdateItem', {
          TableName: parsed.table, Key: key, UpdateExpression: clauses.join(' '), ConditionExpression: condition.ConditionExpression,
          ExpressionAttributeNames: names, ExpressionAttributeValues: values, ReturnValues: 'ALL_NEW', ReturnConsumedCapacity: 'TOTAL',
        });
        after = answer.Attributes || null;
      } else {
        answer = await sent(send, 'DeleteItem', { TableName: parsed.table, Key: key, ...exactly(current), ReturnConsumedCapacity: 'TOTAL' });
      }
    } catch (error) {
      if (conditionFailed(error)) throw fail('row_changed', 'The item was written while the change ran: DynamoDB did not apply it');
      throw error;
    }
    const big = itemBytes(current) > MAX_UNDO_BYTES || itemBytes(after) > MAX_UNDO_BYTES;
    return {
      undo: big ? null : { before: current ? canonical(current) : null, after: after ? canonical(after) : null, keyNames },
      consumed: { writeUnits: Number(answer?.ConsumedCapacity?.CapacityUnits ?? 0) },
    };
  });
}

/** Puts the item back as it was before the change, if it still holds what the change left. */
async function applyDynamoUndo({ client, table, before, after, keyNames }) {
  const was = before ? fromCanonical(before) : null;
  const left = after ? fromCanonical(after) : null;
  return client.writeSession(async send => {
    try {
      if (left && !was) {
        const key = Object.fromEntries(keyNames.map(name => [name, left[name]]));
        await sent(send, 'DeleteItem', { TableName: table, Key: key, ...exactly(left) });
      } else if (left && was) {
        await sent(send, 'PutItem', { TableName: table, Item: was, ...exactly(left) });
      } else if (was) {
        await sent(send, 'PutItem', { TableName: table, Item: was, ...absent(keyNames) });
      }
    } catch (error) {
      if (conditionFailed(error)) throw fail('row_changed', 'The item was written again since the change');
      throw error;
    }
  });
}

/** The statement an undo shows the person: what it restores, never the values themselves. */
function undoStatement(record) {
  const head = JSON.stringify(record.table);
  const key = record.key;
  if (!record.before) return `deleteItem(${head}, ${key}) <the item the change added>`;
  if (!record.after) return `putItem(${head}, <the item before the change, ${key}>)`;
  return `putItem(${head}, <the item before the change, ${key}>) if it still holds what the change left`;
}

/** The key of a parsed statement, as text for the undo record (values of the key only). */
function keyText(parsed, keyNames) {
  const source = parsed.op === 'insert' ? parsed.item : parsed.key;
  return JSON.stringify(Object.fromEntries(keyNames.map(name => [name, source[name]])));
}

module.exports = {
  MAX_ATTRIBUTES, MAX_UNDO_BYTES, ON_DEMAND_USD_PER_MILLION_WRITES,
  applyDynamoChange, applyDynamoUndo, applyUpdateLocally, canonical, estimateCost, exactly, fromCanonical, keyText,
  parseDynamoStatement, prepareDynamoChange, sha256, undoStatement,
};
