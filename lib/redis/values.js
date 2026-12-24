'use strict';
/**
 * lib/redis/values.js
 * The value of one Redis or Valkey key (#547, level 2), always cut to a size:
 *
 *   readValue(session, { db, key, cursor }, { mode, mask })
 *
 * `session` is a client's valueSession or viewerSession: the only sessions whose `call` runs the
 * value commands (GETRANGE, LRANGE, HSCAN…). It also gives `callBuffer`, so binary values come back
 * as base64 and are never decoded into broken text.
 *
 * Two modes:
 *   - agent: the first items only, each cut short. A value whose key name looks sensitive, and
 *     hash or stream fields whose names do, come back as "[masked]" (the names of
 *     lib/mysql/readQuery.js, plus the connection's MYSQL_MASK_COLUMNS).
 *   - person: the desktop viewer. Bigger pages that continue from `cursor`, nothing masked.
 *
 * No command reads a whole collection: strings are read with GETRANGE up to the byte limit, lists
 * and sorted sets by index ranges, hashes and sets with HSCAN/SSCAN, streams with XRANGE COUNT.
 */

const { isSensitiveColumn } = require('../mysql/readQuery');

const LIMITS = {
  agent: { bytes: 4 * 1024, items: 100, itemBytes: 512 },
  person: { bytes: 512 * 1024, items: 500, itemBytes: 64 * 1024 },
};
const MAX_KEY_CHARS = 1024;
const MAX_SCAN_CALLS = 20;
const MASKED = '[masked]';

function valueInput({ db = 0, key, cursor = '0' } = {}) {
  const database = Number(db);
  if (!Number.isInteger(database) || database < 0 || database > 1000) throw Object.assign(new Error('"db" is a database number'), { kind: 'invalid_request' });
  if (typeof key !== 'string' || !key || key.length > MAX_KEY_CHARS) throw Object.assign(new Error(`"key" is a key name of at most ${MAX_KEY_CHARS} characters`), { kind: 'invalid_request' });
  // An offset (lists, sorted sets), a SCAN cursor (hashes, sets) or a stream id to continue after.
  const text = String(cursor ?? '0');
  if (!/^(\d{1,20}|\(\d{1,20}-\d{1,20})$/.test(text)) throw Object.assign(new Error('"cursor" is the cursor a previous page answered'), { kind: 'invalid_request' });
  return { db: database, key, cursor: text };
}

/** Text when the bytes are UTF-8 without control characters; base64 otherwise. */
function decode(buffer, limit) {
  const bytes = Buffer.isBuffer(buffer) ? buffer : Buffer.from(String(buffer ?? ''));
  const cut = bytes.length > limit;
  let slice = cut ? bytes.subarray(0, limit) : bytes;
  let text = slice.toString('utf8');
  // A cut can split a character: drop the broken tail before deciding the value is binary.
  if (cut) text = text.replace(/�+$/, '');
  const binary = text.includes('�') || /[\0-\x08\x0B\x0C\x0E-\x1F\x7F]/.test(text);
  if (binary) slice = bytes.subarray(0, limit);
  return { value: binary ? slice.toString('base64') : text, ...(binary ? { encoding: 'base64' } : {}), bytes: bytes.length, ...(cut ? { cut: true } : {}) };
}

const pairs = list => {
  const out = [];
  for (let index = 0; index + 1 < list.length; index += 2) out.push([list[index], list[index + 1]]);
  return out;
};

/** HSCAN or SSCAN until about `items` entries or MAX_SCAN_CALLS calls; whole batches only. */
async function scanCollection(callBuffer, command, key, start, items) {
  const batches = [];
  let cursor = start;
  let calls = 0;
  let count = 0;
  do {
    const [next, batch] = await callBuffer(command, key, cursor, 'COUNT', Math.min(items, 250));
    cursor = String(next);
    calls += 1;
    batches.push(...batch);
    count = command === 'HSCAN' ? batches.length / 2 : batches.length;
  } while (cursor !== '0' && count < items && calls < MAX_SCAN_CALLS);
  return { entries: batches, cursor };
}

/**
 * { db, key, type, ttlMs, bytes, length, value | items, cursor, done, masked, supported }.
 * `length` is the string's bytes or the collection's size; `done` says whether the page reached the end.
 */
async function readValue(session, input = {}, { mode = 'agent', mask = [] } = {}) {
  const { db, key, cursor } = valueInput(input);
  const limits = LIMITS[mode] || LIMITS.agent;
  const person = mode === 'person';
  const keyMasked = !person && isSensitiveColumn(key, mask);
  const fieldMasked = field => !person && isSensitiveColumn(field, mask);
  const item = buffer => decode(buffer, limits.itemBytes);
  // The agent reads the first page only: no cursor to continue from.
  const from = person ? cursor : '0';

  const answer = await session(async (call, server, callBuffer) => {
    await call('SELECT', db);
    const type = String(await call('TYPE', key));
    if (type === 'none') throw Object.assign(new Error('The key does not exist (it may have expired)'), { kind: 'not_found', safe: true });
    const ttlMs = Number(await call('PTTL', key));
    let bytes = null;
    try { bytes = Number(await call('MEMORY', 'USAGE', key)) || null; } catch { /* MEMORY USAGE may be denied by the ACL */ }
    const base = { db, key, type, ttlMs, bytes, server: server.engine };
    const offset = /^\d+$/.test(from) ? Number(from) : 0;

    if (type === 'string') {
      const length = Number(await call('STRLEN', key));
      if (keyMasked) return { ...base, length, value: MASKED, masked: true, done: true };
      const raw = length ? await callBuffer('GETRANGE', key, 0, limits.bytes - 1) : Buffer.alloc(0);
      const decoded = decode(raw, limits.bytes);
      return { ...base, length, value: decoded.value, ...(decoded.encoding ? { encoding: decoded.encoding } : {}), cut: length > limits.bytes, done: true };
    }
    if (type === 'list' || type === 'zset') {
      const length = Number(await call(type === 'list' ? 'LLEN' : 'ZCARD', key));
      const stop = offset + limits.items - 1;
      const raw = type === 'list'
        ? await callBuffer('LRANGE', key, offset, stop)
        : await callBuffer('ZRANGE', key, offset, stop, 'WITHSCORES');
      const items = type === 'list'
        ? raw.map((value, index) => ({ index: offset + index, ...(keyMasked ? { value: MASKED } : item(value)) }))
        : pairs(raw).map(([member, score], index) => ({ index: offset + index, ...(keyMasked ? { value: MASKED } : item(member)), score: Number(score.toString()) }));
      const next = offset + items.length;
      return { ...base, length, items, cursor: next < length ? String(next) : '0', done: next >= length, ...(keyMasked ? { masked: true } : {}) };
    }
    if (type === 'hash' || type === 'set') {
      const length = Number(await call(type === 'hash' ? 'HLEN' : 'SCARD', key));
      const scanCursor = /^\d+$/.test(from) ? from : '0';
      const { entries, cursor: next } = await scanCollection(callBuffer, type === 'hash' ? 'HSCAN' : 'SSCAN', key, scanCursor, limits.items);
      let items;
      if (type === 'hash') {
        items = pairs(entries).map(([field, value]) => {
          const name = decode(field, limits.itemBytes);
          const hidden = keyMasked || fieldMasked(name.value);
          return { field: name.value, ...(name.encoding ? { fieldEncoding: name.encoding } : {}), ...(hidden ? { value: MASKED, masked: true } : item(value)) };
        });
      } else {
        items = entries.map(member => (keyMasked ? { value: MASKED } : item(member)));
      }
      // The agent's answer stops at its item count; a person's page keeps whole SCAN batches.
      const cut = !person && items.length > limits.items;
      if (cut) items = items.slice(0, limits.items);
      const done = next === '0' && !cut;
      return { ...base, length, items, cursor: person ? next : '0', done, ...(keyMasked || items.some(entry => entry.masked) ? { masked: true } : {}) };
    }
    if (type === 'stream') {
      const length = Number(await call('XLEN', key));
      const start = from.startsWith('(') ? from : '-';
      const raw = await callBuffer('XRANGE', key, start, '+', 'COUNT', limits.items);
      const items = raw.map(([id, fields]) => ({
        id: id.toString(),
        fields: pairs(fields).map(([field, value]) => {
          const name = field.toString();
          const hidden = keyMasked || fieldMasked(name);
          return { field: name, ...(hidden ? { value: MASKED, masked: true } : item(value)) };
        }),
      }));
      const last = items[items.length - 1];
      const full = items.length === limits.items;
      return { ...base, length, items, cursor: full && last ? `(${last.id}` : '0', done: !full, ...(items.some(entry => entry.fields.some(field => field.masked)) ? { masked: true } : {}) };
    }
    // Module types (JSON, time series, Bloom filters…) have their own commands: not read here.
    return { ...base, supported: false, done: true };
  }, { key });
  // Only a person's page continues; an agent reads the first page and is told whether there is more.
  if (!person) delete answer.cursor;
  return answer;
}

module.exports = { LIMITS, MASKED, decode, readValue, valueInput };
