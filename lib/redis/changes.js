'use strict';
/**
 * lib/redis/changes.js
 * Writes agents request on Redis and Valkey at level 3 (#547): SET, DEL and EXPIRE on one key, approved
 * by a person in the KUA desktop app. lib/mysql/changes.js keeps the plans, the approval and the
 * undo for every engine; this module checks, applies and undoes the Redis ones.
 *
 * The command text is the plan's statement, and the desktop app approves its hash:
 *
 *   SET "key" "value" [EX seconds]     a string; never over a key of another type
 *   DEL "key"                          one key, a collection of at most MAX_DEL_ITEMS items
 *   EXPIRE "key" seconds               a key that exists
 *
 * A token is bare (no spaces or quotes) or a JSON string. canonical() writes each command one way.
 *
 * Redis has no rollback to rehearse with. Instead, the write user DUMPs the key when the change is
 * proposed. Applying WATCHes the key, checks the DUMP is still the same, and runs the command in
 * MULTI/EXEC: a key written in between aborts the change. The DUMP taken just before is the undo
 * (RESTORE … REPLACE, or DEL for a key the change created), sealed in the undo store. Undoing checks
 * the key still holds what the change left.
 */

const crypto = require('crypto');
const { isSensitiveColumn } = require('../mysql/readQuery');

const MAX_KEY_CHARS = 1024;
const MAX_VALUE_BYTES = 512 * 1024;
const MAX_SECONDS = 10 * 365 * 24 * 3600;
const MAX_DEL_ITEMS = 10000;
// A bigger DUMP is not kept as an undo.
const MAX_UNDO_BYTES = 10 * 1024 * 1024;
const PREVIEW_CHARS = 200;
const LENGTH_OF = { list: 'LLEN', hash: 'HLEN', set: 'SCARD', zset: 'ZCARD', stream: 'XLEN' };

const fail = (kind, message) => Object.assign(new Error(message), { kind, safe: true });
const sha256 = buffer => (buffer ? crypto.createHash('sha256').update(buffer).digest('hex') : 'none');

/** Tokens of a command text: bare words or JSON strings. */
function tokenize(text) {
  const tokens = [];
  let at = 0;
  const source = String(text || '');
  while (at < source.length) {
    if (/\s/.test(source[at])) { at += 1; continue; }
    if (source[at] === '"') {
      let end = at + 1;
      while (end < source.length && source[end] !== '"') end += source[end] === '\\' ? 2 : 1;
      if (end >= source.length) throw fail('invalid_query', 'A quoted value is not closed');
      try { tokens.push(JSON.parse(source.slice(at, end + 1))); } catch { throw fail('invalid_query', 'A quoted value is not a valid JSON string'); }
      at = end + 1;
      continue;
    }
    let end = at;
    while (end < source.length && !/\s/.test(source[end])) {
      if (source[end] === '"') throw fail('invalid_query', 'Quote a whole value, not part of a word');
      end += 1;
    }
    tokens.push(source.slice(at, end));
    at = end;
  }
  return tokens;
}

const quote = value => JSON.stringify(String(value));

function checkKey(key) {
  if (!key || key.length > MAX_KEY_CHARS) throw fail('invalid_query', `A key name has 1 to ${MAX_KEY_CHARS} characters`);
}

function seconds(token) {
  if (!/^\d{1,10}$/.test(String(token)) || Number(token) < 1 || Number(token) > MAX_SECONDS) throw fail('invalid_query', `Seconds are a whole number from 1 to ${MAX_SECONDS}`);
  return Number(token);
}

/** { op, key, value?, ttlSeconds?, sql } for SET, DEL and EXPIRE; anything else is refused. */
function parseRedisCommand(text) {
  const tokens = tokenize(text);
  const op = String(tokens[0] || '').toUpperCase();
  if (op === 'SET') {
    const [, key, value, ...options] = tokens;
    checkKey(key);
    if (typeof value !== 'string') throw fail('invalid_query', 'SET needs a key and a value: SET "key" "value" [EX seconds]');
    if (Buffer.byteLength(value) > MAX_VALUE_BYTES) throw fail('invalid_query', `A value KUA writes has at most ${MAX_VALUE_BYTES / 1024} KiB`);
    let ttlSeconds = null;
    if (options.length) {
      if (options.length !== 2 || String(options[0]).toUpperCase() !== 'EX') throw fail('invalid_query', 'SET takes only EX seconds as an option (no PX, NX, XX, KEEPTTL or GET)');
      ttlSeconds = seconds(options[1]);
    }
    return { op: 'set', key, value, ttlSeconds, sql: `SET ${quote(key)} ${quote(value)}${ttlSeconds ? ` EX ${ttlSeconds}` : ''}` };
  }
  if (op === 'DEL') {
    if (tokens.length !== 2) throw fail('invalid_query', 'DEL takes one key: DEL "key"');
    checkKey(tokens[1]);
    return { op: 'del', key: tokens[1], sql: `DEL ${quote(tokens[1])}` };
  }
  if (op === 'EXPIRE') {
    if (tokens.length !== 3) throw fail('invalid_query', 'EXPIRE takes a key and seconds: EXPIRE "key" 3600');
    checkKey(tokens[1]);
    const ttlSeconds = seconds(tokens[2]);
    return { op: 'expire', key: tokens[1], ttlSeconds, sql: `EXPIRE ${quote(tokens[1])} ${ttlSeconds}` };
  }
  throw fail('invalid_query', 'KUA proposes only SET, DEL and EXPIRE on one Redis key');
}

const args = parsed => (parsed.op === 'set'
  ? ['SET', parsed.key, parsed.value, ...(parsed.ttlSeconds ? ['EX', parsed.ttlSeconds] : [])]
  : parsed.op === 'del' ? ['DEL', parsed.key] : ['EXPIRE', parsed.key, parsed.ttlSeconds]);

/** What the key holds, as a short preview a request can show: masked when its name looks sensitive. */
async function stateOf(call, callBuffer, key, mask) {
  const type = String(await call('TYPE', key));
  if (type === 'none') return { type, ttlMs: null, value: null };
  const ttlMs = Number(await call('PTTL', key));
  if (type === 'string') {
    const length = Number(await call('STRLEN', key));
    if (isSensitiveColumn(key, mask)) return { type, ttlMs, length, value: '[masked]' };
    const head = (await callBuffer('GETRANGE', key, 0, PREVIEW_CHARS * 4)).toString('utf8').slice(0, PREVIEW_CHARS);
    return { type, ttlMs, length, value: length > PREVIEW_CHARS ? `${head}…` : head };
  }
  return { type, ttlMs, length: LENGTH_OF[type] ? Number(await call(LENGTH_OF[type], key)) : null, value: null };
}

const sideTable = state => ({
  columns: [{ name: 'type' }, { name: 'ttl' }, { name: 'value' }],
  rows: state.type === 'none' ? [] : [[state.type, state.ttlMs === -1 ? 'none' : `${Math.round(state.ttlMs / 1000)} s`, state.value ?? (state.length !== null && state.length !== undefined ? `${state.length} items` : '')]],
});

/**
 * Checks a proposed command with the write user and takes the key's fingerprint (sha256 of DUMP).
 * Answers { parsed, db, fingerprint, before, after, undoPossible, notes }.
 */
async function prepareRedisChange({ profile, client, sql, mask = [] }) {
  const parsed = parseRedisCommand(sql);
  const db = Number.isInteger(profile.db) ? profile.db : 0;
  if (!profile.writer?.user) throw fail('no_writer', 'This Redis connection has no write user: the user adds one in the connection\'s AI agents tab');
  return client.writeSession(async (call, server, callBuffer) => {
    await call('SELECT', db);
    const before = await stateOf(call, callBuffer, parsed.key, mask);
    if (parsed.op === 'set' && !['none', 'string'].includes(before.type)) throw fail('invalid_query', `The key is a ${before.type}: SET would replace it with a string. KUA does not do that`);
    if (parsed.op !== 'set' && before.type === 'none') throw fail('not_found', 'The key does not exist (it may have expired)');
    if (parsed.op === 'del' && before.length > MAX_DEL_ITEMS) throw fail('invalid_query', `The key holds ${before.length} items: KUA deletes collections of at most ${MAX_DEL_ITEMS}, so the server never blocks on it`);
    const dump = before.type === 'none' ? null : await callBuffer('DUMP', parsed.key);
    const masked = isSensitiveColumn(parsed.key, mask);
    const after = parsed.op === 'del'
      ? { type: 'none' }
      : parsed.op === 'expire'
        ? { ...before, ttlMs: parsed.ttlSeconds * 1000 }
        : { type: 'string', ttlMs: parsed.ttlSeconds ? parsed.ttlSeconds * 1000 : -1, length: Buffer.byteLength(parsed.value), value: masked ? '[masked]' : (parsed.value.length > PREVIEW_CHARS ? `${parsed.value.slice(0, PREVIEW_CHARS)}…` : parsed.value) };
    const notes = [
      ...(parsed.op === 'set' && !parsed.ttlSeconds && before.ttlMs > 0 ? ['redis_set_drops_ttl'] : []),
      ...(dump && dump.length > MAX_UNDO_BYTES ? ['redis_no_undo_big'] : []),
    ];
    return { parsed, db, server: server.engine, fingerprint: sha256(dump), before: sideTable(before), after: sideTable(after), undoPossible: !(dump && dump.length > MAX_UNDO_BYTES), notes };
  }, { key: parsed.key });
}

/**
 * Runs an approved command: WATCH, the same DUMP as when it was proposed, then MULTI/EXEC.
 * Answers { undo: { dump (base64) | null, pttlMs } | null, after } — after is the fingerprint left.
 */
async function applyRedisChange({ client, parsed, db, fingerprint }) {
  return client.writeSession(async (call, _server, callBuffer) => {
    await call('SELECT', db);
    await call('WATCH', parsed.key);
    const dump = String(await call('TYPE', parsed.key)) === 'none' ? null : await callBuffer('DUMP', parsed.key);
    if (sha256(dump) !== fingerprint) {
      await call('UNWATCH');
      throw fail('row_changed', 'The key changed since the request: nothing was written. Ask for the change again');
    }
    const pttlMs = dump ? Number(await call('PTTL', parsed.key)) : null;
    await call('MULTI');
    await call(...args(parsed));
    const result = await call('EXEC');
    if (result === null) throw fail('row_changed', 'The key was written while the change ran: Redis did not apply it');
    const left = String(await call('TYPE', parsed.key)) === 'none' ? null : await callBuffer('DUMP', parsed.key);
    const undo = dump && dump.length > MAX_UNDO_BYTES ? null : { dump: dump ? dump.toString('base64') : null, pttlMs };
    return { undo, after: sha256(left) };
  }, { key: parsed.key });
}

/** Puts the key back as it was before the change, if it still holds what the change left. */
async function applyRedisUndo({ client, db, key, dump, pttlMs, expect }) {
  return client.writeSession(async (call, _server, callBuffer) => {
    await call('SELECT', db);
    await call('WATCH', key);
    const current = String(await call('TYPE', key)) === 'none' ? null : await callBuffer('DUMP', key);
    if (sha256(current) !== expect) {
      await call('UNWATCH');
      throw fail('row_changed', 'The key was written again since the change');
    }
    await call('MULTI');
    if (dump) await callBuffer('RESTORE', key, pttlMs > 0 ? pttlMs : 0, Buffer.from(dump, 'base64'), 'REPLACE');
    else await call('DEL', key);
    const result = await call('EXEC');
    if (result === null) throw fail('row_changed', 'The key was written while the undo ran');
  }, { key: key });
}

/** The statement an undo shows the person: what it restores, never the value itself. */
const undoStatement = (key, record) => (record.dump ? `RESTORE ${quote(key)} <value before the change> REPLACE${record.pttlMs > 0 ? ` (TTL ${Math.round(record.pttlMs / 1000)} s)` : ''}` : `DEL ${quote(key)}`);

module.exports = {
  MAX_DEL_ITEMS, MAX_UNDO_BYTES, MAX_VALUE_BYTES,
  applyRedisChange, applyRedisUndo, parseRedisCommand, prepareRedisChange, sha256, tokenize, undoStatement,
};
