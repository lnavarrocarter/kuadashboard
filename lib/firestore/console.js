'use strict';
/**
 * lib/firestore/console.js
 * The person's Firestore editor in the database workspace (#626): one chained read in the style of
 * the Firestore SDKs, parsed by KUA and never evaluated.
 *
 *   collection("orders").where("status", "==", "open").orderBy("created", "desc").limit(50)
 *   collectionGroup("notes").where("tags", "array-contains", "red")
 *   doc("users/u1")             collection("users").doc("u1").collection("notes")
 *   collection("orders").where("total", ">", 10).count()
 *
 * A leading `db.` is accepted, and so is a trailing `.get()`. Values are JSON (strings in single
 * or double quotes, numbers, true, false, null, [lists] and {maps}), plus {"$timestamp": "ISO"}.
 * The parser knows reads only: set, add, update, delete and the like are refused with the reason,
 * before Firestore is called.
 *
 * It builds the input of lib/firestore/documents.js (readDocuments) and runs it with the
 * connection's documentSession, so the query, the cursor of the next page and the billed reads are
 * the agents' level-2 ones; the person sees values unmasked, as in the other consoles. Each answer
 * carries its reads and their price (free on the emulator). A query that needs a composite index
 * Firestore does not have answers the link Firestore gives to create it; KUA never creates one.
 */

const { costOf } = require('./client');
const { readDocuments } = require('./documents');

const MAX_ROWS = 500;
const DEFAULT_ROWS = 100;
const MAX_TEXT = 20000;
const MAX_LIMIT = 2147483647; // Firestore's limit is a 32-bit integer
const MAX_CELL = 2000;
const MAX_COLUMNS = 100;

const OPERATORS = new Set(['==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains', 'array-contains-any']);
// Calls of the SDKs that change data or listen: refused with the reason, never a guess.
const WRITES = new Set(['set', 'add', 'update', 'delete', 'create', 'batch', 'commit', 'runTransaction', 'recursiveDelete', 'bulkWriter', 'onSnapshot', 'listDocuments', 'listCollections']);
// Index creation links as Firestore gives them; nothing else is answered as a link.
const INDEX_URL = /^https:\/\/console\.(?:firebase|cloud)\.google\.com\/[\w\-./?=&%#:@+~,;]+$/;

const refuse = message => Object.assign(new Error(message), { kind: 'invalid_query' });

// ── Tokens ─────────────────────────────────────────────────────────────────────

function lex(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) { index += 1; continue; }
    if (char === '/' && text[index + 1] === '/') { while (index < text.length && text[index] !== '\n') index += 1; continue; }
    if (char === '/' && text[index + 1] === '*') {
      const end = text.indexOf('*/', index + 2);
      if (end < 0) throw refuse('A /* comment is not closed');
      index = end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      let value = '';
      let at = index + 1;
      for (; at < text.length && text[at] !== char; at += 1) {
        if (text[at] === '\\') {
          const next = text[at + 1];
          if (next === undefined) break;
          const map = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', '\\': '\\', '"': '"', "'": "'", '/': '/' };
          if (next === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(at + 2, at + 6))) { value += String.fromCharCode(parseInt(text.slice(at + 2, at + 6), 16)); at += 5; continue; }
          if (!(next in map)) throw refuse(`\\${next} is not an escape a string takes`);
          value += map[next];
          at += 1;
          continue;
        }
        value += text[at];
      }
      if (at >= text.length) throw refuse('A string is not closed');
      tokens.push({ type: 'string', value, start: index });
      index = at + 1;
      continue;
    }
    const number = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/.exec(text.slice(index));
    if (number && (/\d|\./.test(char) || (char === '-' && /[\d.]/.test(text[index + 1] || '')))) {
      tokens.push({ type: 'number', value: Number(number[0]), raw: number[0], start: index });
      index += number[0].length;
      continue;
    }
    const word = /^[A-Za-z_$][\w$]*/.exec(text.slice(index));
    if (word) { tokens.push({ type: 'word', value: word[0], start: index }); index += word[0].length; continue; }
    if ('.(),[]{}:;'.includes(char)) { tokens.push({ type: 'punct', value: char, start: index }); index += 1; continue; }
    throw refuse(`"${char}" is not part of a Firestore read`);
  }
  return tokens;
}

// ── Values ─────────────────────────────────────────────────────────────────────

function parser(tokens) {
  let at = 0;
  const peek = (offset = 0) => tokens[at + offset];
  const next = () => tokens[at++];
  const is = (value, offset = 0) => peek(offset)?.type === 'punct' && peek(offset).value === value;
  const expect = (value, what) => {
    if (!is(value)) throw refuse(`${what}: expected "${value}"${peek() ? ` before "${String(peek().raw ?? peek().value).slice(0, 40)}"` : ' at the end'}`);
    return next();
  };

  function value(depth = 0) {
    if (depth > 20) throw refuse('A value nests too deep');
    const token = next();
    if (!token) throw refuse('A value is missing');
    if (token.type === 'string') return token.value;
    if (token.type === 'number') {
      if (!Number.isFinite(token.value)) throw refuse('Numbers must be finite');
      if (Number.isInteger(token.value) && !Number.isSafeInteger(token.value)) throw refuse(`${token.raw} is beyond the integers JavaScript keeps exact`);
      return token.value;
    }
    if (token.type === 'word') {
      if (token.value === 'true') return true;
      if (token.value === 'false') return false;
      if (token.value === 'null') return null;
      throw refuse(`${token.value} is not a value: quote text, as in "${token.value}"`);
    }
    if (token.value === '[') {
      const list = [];
      while (!is(']')) {
        list.push(value(depth + 1));
        if (!is(']')) expect(',', 'A list');
      }
      next();
      return list;
    }
    if (token.value === '{') {
      const map = {};
      while (!is('}')) {
        const key = next();
        if (!key || !['string', 'word'].includes(key.type)) throw refuse('A map key is a name or a quoted string');
        expect(':', 'A map');
        if (key.value === '__proto__' || key.value === 'constructor' || key.value === 'prototype') throw refuse(`${key.value} is not a field name KUA sends`);
        map[key.value] = value(depth + 1);
        if (!is('}')) expect(',', 'A map');
      }
      next();
      return map;
    }
    throw refuse(`"${token.value}" is not a value`);
  }

  function args(name) {
    expect('(', `${name}()`);
    const list = [];
    while (!is(')')) {
      list.push(value());
      if (!is(')')) expect(',', `${name}()`);
    }
    next();
    return list;
  }

  return { peek, next, is, expect, args, done: () => at >= tokens.length };
}

const text = (value, what) => {
  if (typeof value !== 'string' || !value) throw refuse(`${what} takes a string`);
  return value;
};

// ── The statement ──────────────────────────────────────────────────────────────

/**
 * One chained read as { statement: 'find' | 'get' | 'count', input } where input is what
 * lib/firestore/documents.js readDocuments takes.
 */
function parseFirestore(source) {
  const raw = String(source ?? '');
  if (raw.length > MAX_TEXT) throw refuse(`A Firestore read is at most ${MAX_TEXT} characters`);
  const tokens = lex(raw);
  while (tokens.length && tokens.at(-1).type === 'punct' && tokens.at(-1).value === ';') tokens.pop();
  if (!tokens.length) throw refuse('Write a read, such as collection("orders").limit(20)');
  if (tokens.some(token => token.type === 'punct' && token.value === ';')) throw refuse('One read per run: run the others one by one');
  const p = parser(tokens);
  if (p.peek()?.type === 'word' && p.peek().value === 'db' && p.is('.', 1)) { p.next(); p.next(); }

  const methods = [];
  for (;;) {
    const name = p.next();
    if (!name || name.type !== 'word') throw refuse('Start with collection("…"), collectionGroup("…") or doc("…")');
    if (!methods.length && !['collection', 'collectionGroup', 'doc'].includes(name.value)) throw refuse('Start with collection("…"), collectionGroup("…") or doc("…")');
    if (WRITES.has(name.value)) throw refuse(`The Firestore editor only reads: ${name.value}() would change data or listen to it. Changes go through the document viewer or an agent's request that a person approves.`);
    methods.push({ name: name.value, args: p.args(name.value) });
    if (p.done()) break;
    p.expect('.', `After ${name.value}()`);
  }

  let path = null;
  let kind = null;
  let group = false;
  const query = { where: [], orderBy: [] };
  let statement = null;
  let limit = null;
  let select = null;
  for (const [position, { name, args }] of methods.entries()) {
    const arity = (min, max = min) => {
      if (args.length < min || args.length > max) throw refuse(`${name}() takes ${min === max ? min : `${min} to ${max}`} argument${max === 1 ? '' : 's'}`);
    };
    // get() ends the read (as in the SDKs) and changes nothing; count() may only be followed by it.
    if (name === 'get') {
      arity(0);
      if (position !== methods.length - 1) throw refuse('get() ends the read');
      if (!kind) throw refuse('Start with collection("…"), collectionGroup("…") or doc("…")');
      continue;
    }
    if (statement === 'count') throw refuse(`${name}() cannot come after count()`);
    if (name === 'collection' || name === 'collectionGroup' || name === 'doc') {
      arity(1);
      const segment = text(args[0], `${name}()`);
      if (query.where.length || query.orderBy.length || limit !== null || select) throw refuse(`${name}() comes before where, orderBy, limit and select`);
      if (name === 'collectionGroup') {
        if (position !== 0) throw refuse('collectionGroup() starts the read');
        if (segment.includes('/')) throw refuse('collectionGroup() takes a collection id, not a path');
        path = segment; kind = 'collection'; group = true;
        continue;
      }
      if (group) throw refuse(`${name}() cannot follow collectionGroup()`);
      if (name === 'collection' && kind === 'collection') throw refuse('collection() follows a document: collection("users").doc("u1").collection("notes")');
      if (name === 'doc' && kind === 'document') throw refuse('doc() follows a collection');
      path = path ? `${path}/${segment}` : segment;
      kind = name === 'doc' ? 'document' : 'collection';
      continue;
    }
    if (!kind) throw refuse('Start with collection("…"), collectionGroup("…") or doc("…")');
    if (kind === 'document') throw refuse(`${name}() reads a collection; doc() reads one document (add .collection("…") to read a subcollection)`);
    if (name === 'where') {
      arity(3);
      const op = text(args[1], 'where() operator');
      if (!OPERATORS.has(op)) throw refuse(`${op} is not a Firestore operator: ${[...OPERATORS].join(', ')}`);
      query.where.push({ field: text(args[0], 'where() field'), op, value: args[2] });
    } else if (name === 'orderBy') {
      arity(1, 2);
      const direction = args[1] === undefined ? 'asc' : String(args[1]).toLowerCase();
      if (!['asc', 'desc'].includes(direction)) throw refuse('orderBy() takes "asc" or "desc"');
      query.orderBy.push({ field: text(args[0], 'orderBy() field'), direction });
    } else if (name === 'limit') {
      arity(1);
      if (!Number.isInteger(args[0]) || args[0] < 1 || args[0] > MAX_LIMIT) throw refuse(`limit() takes a whole number from 1 to ${MAX_LIMIT}`);
      limit = args[0];
    } else if (name === 'select') {
      if (!args.length) throw refuse('select() takes field names');
      select = args.map(field => text(field, 'select()'));
    } else if (name === 'count') {
      arity(0);
      statement = 'count';
    } else {
      throw refuse(`${name}() is not a read the Firestore editor knows: collection, collectionGroup, doc, where, orderBy, limit, select, count, get`);
    }
  }
  if (!kind) throw refuse('Start with collection("…"), collectionGroup("…") or doc("…")');
  if (kind === 'document') return { statement: 'get', path, input: { operation: 'get', path, ...(select ? { select } : {}) } };
  const input = {
    collection: path,
    ...(group ? { group: true } : {}),
    ...(query.where.length ? { where: query.where } : {}),
    ...(query.orderBy.length ? { orderBy: query.orderBy } : {}),
  };
  if (statement === 'count') return { statement: 'count', collection: path, group, ...(limit !== null ? { limit } : {}), input: { ...input, operation: 'count' } };
  return { statement: 'find', collection: path, group, limit, input: { ...input, operation: 'query', ...(select ? { select } : {}) } };
}

// ── Answers ────────────────────────────────────────────────────────────────────

function cellOf(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object') {
    const shown = JSON.stringify(value);
    return shown.length > MAX_CELL ? `${shown.slice(0, MAX_CELL)}… [${shown.length} characters]` : shown;
  }
  return value;
}

function tableOf(documents) {
  const names = [];
  for (const doc of documents) for (const name of Object.keys(doc.fields)) if (!names.includes(name) && names.length < MAX_COLUMNS) names.push(name);
  return {
    columns: [{ name: '__id__' }, ...names.map(name => ({ name }))],
    rows: documents.map(doc => [doc.id, ...names.map(name => cellOf(doc.fields[name]))]),
  };
}

/** Google's link to create the missing composite index, when the error carries one. */
function indexLinkOf(error) {
  const url = error?.indexUrl;
  return typeof url === 'string' && INDEX_URL.test(url) ? url : null;
}

/**
 * Runs one read. session is the connection's documentSession (lib/firestore/client.js); the body
 * is the editor's: { sql, limit, cursor }.
 */
async function runFirestoreConsole(session, { sql, limit, cursor } = {}, { now = Date.now } = {}) {
  const parsed = parseFirestore(sql);
  const rows = Math.min(MAX_ROWS, Math.max(1, Number.isInteger(Number(limit)) && Number(limit) > 0 ? Number(limit) : DEFAULT_ROWS));
  const wanted = parsed.statement === 'find' ? Math.min(rows, parsed.limit || rows) : null;
  if (cursor !== undefined && cursor !== null && (typeof cursor !== 'string' || !cursor || parsed.statement !== 'find')) throw Object.assign(new Error('cursor continues a query KUA answered'), { kind: 'invalid_request' });
  let emulator = false;
  const watched = fn => session((call, server) => { emulator = Boolean(server?.emulator); return fn(call, server); });
  const input = { ...parsed.input, ...(wanted ? { limit: wanted } : {}), ...(cursor ? { cursor } : {}) };
  const started = now();
  const base = { statement: parsed.statement, ...(parsed.path ? { path: parsed.path } : { collection: parsed.collection, group: parsed.group }) };
  let answer;
  try {
    answer = await readDocuments(watched, input, { mask: false, maxDocuments: MAX_ROWS, countLimit: parsed.statement === 'count' ? parsed.limit ?? null : null });
  } catch (error) {
    const link = indexLinkOf(error);
    if (link) {
      // Firestore refused before reading anything; it bills nothing for a refused query.
      return { ...base, needsIndex: link, columns: [], rows: [], documents: [], rowCount: 0, truncated: false, limit: wanted || rows, elapsedMs: now() - started, cost: { reads: 0, usd: 0, billing: emulator ? 'emulator' : 'on-demand' } };
    }
    // Firestore's own reason for a query it refuses (two range fields, an in with a not-in…) is the
    // person's to read: it names fields, not document values.
    if (['invalid_argument', 'conflict'].includes(error.kind)) throw Object.defineProperty(Object.assign(new Error('Firestore refused the query'), { kind: 'invalid_query' }), 'serverMessage', { value: error.message, enumerable: false });
    throw error;
  }
  const elapsedMs = now() - started;
  const cost = emulator ? { reads: answer.cost.reads, usd: 0, billing: 'emulator' } : { ...costOf(answer.cost.reads), billing: 'on-demand' };
  if (parsed.statement === 'count') {
    return { ...base, columns: [{ name: 'count' }], rows: [[answer.count]], documents: [{ count: answer.count }], rowCount: 1, truncated: false, limit: rows, elapsedMs, cost };
  }
  const documents = answer.documents || [];
  const { columns, rows: cells } = tableOf(documents);
  return {
    ...base,
    columns,
    rows: cells,
    documents: documents.map(doc => ({ __path__: doc.path, ...doc.fields })),
    rowCount: documents.length,
    truncated: answer.cut ? 'bytes' : answer.cursor ? 'rows' : false,
    cursor: answer.cursor || null,
    limit: wanted || rows,
    elapsedMs,
    cost,
  };
}

module.exports = { DEFAULT_ROWS, MAX_ROWS, OPERATORS, indexLinkOf, lex, parseFirestore, runFirestoreConsole };
