'use strict';
/**
 * lib/redis/console.js
 * The person's Redis and Valkey command editor (#624): one command per run, read-only, like a safe
 * redis-cli. Agents never run commands here: they read keys through /redis/keys and /redis/value,
 * held to the connection's level and masked.
 *
 *   tokenize(line)                              → [Buffer] — quotes and escapes as redis-cli reads them
 *   parseRedisCommand(text)                     → { name, args, tokens } or throws invalid_query
 *   runRedisConsole(session, body, { now })     → { statement, reply, columns, rows, rowCount, truncated, … }
 *
 * `session` is the client's consoleSession (lib/redis/client.js): the read user, with the value
 * commands and the few single-field reads of CONSOLE_COMMANDS. Nothing here changes data, blocks
 * the server or reads a whole collection: GET becomes STRLEN + GETRANGE up to a byte limit, HGETALL
 * and SMEMBERS become HSCAN and SSCAN up to the row limit, LRANGE and ZRANGE are cut to it, XRANGE
 * gets a COUNT and SCAN a COUNT of at most 1000. NEVER (FLUSHALL, KEYS, EVAL, CONFIG SET…) is refused
 * here and again in the client.
 *
 * In a cluster a command on one key goes to the master that owns its slot, a command on several
 * keys asks each key's master in turn, and SCAN walks the masters with a "<master>-<cursor>" cursor.
 */

const { NEVER, commandName } = require('./client');
const { decode } = require('./values');
const { clusterCursor } = require('./cluster');

const MAX_LINE = 64 * 1024;
const MAX_ROWS = 500;
const DEFAULT_ROWS = 100;
const MAX_STRING_BYTES = 512 * 1024;
const MAX_ITEM_BYTES = 64 * 1024;
const MAX_KEYS = 100;
const MAX_CLUSTER_KEYS = 20;
const MAX_SCAN_COUNT = 1000;
const MAX_SCAN_CALLS = 20;
const MAX_SLOWLOG = 128;

const invalid = message => Object.assign(new Error(message), { kind: 'invalid_query', safe: true });

// Commands that change data, or that wait: named so the refusal says why.
const WRITES = new Set(['SET', 'SETNX', 'SETEX', 'PSETEX', 'MSET', 'MSETNX', 'APPEND', 'SETRANGE', 'INCR', 'INCRBY', 'INCRBYFLOAT', 'DECR', 'DECRBY',
  'GETSET', 'GETDEL', 'GETEX', 'DEL', 'UNLINK', 'EXPIRE', 'PEXPIRE', 'EXPIREAT', 'PEXPIREAT', 'PERSIST', 'RENAME', 'RENAMENX', 'COPY', 'MOVE', 'RESTORE',
  'HSET', 'HSETNX', 'HMSET', 'HDEL', 'HINCRBY', 'HINCRBYFLOAT', 'LPUSH', 'RPUSH', 'LPUSHX', 'RPUSHX', 'LPOP', 'RPOP', 'LSET', 'LREM', 'LTRIM', 'LINSERT',
  'LMOVE', 'RPOPLPUSH', 'SADD', 'SREM', 'SPOP', 'SMOVE', 'SINTERSTORE', 'SUNIONSTORE', 'SDIFFSTORE', 'ZADD', 'ZREM', 'ZINCRBY', 'ZPOPMIN', 'ZPOPMAX',
  'ZREMRANGEBYRANK', 'ZREMRANGEBYSCORE', 'ZREMRANGEBYLEX', 'ZRANGESTORE', 'ZUNIONSTORE', 'ZINTERSTORE', 'ZDIFFSTORE', 'XADD', 'XDEL', 'XTRIM', 'XGROUP',
  'XACK', 'XCLAIM', 'XAUTOCLAIM', 'XSETID', 'PFADD', 'PFMERGE', 'SETBIT', 'BITOP', 'BITFIELD', 'GEOADD', 'PUBLISH', 'SPUBLISH', 'MULTI', 'EXEC', 'DISCARD',
  'WATCH', 'UNWATCH', 'SORT', 'FLUSHALL', 'FLUSHDB', 'SWAPDB']);
const BLOCKING = new Set(['BLPOP', 'BRPOP', 'BLMOVE', 'BRPOPLPUSH', 'BLMPOP', 'BZPOPMIN', 'BZPOPMAX', 'BZMPOP', 'XREAD', 'XREADGROUP', 'WAIT', 'WAITAOF',
  'SUBSCRIBE', 'PSUBSCRIBE', 'SSUBSCRIBE', 'MONITOR']);

// ── Tokens ────────────────────────────────────────────────────────────────────

const HEX = /^[0-9a-fA-F]{2}$/;
const ESCAPES = { n: 0x0a, r: 0x0d, t: 0x09, b: 0x08, a: 0x07 };

/** The arguments of one line, as redis-cli splits them (sdssplitargs): bytes, never broken text. */
function tokenize(line) {
  const text = String(line ?? '');
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    while (index < text.length && /\s/.test(text[index])) index += 1;
    if (index >= text.length) break;
    const bytes = [];
    const push = value => { for (const byte of Buffer.from(value, 'utf8')) bytes.push(byte); };
    let quote = null;
    let done = false;
    while (!done) {
      const char = text[index];
      if (quote === '"') {
        if (char === undefined) throw invalid('A quote is not closed');
        if (char === '\\' && text[index + 1] === 'x' && HEX.test(text.slice(index + 2, index + 4))) {
          bytes.push(parseInt(text.slice(index + 2, index + 4), 16));
          index += 4;
        } else if (char === '\\' && index + 1 < text.length) {
          const next = text[index + 1];
          if (ESCAPES[next] !== undefined) bytes.push(ESCAPES[next]); else push(next);
          index += 2;
        } else if (char === '"') {
          index += 1;
          // As in redis-cli, a closing quote is followed by a space or the end.
          if (index < text.length && !/\s/.test(text[index])) throw invalid('A closing quote must be followed by a space');
          done = true;
        } else { push(char); index += 1; }
      } else if (quote === "'") {
        if (char === undefined) throw invalid('A quote is not closed');
        if (char === '\\' && text[index + 1] === "'") { push("'"); index += 2; }
        else if (char === "'") {
          index += 1;
          if (index < text.length && !/\s/.test(text[index])) throw invalid('A closing quote must be followed by a space');
          done = true;
        } else { push(char); index += 1; }
      } else if (char === undefined || /\s/.test(char)) {
        done = true;
      } else if (char === '"' || char === "'") {
        quote = char;
        index += 1;
      } else { push(char); index += 1; }
    }
    tokens.push(Buffer.from(bytes));
  }
  return tokens;
}

// ── What runs ─────────────────────────────────────────────────────────────────

const str = buffer => buffer.toString('utf8');
const integer = (buffer, what) => {
  const text = str(buffer);
  if (!/^-?\d{1,19}$/.test(text)) throw invalid(`${what} is a whole number`);
  return Number(text);
};

/**
 * Each command the editor runs: its arity (min, max with -1 for any) and how it runs. `keyed`
 * commands pass through unchanged to the key's master; the others are read in bounded steps.
 */
const COMMANDS = {
  PING: { min: 0, max: 1, kind: 'server' },
  INFO: { min: 0, max: 1, kind: 'info' },
  DBSIZE: { min: 0, max: 0, kind: 'server' },
  SELECT: { min: 1, max: 1, kind: 'select' },
  SCAN: { min: 1, max: 7, kind: 'scan' },
  TYPE: { min: 1, max: 1, kind: 'keyed' },
  TTL: { min: 1, max: 1, kind: 'keyed' },
  PTTL: { min: 1, max: 1, kind: 'keyed' },
  EXISTS: { min: 1, max: MAX_KEYS, kind: 'exists' },
  STRLEN: { min: 1, max: 1, kind: 'keyed' },
  GET: { min: 1, max: 1, kind: 'get' },
  MGET: { min: 1, max: MAX_KEYS, kind: 'mget' },
  GETRANGE: { min: 3, max: 3, kind: 'getrange' },
  HGET: { min: 2, max: 2, kind: 'hget' },
  HMGET: { min: 2, max: MAX_KEYS + 1, kind: 'hmget' },
  HGETALL: { min: 1, max: 1, kind: 'hgetall' },
  HLEN: { min: 1, max: 1, kind: 'keyed' },
  HSTRLEN: { min: 2, max: 2, kind: 'keyed' },
  HEXISTS: { min: 2, max: 2, kind: 'keyed' },
  HSCAN: { min: 2, max: 6, kind: 'collscan' },
  SMEMBERS: { min: 1, max: 1, kind: 'smembers' },
  SCARD: { min: 1, max: 1, kind: 'keyed' },
  SISMEMBER: { min: 2, max: 2, kind: 'keyed' },
  SSCAN: { min: 2, max: 6, kind: 'collscan' },
  ZRANGE: { min: 3, max: 5, kind: 'zrange' },
  ZCARD: { min: 1, max: 1, kind: 'keyed' },
  ZSCORE: { min: 2, max: 2, kind: 'keyed' },
  ZRANK: { min: 2, max: 2, kind: 'keyed' },
  ZSCAN: { min: 2, max: 6, kind: 'collscan' },
  LRANGE: { min: 3, max: 3, kind: 'lrange' },
  LLEN: { min: 1, max: 1, kind: 'keyed' },
  XRANGE: { min: 3, max: 5, kind: 'xrange' },
  XREVRANGE: { min: 3, max: 5, kind: 'xrange' },
  XLEN: { min: 1, max: 1, kind: 'keyed' },
  'OBJECT ENCODING': { min: 1, max: 1, kind: 'keyed' },
  'OBJECT FREQ': { min: 1, max: 1, kind: 'keyed' },
  'OBJECT IDLETIME': { min: 1, max: 1, kind: 'keyed' },
  'MEMORY USAGE': { min: 1, max: 3, kind: 'keyed' },
  'MEMORY STATS': { min: 0, max: 0, kind: 'server' },
  'SLOWLOG GET': { min: 0, max: 1, kind: 'slowlog' },
  'SLOWLOG LEN': { min: 0, max: 0, kind: 'server' },
  'CLIENT LIST': { min: 0, max: 0, kind: 'lines' },
  'CLIENT INFO': { min: 0, max: 0, kind: 'lines' },
  'LATENCY LATEST': { min: 0, max: 0, kind: 'server' },
  'CONFIG GET': { min: 1, max: 1, kind: 'config' },
  ROLE: { min: 0, max: 0, kind: 'server' },
  'CLUSTER INFO': { min: 0, max: 0, kind: 'lines' },
  'CLUSTER SLOTS': { min: 0, max: 0, kind: 'server' },
  'ACL WHOAMI': { min: 0, max: 0, kind: 'server' },
  'COMMAND COUNT': { min: 0, max: 0, kind: 'server' },
};
// The names completion offers, with their subcommands spelled out.
const COMMAND_NAMES = Object.keys(COMMANDS);

/** One command of the editor, checked against what it may run. */
function parseRedisCommand(text) {
  if (typeof text !== 'string' || !text.trim()) throw invalid('Write a command');
  if (text.length > MAX_LINE) throw invalid('The command is too long');
  const lines = text.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#'));
  if (!lines.length) throw invalid('Write a command');
  if (lines.length > 1) throw invalid('One command per run: Run all runs each line in turn');
  const tokens = tokenize(lines[0]);
  if (!tokens.length) throw invalid('Write a command');
  const head = str(tokens[0]).toUpperCase();
  const rest = tokens.slice(1);
  const name = commandName(head, rest.map(token => str(token)));
  if (NEVER.has(name) || NEVER.has(head)) throw invalid(`KUA never runs ${name}`);
  if (BLOCKING.has(head)) throw invalid(`${head} waits for data: the editor runs commands that answer at once`);
  if (WRITES.has(head)) throw invalid(`The Redis editor only reads: ${head} changes data. Change keys from the key viewer`);
  const spec = COMMANDS[name];
  if (!spec) throw invalid(`The Redis editor does not run ${name}`);
  const args = name.includes(' ') ? rest.slice(1) : rest;
  if (args.length < spec.min || (spec.max >= 0 && args.length > spec.max)) throw invalid(`Wrong number of arguments for ${name}`);
  return { name, args, spec };
}

// ── Replies as tables ─────────────────────────────────────────────────────────

/** Text when it is UTF-8 without control characters; otherwise redis-cli's quoted "\xNN" form. */
function shown(value, limit = MAX_ITEM_BYTES) {
  if (value === null || value === undefined) return { text: null, cut: false };
  if (typeof value === 'number') return { text: value, cut: false };
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(String(value));
  const decoded = decode(bytes, limit);
  if (!decoded.encoding) return { text: decoded.value, cut: Boolean(decoded.cut) };
  let out = '';
  for (const byte of bytes.subarray(0, limit)) {
    out += byte >= 0x20 && byte < 0x7f && byte !== 0x22 && byte !== 0x5c ? String.fromCharCode(byte) : `\\x${byte.toString(16).padStart(2, '0')}`;
  }
  return { text: `"${out}"`, cut: Boolean(decoded.cut) };
}

/** Plain JSON of a nested reply, bytes as text. */
const plain = reply => (Array.isArray(reply) ? reply.map(plain) : Buffer.isBuffer(reply) ? shown(reply).text : reply);

function table(columns, rows, extra = {}) {
  let cut = Boolean(extra.cut);
  const cells = rows.map(row => row.map(cell => {
    const value = shown(cell);
    if (value.cut) cut = true;
    return value.text;
  }));
  const { cut: _, ...rest } = extra;
  return { columns: columns.map(name => ({ name })), rows: cells, ...rest, ...(cut && !rest.truncated ? { truncated: 'bytes' } : {}) };
}

/** Any reply: a scalar is one row, a flat list one row per item, a nested list one row per item as JSON. */
function replyTable(reply) {
  if (reply === null || reply === undefined) return table(['value'], [[null]], { reply: 'nil' });
  if (typeof reply === 'number') return table(['value'], [[reply]], { reply: 'integer' });
  if (!Array.isArray(reply)) return table(['value'], [[reply]], { reply: 'string' });
  if (reply.every(item => !Array.isArray(item))) return table(['value'], reply.map(item => [item]), { reply: 'array' });
  return table(['value'], reply.map(item => [Array.isArray(item) ? JSON.stringify(plain(item)) : item]), { reply: 'array' });
}

const pairs = list => {
  const out = [];
  for (let index = 0; index + 1 < list.length; index += 2) out.push([list[index], list[index + 1]]);
  return out;
};

// The settings CONFIG GET must never show, even to the person: passwords and keys.
const SECRET_SETTING = /pass|auth|secret|token|(^|-)key(-|$)/i;

// ── Running ───────────────────────────────────────────────────────────────────

/** [start, stop] of an index range, cut to `rows` items of a collection of `length`. */
function cutRange(start, stop, length, rows) {
  const from = start < 0 ? Math.max(0, length + start) : start;
  const to = Math.min(length - 1, stop < 0 ? length + stop : stop);
  if (from > to) return { from, to: from - 1, cut: false };
  const last = Math.min(to, from + rows - 1);
  return { from, to: last, cut: last < to };
}

/** SCAN-style options after the cursor: MATCH and TYPE kept, COUNT at most MAX_SCAN_COUNT. */
function scanOptions(args, { type = false } = {}) {
  const out = [];
  for (let index = 0; index < args.length; index += 2) {
    const option = str(args[index]).toUpperCase();
    const value = args[index + 1];
    if (value === undefined || !['MATCH', 'COUNT', ...(type ? ['TYPE'] : [])].includes(option)) throw invalid(`SCAN takes MATCH, COUNT${type ? ' and TYPE' : ''}`);
    out.push(option, option === 'COUNT' ? String(Math.min(MAX_SCAN_COUNT, Math.max(1, integer(value, 'COUNT')))) : value);
  }
  return out;
}

async function run(parsed, ctx) {
  const { name, args, spec } = parsed;
  const { onKey, onServer, rows, cluster } = ctx;
  const key = args[0];

  switch (spec.kind) {
    case 'server':
      return replyTable(await onServer(call => call(...name.split(' '), ...args)));
    case 'lines': {
      const text = String(await onServer(call => call(...name.split(' '))));
      return table(['line'], text.split(/\r?\n/).filter(Boolean).map(line => [line]), { reply: 'string' });
    }
    case 'info': {
      const text = String(await onServer(call => call('INFO', ...args.map(str))));
      const out = [];
      let section = '';
      for (const line of text.split(/\r?\n/)) {
        if (line.startsWith('# ')) section = line.slice(2).trim();
        else if (line.includes(':')) { const at = line.indexOf(':'); out.push([section, line.slice(0, at), line.slice(at + 1)]); }
      }
      return table(['section', 'field', 'value'], out, { reply: 'info' });
    }
    case 'config': {
      const reply = await onServer(call => call('CONFIG', 'GET', str(args[0])));
      return table(['setting', 'value'], pairs(reply).map(([setting, value]) => [setting, SECRET_SETTING.test(setting) && value ? '[hidden]' : value]), { reply: 'map' });
    }
    case 'slowlog': {
      const count = args.length ? Math.min(MAX_SLOWLOG, Math.max(0, integer(args[0], 'The count'))) : 10;
      const entries = await onServer(call => call('SLOWLOG', 'GET', count));
      return table(['id', 'at', 'microseconds', 'command', 'client'], entries.map(([id, at, micros, command, client]) => [id, new Date(Number(at) * 1000).toISOString(), micros, (command || []).map(part => shown(part, 256).text).join(' '), client || null]), { reply: 'array' });
    }
    case 'keyed':
      return replyTable(await onKey(key, (_call, callBuffer) => callBuffer(...name.split(' '), key, ...args.slice(1))));
    case 'exists': {
      if (cluster && args.length > MAX_CLUSTER_KEYS) throw invalid(`In a cluster EXISTS takes at most ${MAX_CLUSTER_KEYS} keys`);
      let total = 0;
      if (cluster) for (const one of args) total += Number(await onKey(one, call => call('EXISTS', one)));
      else total = Number(await onKey(key, (_call, callBuffer) => callBuffer('EXISTS', ...args)));
      return table(['value'], [[total]], { reply: 'integer' });
    }
    case 'get':
    case 'mget': {
      if (cluster && args.length > MAX_CLUSTER_KEYS) throw invalid(`In a cluster MGET takes at most ${MAX_CLUSTER_KEYS} keys`);
      const budget = spec.kind === 'get' ? MAX_STRING_BYTES : Math.max(MAX_ITEM_BYTES, Math.floor(MAX_STRING_BYTES / args.length));
      const readOne = async (call, callBuffer, one) => {
        const type = String(await call('TYPE', one));
        if (type !== 'string') {
          if (spec.kind === 'get' && type !== 'none') throw Object.assign(new Error(`WRONGTYPE The key holds a ${type}, not a string`), { kind: 'query_failed', safe: true, serverMessage: `The key holds a ${type}, not a string` });
          return { value: null, length: null };
        }
        const length = Number(await call('STRLEN', one));
        const value = length ? await callBuffer('GETRANGE', one, 0, budget - 1) : Buffer.alloc(0);
        return { value, length };
      };
      const values = [];
      if (cluster) for (const one of args) values.push(await onKey(one, (call, callBuffer) => readOne(call, callBuffer, one)));
      else values.push(...await onKey(key, async (call, callBuffer) => { const out = []; for (const one of args) out.push(await readOne(call, callBuffer, one)); return out; }));
      const cut = values.some(item => item.length > budget);
      if (spec.kind === 'get') {
        const [{ value, length }] = values;
        return table(['value'], [[value]], { reply: value === null ? 'nil' : 'string', ...(length !== null ? { bytes: length } : {}), ...(cut ? { truncated: 'bytes' } : {}) });
      }
      return table(['key', 'value'], args.map((one, index) => [one, values[index].value]), { reply: 'array', ...(cut ? { truncated: 'bytes' } : {}) });
    }
    case 'getrange': {
      const start = integer(args[1], 'The start');
      const end = integer(args[2], 'The end');
      return onKey(key, async (call, callBuffer) => {
        const length = Number(await call('STRLEN', key));
        const range = cutRange(start, end, length, MAX_STRING_BYTES);
        const value = range.to < range.from ? Buffer.alloc(0) : await callBuffer('GETRANGE', key, range.from, range.to);
        return table(['value'], [[value]], { reply: 'string', ...(range.cut ? { truncated: 'bytes' } : {}) });
      });
    }
    case 'hget':
    case 'hmget': {
      const fields = args.slice(1);
      return onKey(key, async (call, callBuffer) => {
        let total = 0;
        for (const field of fields) total += Number(await callBuffer('HSTRLEN', key, field));
        if (total > MAX_STRING_BYTES) throw invalid(`These fields hold ${total} bytes: the editor reads at most ${MAX_STRING_BYTES}. Read the key in the key viewer`);
        const reply = await callBuffer(spec.kind === 'hget' ? 'HGET' : 'HMGET', key, ...fields);
        if (spec.kind === 'hget') return replyTable(reply);
        return table(['field', 'value'], fields.map((field, index) => [field, reply[index]]), { reply: 'array' });
      });
    }
    case 'hgetall':
    case 'smembers': {
      const hash = spec.kind === 'hgetall';
      return onKey(key, async (call, callBuffer) => {
        const length = Number(await call(hash ? 'HLEN' : 'SCARD', key));
        const entries = [];
        let cursor = '0';
        let calls = 0;
        do {
          const [next, batch] = await callBuffer(hash ? 'HSCAN' : 'SSCAN', key, cursor, 'COUNT', Math.min(rows, 250));
          cursor = String(next);
          calls += 1;
          entries.push(...(hash ? pairs(batch) : batch.map(member => [member])));
        } while (cursor !== '0' && entries.length < rows && calls < MAX_SCAN_CALLS);
        // SCAN's COUNT is a hint: one call may answer more than asked, so the rows are cut here too.
        const kept = entries.slice(0, rows);
        const cut = kept.length < length;
        return table(hash ? ['field', 'value'] : ['member'], kept, { reply: hash ? 'map' : 'set', length, ...(cut ? { truncated: 'rows' } : {}) });
      });
    }
    case 'collscan': {
      const command = name;
      const cursor = str(args[1]);
      if (!/^\d{1,20}$/.test(cursor)) throw invalid('The cursor is a number: 0 to start');
      const options = scanOptions(args.slice(2));
      return onKey(key, async (_call, callBuffer) => {
        const [next, batch] = await callBuffer(command, key, cursor, ...options);
        const columns = command === 'SSCAN' ? ['member'] : command === 'HSCAN' ? ['field', 'value'] : ['member', 'score'];
        return table(columns, command === 'SSCAN' ? batch.map(member => [member]) : pairs(batch), { reply: 'scan', cursor: String(next) });
      });
    }
    case 'scan': {
      const options = scanOptions(args.slice(1), { type: true });
      if (!options.includes('COUNT')) options.push('COUNT', String(Math.min(MAX_SCAN_COUNT, Math.max(rows, 10))));
      const keysTable = (next, keys) => table(['key'], keys.map(one => [one]), { reply: 'scan', cursor: next });
      if (!cluster) {
        const cursor = str(args[0]);
        if (!/^\d{1,20}$/.test(cursor)) throw invalid('The cursor is a number: 0 to start');
        const [next, keys] = await onServer((_call, callBuffer) => callBuffer('SCAN', cursor, ...options));
        return keysTable(String(next), keys);
      }
      // A cluster: one SCAN call on one master; its cursor says which master comes next.
      const position = clusterCursor(str(args[0]));
      const masters = await cluster.topology();
      if (position.index >= masters.length) throw invalid('This cursor does not belong to this cluster');
      const [next, keys] = await cluster.nodeSession(masters[position.index], (_call, _server, callBuffer) => callBuffer('SCAN', position.cursor, ...options));
      const done = String(next) === '0';
      const cursor = done ? (position.index + 1 < masters.length ? `${position.index + 1}-0` : '0') : `${position.index}-${next}`;
      return { ...keysTable(cursor, keys), node: `${masters[position.index].host}:${masters[position.index].port}` };
    }
    case 'zrange': {
      const start = integer(args[1], 'The start');
      const stop = integer(args[2], 'The stop');
      const flags = args.slice(3).map(flag => str(flag).toUpperCase());
      if (flags.some(flag => !['WITHSCORES', 'REV'].includes(flag)) || new Set(flags).size !== flags.length) throw invalid('ZRANGE runs by index here, with WITHSCORES and REV: BYSCORE, BYLEX and LIMIT are not read');
      const scores = flags.includes('WITHSCORES');
      return onKey(key, async (call, callBuffer) => {
        const length = Number(await call('ZCARD', key));
        const range = cutRange(start, stop, length, rows);
        const reply = range.to < range.from ? [] : await callBuffer('ZRANGE', key, range.from, range.to, ...flags);
        return table(scores ? ['member', 'score'] : ['member'], scores ? pairs(reply) : reply.map(member => [member]), { reply: 'array', length, ...(range.cut ? { truncated: 'rows' } : {}) });
      });
    }
    case 'lrange': {
      const start = integer(args[1], 'The start');
      const stop = integer(args[2], 'The stop');
      return onKey(key, async (call, callBuffer) => {
        const length = Number(await call('LLEN', key));
        const range = cutRange(start, stop, length, rows);
        const reply = range.to < range.from ? [] : await callBuffer('LRANGE', key, range.from, range.to);
        return table(['index', 'value'], reply.map((value, index) => [range.from + index, value]), { reply: 'array', length, ...(range.cut ? { truncated: 'rows' } : {}) });
      });
    }
    case 'xrange': {
      const rest = args.slice(3);
      let count = rows;
      if (rest.length) {
        if (rest.length !== 2 || str(rest[0]).toUpperCase() !== 'COUNT') throw invalid(`${name} takes COUNT after the range`);
        count = Math.min(rows, Math.max(1, integer(rest[1], 'COUNT')));
      }
      return onKey(key, async (_call, callBuffer) => {
        const reply = await callBuffer(name, key, args[1], args[2], 'COUNT', count + 1);
        const cut = reply.length > count;
        return table(['id', 'fields'], reply.slice(0, count).map(([id, fields]) => [id, JSON.stringify(Object.fromEntries(pairs(fields).map(([field, value]) => [shown(field, 1024).text, shown(value, 4096).text])))]), { reply: 'stream', ...(cut ? { truncated: 'rows' } : {}) });
      });
    }
    default:
      throw invalid(`The Redis editor does not run ${name}`);
  }
}

/** "db3" → 3; an empty schema keeps the connection's own database. */
function databaseOf(schema) {
  if (schema === undefined || schema === null || schema === '') return null;
  const match = /^db(\d{1,5})$/.exec(String(schema));
  if (!match) throw Object.assign(new Error('Choose a database: db0, db1…'), { kind: 'invalid_request' });
  return Number(match[1]);
}

/** Runs one command; answers { statement, reply, columns, rows, rowCount, truncated, elapsedMs, … }. */
async function runRedisConsole(session, { sql, schema, limit } = {}, { now = Date.now } = {}) {
  const parsed = parseRedisCommand(sql);
  const rows = Math.min(MAX_ROWS, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : DEFAULT_ROWS));
  const cluster = session.cluster || null;
  let db = databaseOf(schema);
  if (cluster && db) throw Object.assign(new Error('Redis Cluster has database 0 only'), { kind: 'invalid_request' });
  if (cluster) db = null;

  // SELECT n: the tab moves to that database, checked by selecting it; nothing else runs.
  if (parsed.name === 'SELECT') {
    const target = integer(parsed.args[0], 'The database');
    if (cluster && target !== 0) throw invalid('Redis Cluster has database 0 only');
    const started = now();
    await session(call => (cluster ? null : call('SELECT', target)));
    return { statement: 'select', database: `db${target}`, columns: [], rows: [], rowCount: 0, truncated: false, limit: rows, elapsedMs: now() - started };
  }

  const inDb = fn => async (call, server, callBuffer) => {
    if (db !== null) await call('SELECT', db);
    return fn(call, callBuffer, server);
  };
  const ctx = {
    rows,
    cluster,
    onServer: fn => session(inDb(fn)),
    onKey: (key, fn) => session(inDb(fn), { key: key.toString('utf8') }),
  };
  const started = now();
  const answer = await run(parsed, ctx);
  const elapsedMs = now() - started;
  // A SCAN page is shown whole: its cursor is already past every key in it, so a row cut here would
  // never appear on the next page. COUNT (at most MAX_SCAN_COUNT) bounds what the server sends.
  const cutRows = answer.reply !== 'scan' && answer.rows.length > rows;
  return {
    statement: parsed.name,
    ...answer,
    rows: cutRows ? answer.rows.slice(0, rows) : answer.rows,
    rowCount: cutRows ? rows : answer.rows.length,
    truncated: cutRows ? 'rows' : answer.truncated || false,
    limit: rows,
    elapsedMs,
    ...(db !== null ? { database: `db${db}` } : {}),
  };
}

module.exports = { COMMAND_NAMES, MAX_ROWS, cutRange, parseRedisCommand, runRedisConsole, tokenize };
