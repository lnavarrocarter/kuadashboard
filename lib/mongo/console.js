'use strict';
/**
 * lib/mongo/console.js
 * The person's query editor for MongoDB, Atlas and DocumentDB (#623, epic #628): one statement in
 * the syntax of mongosh, parsed here and never evaluated. No JavaScript runs, in KUA or on the
 * server: the text becomes a find, an aggregation, a count or a listing, built from literal
 * values only.
 *
 *   show dbs | show collections | use <db>
 *   db.<collection>.find(filter?, projection?).sort({}).skip(n).limit(n).hint().collation().explain()
 *   db.<collection>.findOne(filter?, projection?)
 *   db.<collection>.aggregate([stages], { hint?, collation? }).explain()
 *   db.<collection>.countDocuments(filter?) | estimatedDocumentCount() | distinct(field, filter?)
 *   db.getCollection('name').… | db['name'].… | db.getCollectionNames() | db.stats()
 *
 * Values are relaxed mongosh literals: unquoted keys, single or double quotes, trailing commas,
 * comments, /regex/flags, ObjectId(), ISODate(), new Date(), NumberLong(), NumberInt(),
 * NumberDecimal(), UUID(), BinData(), Timestamp(), MinKey() and MaxKey().
 *
 * What the editor refuses before anything reaches the server: every method that writes (insert,
 * update, delete, replace, drop, indexes, bulkWrite…), the stages $out and $merge, and the
 * JavaScript operators $where, $function and $accumulator (lib/mongo/client.js checks them again).
 * A person may read across collections ($lookup, $graphLookup, $unionWith); agents may not
 * (lib/mongo/documents.js). Every read runs with maxTimeMS and stops after the rows asked for.
 */

const { BSON } = require('mongodb');
const { databaseName } = require('./reads');

const { EJSON, ObjectId, Long, Int32, Double, Decimal128, Binary, UUID, Timestamp, MinKey, MaxKey, BSONRegExp } = BSON;

const DEFAULT_ROWS = 100;
const MAX_ROWS = 500;
const MAX_TEXT = 64 * 1024;
const MAX_DEPTH = 64;
const MAX_STAGES = 40;
const MAX_BYTES = 512 * 1024;
const MAX_COLUMNS = 200;
const MAX_CELL = 4000;

// The stages the editor runs: reads, inside the collection or from others it may read.
const CONSOLE_STAGES = new Set([
  '$match', '$project', '$addFields', '$set', '$unset', '$sort', '$limit', '$skip', '$group', '$count', '$unwind',
  '$sortByCount', '$bucket', '$bucketAuto', '$sample', '$replaceRoot', '$replaceWith', '$facet', '$lookup',
  '$graphLookup', '$unionWith', '$setWindowFields', '$densify', '$fill', '$geoNear', '$redact',
  '$collStats', '$indexStats', '$planCacheStats',
]);
// Never, anywhere in what the editor sends: they write or run JavaScript.
const CONSOLE_NEVER = new Set(['$out', '$merge', '$where', '$function', '$accumulator']);
const WRITE_METHODS = new Set([
  'insert', 'insertOne', 'insertMany', 'update', 'updateOne', 'updateMany', 'replaceOne', 'remove', 'deleteOne', 'deleteMany',
  'findOneAndUpdate', 'findOneAndReplace', 'findOneAndDelete', 'findAndModify', 'bulkWrite', 'save', 'drop', 'renameCollection',
  'createIndex', 'createIndexes', 'ensureIndex', 'dropIndex', 'dropIndexes', 'hideIndex', 'unhideIndex', 'reIndex',
  'createSearchIndex', 'createSearchIndexes', 'dropSearchIndex', 'updateSearchIndex', 'mapReduce', 'compactStructuredEncryptionData',
]);
const DB_WRITE_METHODS = new Set(['dropDatabase', 'createCollection', 'createView', 'runCommand', 'adminCommand', 'eval', 'shutdownServer', 'createUser', 'dropUser', 'grantRolesToUser', 'setProfilingLevel', 'fsyncLock']);

const refuse = message => Object.assign(new Error(message), { kind: 'invalid_query', safe: true });

// ── Tokens ──────────────────────────────────────────────────────────────────────────────────────
const PUNCT = new Set(['.', '(', ')', '[', ']', '{', '}', ',', ':', ';', '-', '+']);
// After these a "/" opens a regular expression; elsewhere it would be a division, which KUA does not evaluate.
const BEFORE_VALUE = new Set(['(', '[', '{', ',', ':']);

function tokenize(text) {
  const tokens = [];
  let i = 0;
  const at = () => i;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) { i++; continue; }
    if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw refuse('A comment is not closed');
      i = end + 2;
      continue;
    }
    const start = at();
    if (ch === '"' || ch === "'") {
      let value = '';
      i++;
      while (i < text.length && text[i] !== ch) {
        if (text[i] === '\n') throw refuse('A string is not closed on its line');
        if (text[i] === '\\') {
          const next = text[i + 1];
          const simple = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', 0: '\0', '\\': '\\', "'": "'", '"': '"', '/': '/' };
          if (next === 'u') {
            const hex = /^[0-9a-fA-F]{4}/.exec(text.slice(i + 2, i + 6));
            if (!hex) throw refuse('A \\u escape needs four hexadecimal digits');
            value += String.fromCharCode(parseInt(hex[0], 16));
            i += 6;
            continue;
          }
          if (next === undefined) break;
          value += simple[next] ?? next;
          i += 2;
          continue;
        }
        value += text[i++];
      }
      if (text[i] !== ch) throw refuse('A string is not closed');
      i++;
      tokens.push({ type: 'string', value, start });
      continue;
    }
    if (ch === '`') throw refuse('Template strings are JavaScript: write the value as a quoted string');
    if (ch === '/' && (!tokens.length || BEFORE_VALUE.has(tokens[tokens.length - 1].value) && tokens[tokens.length - 1].type === 'punct')) {
      let body = '';
      let inClass = false;
      i++;
      while (i < text.length && (text[i] !== '/' || inClass)) {
        if (text[i] === '\n') throw refuse('A regular expression is not closed on its line');
        if (text[i] === '\\') { body += text[i] + (text[i + 1] ?? ''); i += 2; continue; }
        if (text[i] === '[') inClass = true;
        else if (text[i] === ']') inClass = false;
        body += text[i++];
      }
      if (text[i] !== '/') throw refuse('A regular expression is not closed');
      i++;
      const flags = /^[a-z]*/.exec(text.slice(i))[0];
      i += flags.length;
      if (/[^imxsu]/.test(flags)) throw refuse(`MongoDB does not know the regular expression flag ${flags.replace(/[imxsu]/g, '')[0]}`);
      tokens.push({ type: 'regex', value: { pattern: body, flags }, start });
      continue;
    }
    const number = /^(0[xX][0-9a-fA-F]+|(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?)/.exec(text.slice(i));
    if (number && !/[A-Za-z_$]/.test(text[i + number[0].length] || '')) {
      tokens.push({ type: 'number', value: Number(number[0]), raw: number[0], start });
      i += number[0].length;
      continue;
    }
    const ident = /^[A-Za-z_$][\w$]*/.exec(text.slice(i));
    if (ident) {
      tokens.push({ type: 'ident', value: ident[0], start });
      i += ident[0].length;
      continue;
    }
    if (PUNCT.has(ch)) { tokens.push({ type: 'punct', value: ch, start }); i++; continue; }
    if (ch === '=' || ch === '>' || ch === '<' || ch === '!' || ch === '&' || ch === '|' || ch === '?') {
      throw refuse('The query editor reads one statement of literal values: assignments, operators and functions are JavaScript');
    }
    throw refuse(`Unexpected character ${JSON.stringify(ch)}`);
  }
  return tokens;
}

// ── Parser ──────────────────────────────────────────────────────────────────────────────────────
class Parser {
  constructor(tokens) { this.tokens = tokens; this.pos = 0; }
  peek(offset = 0) { return this.tokens[this.pos + offset]; }
  next() { return this.tokens[this.pos++]; }
  is(value, type = 'punct') { const token = this.peek(); return Boolean(token && token.type === type && token.value === value); }
  accept(value, type = 'punct') { if (this.is(value, type)) { this.pos++; return true; } return false; }
  expect(value, what = value) {
    if (!this.accept(value)) throw refuse(`Expected ${what}${this.peek() ? ` before ${describe(this.peek())}` : ' at the end'}`);
  }
  done() { return this.pos >= this.tokens.length; }

  value(depth = 0) {
    if (depth > MAX_DEPTH) throw refuse('The query is nested too deeply');
    const token = this.next();
    if (!token) throw refuse('A value is missing at the end');
    if (token.type === 'string') return token.value;
    if (token.type === 'number') return numberOf(token);
    if (token.type === 'regex') return new BSONRegExp(token.value.pattern, token.value.flags);
    if (token.type === 'punct') {
      if (token.value === '{') return this.object(depth + 1);
      if (token.value === '[') return this.array(depth + 1);
      if (token.value === '-' || token.value === '+') {
        const inner = this.next();
        if (inner?.type === 'number') return token.value === '-' ? -numberOf(inner) : numberOf(inner);
        if (inner?.type === 'ident' && inner.value === 'Infinity') return token.value === '-' ? -Infinity : Infinity;
        throw refuse(`A number is missing after ${token.value}`);
      }
      throw refuse(`Unexpected ${describe(token)}`);
    }
    // Identifiers: literals and the constructors mongosh offers.
    if (token.value === 'true') return true;
    if (token.value === 'false') return false;
    if (token.value === 'null') return null;
    if (token.value === 'undefined') return null;
    if (token.value === 'Infinity') return Infinity;
    if (token.value === 'NaN') return NaN;
    if (token.value === 'new') {
      const name = this.next();
      if (name?.type !== 'ident') throw refuse('A constructor name is missing after new');
      return this.construct(name.value, depth);
    }
    if (this.is('(')) return this.construct(token.value, depth);
    throw refuse(`${token.value} is not a value: write strings in quotes`);
  }

  args(depth) {
    this.expect('(');
    const list = [];
    while (!this.is(')')) {
      list.push(this.value(depth + 1));
      if (!this.accept(',')) break;
    }
    this.expect(')', 'a closing parenthesis');
    return list;
  }

  construct(name, depth) {
    const args = this.args(depth);
    const text = index => {
      if (typeof args[index] !== 'string') throw refuse(`${name}() takes a string`);
      return args[index];
    };
    try {
      switch (name) {
        case 'ObjectId':
        case 'ObjectID':
          return args.length ? new ObjectId(text(0)) : new ObjectId();
        case 'ISODate':
        case 'Date': {
          const date = args.length ? new Date(args[0]) : new Date();
          if (Number.isNaN(date.getTime())) throw refuse(`${name}() was given a date it cannot read`);
          return date;
        }
        case 'NumberLong':
        case 'Long':
          return typeof args[0] === 'string' ? Long.fromString(args[0]) : Long.fromNumber(Number(args[0] ?? 0));
        case 'NumberInt':
        case 'Int32':
          return new Int32(Number(args[0] ?? 0));
        case 'Double':
          return new Double(Number(args[0] ?? 0));
        case 'NumberDecimal':
        case 'Decimal128':
          return Decimal128.fromString(String(args[0] ?? '0'));
        case 'UUID':
          return args.length ? new UUID(text(0)) : new UUID();
        case 'BinData':
          return new Binary(Buffer.from(text(1), 'base64'), Number(args[0]));
        case 'Timestamp':
          if (args[0] && typeof args[0] === 'object') return new Timestamp({ t: Number(args[0].t), i: Number(args[0].i) });
          return new Timestamp({ t: Number(args[0] ?? 0), i: Number(args[1] ?? 0) });
        case 'MinKey':
          return new MinKey();
        case 'MaxKey':
          return new MaxKey();
        case 'RegExp':
          return new BSONRegExp(text(0), typeof args[1] === 'string' ? args[1] : '');
        default:
          throw refuse(`${name}() is not a value the query editor knows`);
      }
    } catch (error) {
      if (error.kind) throw error;
      throw refuse(`${name}() was given a value it cannot read`);
    }
  }

  object(depth) {
    const out = {};
    while (!this.is('}')) {
      const key = this.next();
      if (!key) throw refuse('An object is not closed');
      let name;
      if (key.type === 'string' || key.type === 'ident') name = key.value;
      else if (key.type === 'number') name = key.raw;
      else throw refuse(`Expected a field name before ${describe(key)}`);
      this.expect(':', `":" after ${name}`);
      if (Object.prototype.hasOwnProperty.call(out, name)) throw refuse(`The field ${name} appears twice in one object`);
      if (name === '__proto__') throw refuse('__proto__ is not a field name the query editor sends');
      out[name] = this.value(depth);
      if (!this.accept(',')) break;
    }
    this.expect('}', 'a closing brace');
    return out;
  }

  array(depth) {
    const out = [];
    while (!this.is(']')) {
      out.push(this.value(depth));
      if (!this.accept(',')) break;
    }
    this.expect(']', 'a closing bracket');
    return out;
  }
}

function numberOf(token) {
  if (!Number.isFinite(token.value)) throw refuse(`${token.raw} is not a number`);
  return token.value;
}
function describe(token) {
  if (!token) return 'the end';
  if (token.type === 'string') return 'a string';
  if (token.type === 'number') return token.raw;
  if (token.type === 'regex') return 'a regular expression';
  return JSON.stringify(token.value);
}

/** Every key of a value, at any depth: refuses the operators the editor never sends. */
function assertConsoleSafe(value, depth = 0) {
  if (depth > MAX_DEPTH) throw refuse('The query is nested too deeply');
  if (Array.isArray(value)) { value.forEach(item => assertConsoleSafe(item, depth + 1)); return; }
  if (!value || typeof value !== 'object' || value._bsontype || value instanceof Date) return;
  for (const key of Object.keys(value)) {
    if (CONSOLE_NEVER.has(key)) throw refuse(`The query editor does not run ${key}: ${key === '$out' || key === '$merge' ? 'it writes to a collection' : 'it runs JavaScript on the server'}`);
    assertConsoleSafe(value[key], depth + 1);
  }
}

function checkPipeline(pipeline) {
  if (!Array.isArray(pipeline)) throw refuse('aggregate() takes an array of stages');
  if (pipeline.length > MAX_STAGES) throw refuse(`A pipeline has at most ${MAX_STAGES} stages`);
  const walk = (stages, inner) => {
    for (const stage of stages) {
      const keys = stage && typeof stage === 'object' && !Array.isArray(stage) ? Object.keys(stage) : [];
      if (keys.length !== 1) throw refuse('Each stage of a pipeline has one operator');
      if (!CONSOLE_STAGES.has(keys[0])) throw refuse(`The query editor does not run the stage ${String(keys[0]).slice(0, 64)}`);
      if (keys[0] === '$facet') for (const sub of Object.values(stage.$facet || {})) { if (!Array.isArray(sub)) throw refuse('Each $facet output is a pipeline'); walk(sub, true); }
      if (keys[0] === '$lookup' && Array.isArray(stage.$lookup?.pipeline)) walk(stage.$lookup.pipeline, true);
      if (keys[0] === '$unionWith' && Array.isArray(stage.$unionWith?.pipeline)) walk(stage.$unionWith.pipeline, true);
      if (inner && ['$collStats', '$indexStats', '$planCacheStats'].includes(keys[0])) throw refuse(`${keys[0]} is only the first stage of a pipeline`);
    }
  };
  walk(pipeline, false);
  pipeline.forEach((stage, index) => {
    const key = Object.keys(stage)[0];
    if (index > 0 && ['$collStats', '$indexStats', '$planCacheStats', '$geoNear'].includes(key)) throw refuse(`${key} is only the first stage of a pipeline`);
  });
  assertConsoleSafe(pipeline);
}

const plainObject = (value, what) => {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value) || value._bsontype || value instanceof Date) throw refuse(`The ${what} is an object`);
  return value;
};
const wholeNumber = (value, what, max) => {
  const number = typeof value === 'object' && value?._bsontype ? Number(value.valueOf()) : Number(value);
  if (!Number.isInteger(number) || number < 0 || number > max) throw refuse(`${what} takes a whole number from 0 to ${max}`);
  return number;
};

function collectionName(name) {
  const value = String(name ?? '');
  if (!value || value.length > 255 || value.includes('\0') || value.startsWith('$')) throw refuse('Not a collection name');
  return value;
}

/** db.<name>, db['name'] or db.getCollection('name'), then its calls: returns the collection and the calls. */
function parseCalls(parser) {
  const calls = [];
  while (parser.accept('.')) {
    const name = parser.next();
    if (name?.type !== 'ident') throw refuse('A method name is missing after "."');
    calls.push({ name: name.value, args: parser.is('(') ? parser.args(0) : null });
  }
  return calls;
}

/**
 * parseMongoStatement(text) → one of
 *   { kind: 'use', database } | { kind: 'listDatabases' } | { kind: 'listCollections', database? }
 *   { kind: 'dbStats', database? }
 *   { kind: 'find'|'findOne'|'aggregate'|'count'|'estimatedCount'|'distinct', collection, database?, … }
 */
function parseMongoStatement(text) {
  if (typeof text !== 'string' || !text.trim()) throw refuse('Write a query');
  if (text.length > MAX_TEXT) throw refuse('The query is longer than 64 KiB');
  const tokens = tokenize(text);
  while (tokens.length && tokens[tokens.length - 1].type === 'punct' && tokens[tokens.length - 1].value === ';') tokens.pop();
  if (!tokens.length) throw refuse('Write a query');
  if (tokens.some(token => token.type === 'punct' && token.value === ';')) throw refuse('Run one statement at a time');
  const parser = new Parser(tokens);
  const first = parser.next();
  if (first.type === 'ident' && first.value === 'use') {
    const name = parser.next();
    if (!name || (name.type !== 'ident' && name.type !== 'string') || !parser.done()) throw refuse('use takes one database name');
    return { kind: 'use', database: databaseName(name.value) };
  }
  if (first.type === 'ident' && first.value === 'show') {
    const what = parser.next();
    if (what?.type !== 'ident' || !parser.done()) throw refuse('show takes dbs or collections');
    if (what.value === 'dbs' || what.value === 'databases') return { kind: 'listDatabases' };
    if (what.value === 'collections' || what.value === 'tables') return { kind: 'listCollections' };
    throw refuse(`The query editor shows dbs and collections, not ${what.value}`);
  }
  if (first.type !== 'ident' || first.value !== 'db') throw refuse('A query starts with db., use or show');

  let collection = null;
  let calls;
  if (parser.accept('[')) {
    const name = parser.next();
    if (name?.type !== 'string') throw refuse('db[…] takes a collection name in quotes');
    parser.expect(']');
    collection = name.value;
    calls = parseCalls(parser);
  } else {
    calls = parseCalls(parser);
    const head = calls[0];
    if (!head) throw refuse('Name a collection after db.');
    if (head.name === 'getCollection' || head.name === 'getSiblingDB') {
      if (head.args?.length !== 1 || typeof head.args[0] !== 'string') throw refuse(`${head.name}() takes one name in quotes`);
      if (head.name === 'getSiblingDB') throw refuse('Choose the database in the editor, or start with use <database>');
      collection = head.args[0];
      calls = calls.slice(1);
    } else if (head.args === null) {
      collection = head.name;
      calls = calls.slice(1);
    } else {
      if (!parser.done()) throw refuse(`Unexpected ${describe(parser.peek())}`);
      if (DB_WRITE_METHODS.has(head.name)) throw refuse(`The query editor only reads: it does not run db.${head.name}()`);
      if (head.name === 'getCollectionNames' || head.name === 'getCollectionInfos') return { kind: 'listCollections' };
      if (head.name === 'stats') return { kind: 'dbStats' };
      throw refuse(`The query editor does not know db.${head.name}()`);
    }
  }
  if (!parser.done()) throw refuse(`Unexpected ${describe(parser.peek())}`);
  collection = collectionName(collection);
  const [call, ...chain] = calls;
  if (!call) throw refuse(`Call a method on ${collection}: find(), aggregate(), countDocuments()…`);
  if (call.args === null) throw refuse(`${call.name} is not a method call: add ()`);
  if (WRITE_METHODS.has(call.name)) throw refuse(`The query editor only reads: change documents from the data viewer (${call.name} is a write)`);

  const statement = { collection };
  switch (call.name) {
    case 'find':
    case 'findOne': {
      if (call.args.length > 2) throw refuse(`${call.name}() takes a filter and a projection`);
      Object.assign(statement, { kind: call.name, filter: plainObject(call.args[0], 'filter') || {}, projection: plainObject(call.args[1], 'projection') });
      break;
    }
    case 'aggregate': {
      if (call.args.length > 2) throw refuse('aggregate() takes a pipeline and options');
      const pipeline = call.args[0] ?? [];
      checkPipeline(pipeline);
      const options = plainObject(call.args[1], 'options') || {};
      Object.assign(statement, { kind: 'aggregate', pipeline, ...(options.hint ? { hint: options.hint } : {}), ...(options.collation ? { collation: plainObject(options.collation, 'collation') } : {}) });
      break;
    }
    case 'countDocuments':
    case 'count':
      Object.assign(statement, { kind: 'count', filter: plainObject(call.args[0], 'filter') || {} });
      break;
    case 'estimatedDocumentCount':
      Object.assign(statement, { kind: 'estimatedCount' });
      break;
    case 'distinct':
      if (typeof call.args[0] !== 'string' || !call.args[0] || call.args[0].startsWith('$')) throw refuse('distinct() takes a field name in quotes');
      Object.assign(statement, { kind: 'distinct', field: call.args[0], filter: plainObject(call.args[1], 'filter') || {} });
      break;
    default:
      throw refuse(`The query editor does not know ${call.name}()`);
  }

  for (const link of chain) {
    if (link.args === null) throw refuse(`${link.name} is not a method call: add ()`);
    const arg = link.args[0];
    if (link.name === 'explain') { statement.explain = true; continue; }
    if (link.name === 'toArray' || link.name === 'pretty' || link.name === 'batchSize' || link.name === 'maxTimeMS') continue;
    if (statement.kind === 'find' && link.name === 'sort') { statement.sort = plainObject(arg, 'sort'); continue; }
    if (statement.kind === 'find' && link.name === 'limit') { statement.limit = wholeNumber(arg, 'limit()', MAX_ROWS * 1000) || undefined; continue; } // limit(0) is no limit, as in mongosh
    if (statement.kind === 'find' && link.name === 'skip') { statement.skip = wholeNumber(arg, 'skip()', 1e7); continue; }
    if (statement.kind === 'find' && (link.name === 'projection' || link.name === 'project')) { statement.projection = plainObject(arg, 'projection'); continue; }
    if (statement.kind === 'find' && link.name === 'hint') { statement.hint = arg; continue; }
    if (statement.kind === 'find' && link.name === 'collation') { statement.collation = plainObject(arg, 'collation'); continue; }
    if (statement.kind === 'find' && (link.name === 'count' || link.name === 'size')) { statement.kind = 'count'; continue; }
    throw refuse(`The query editor does not know .${link.name}() after ${call.name}()`);
  }
  if (statement.explain && (statement.kind === 'estimatedCount' || statement.kind === 'distinct')) throw refuse('explain() is for find(), findOne(), countDocuments() and aggregate()');
  for (const part of [statement.filter, statement.projection, statement.sort, statement.hint, statement.collation]) assertConsoleSafe(part);
  return statement;
}

/** The pipeline a statement runs, with KUA's limit (rows asked for + 1, to know there were more). */
function pipelineOf(statement, max) {
  switch (statement.kind) {
    case 'find':
    case 'findOne': {
      // A limit under the editor's is taken as asked; otherwise one more row tells there were more.
      const wanted = statement.limit !== undefined && statement.limit <= max ? statement.limit : max + 1;
      return [
        { $match: statement.filter },
        ...(statement.sort && Object.keys(statement.sort).length ? [{ $sort: statement.sort }] : []),
        ...(statement.skip ? [{ $skip: statement.skip }] : []),
        { $limit: statement.kind === 'findOne' ? 1 : wanted },
        ...(statement.projection && Object.keys(statement.projection).length ? [{ $project: statement.projection }] : []),
      ];
    }
    case 'aggregate': {
      // $count, $collStats… return one document; a limit after them changes nothing.
      return [...statement.pipeline, { $limit: max + 1 }];
    }
    case 'count':
      return [{ $match: statement.filter }, { $count: 'count' }];
    case 'distinct':
      // As distinct does, each element of an array counts as a value of its own.
      return [{ $match: statement.filter }, { $unwind: { path: `$${statement.field}` } }, { $group: { _id: `$${statement.field}` } }, { $sort: { _id: 1 } }, { $limit: max + 1 }, { $project: { _id: 0, value: '$_id' } }];
    default:
      return null;
  }
}

// ── Results ─────────────────────────────────────────────────────────────────────────────────────
function cellOf(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === 'object') {
    const text = JSON.stringify(value);
    return text.length > MAX_CELL ? `${text.slice(0, MAX_CELL)}… [${text.length} characters]` : text;
  }
  if (typeof value === 'string' && value.length > MAX_CELL) return `${value.slice(0, MAX_CELL)}… [${value.length} characters]`;
  return value;
}

/**
 * The documents as relaxed Extended JSON for the JSON view, and as a grid for the table view:
 * one column per top-level field, in the order they first appear; nested values as JSON.
 */
function shapeConsoleDocuments(docs, { limit }) {
  const documents = [];
  let bytes = 2;
  let truncated = docs.length > limit ? 'rows' : false;
  for (const doc of docs.slice(0, limit)) {
    const shaped = EJSON.serialize(doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : { value: doc }, { relaxed: true });
    const size = Buffer.byteLength(JSON.stringify(shaped)) + 1;
    if (bytes + size > MAX_BYTES && documents.length) { truncated = 'bytes'; break; }
    bytes += size;
    documents.push(shaped);
  }
  const names = [];
  const seen = new Set();
  for (const doc of documents) {
    for (const key of Object.keys(doc)) {
      if (seen.has(key) || names.length >= MAX_COLUMNS) continue;
      seen.add(key);
      names.push(key);
    }
  }
  return {
    columns: names.map(name => ({ name })),
    rows: documents.map(doc => names.map(name => cellOf(doc[name]))),
    documents,
    rowCount: documents.length,
    truncated,
    masked: [],
  };
}

const rowLimit = limit => Math.min(MAX_ROWS, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : DEFAULT_ROWS));

/**
 * runMongoConsole(session, { sql, schema, limit, explain }, { now }) → { statement, database,
 * collection?, columns, rows, documents, rowCount, truncated, limit, elapsedMs, plan? }.
 * sql is the editor's text (one statement); schema is the database chosen in the editor.
 */
async function runMongoConsole(session, { sql, schema, limit, explain = false } = {}, { now = Date.now } = {}) {
  const max = rowLimit(limit);
  const statement = parseMongoStatement(sql);
  if (explain) {
    if (!['find', 'findOne', 'aggregate', 'count'].includes(statement.kind)) throw refuse('Explain is for find(), findOne(), countDocuments() and aggregate()');
    statement.explain = true;
  }
  if (statement.kind === 'use') {
    return { statement: 'use', database: statement.database, columns: [], rows: [], documents: [], rowCount: 0, truncated: false, limit: max, elapsedMs: 0 };
  }
  const chosen = typeof schema === 'string' && schema ? schema : null;
  const database = statement.kind === 'listDatabases' ? null : databaseName(chosen ?? '');
  return session(async mongo => {
    const reads = mongo.consoleReads;
    const started = now();
    let docs;
    let plan = null;
    if (statement.kind === 'listDatabases') {
      const listed = await reads.listDatabases();
      docs = (listed.databases || []).map(db => ({ name: db.name, sizeOnDisk: db.sizeOnDisk ?? null, empty: Boolean(db.empty) }));
    } else if (statement.kind === 'listCollections') {
      docs = (await reads.listCollections(database)).map(item => ({ name: item.name, type: item.type || 'collection' })).sort((a, b) => a.name.localeCompare(b.name));
    } else if (statement.kind === 'dbStats') {
      docs = [await reads.dbStats(database)];
    } else if (statement.kind === 'estimatedCount') {
      docs = [{ count: await reads.estimatedCount(database, statement.collection) }];
    } else {
      const pipeline = pipelineOf(statement, max);
      const options = { ...(statement.hint ? { hint: statement.hint } : {}), ...(statement.collation ? { collation: statement.collation } : {}) };
      if (statement.explain) {
        plan = await reads.explain(database, statement.collection, pipeline, options);
        docs = [];
      } else {
        docs = await reads.aggregate(database, statement.collection, pipeline, { ...options, limit: max + 1 });
        if (statement.kind === 'count') docs = docs.length ? docs : [{ count: 0 }];
      }
    }
    const elapsedMs = now() - started;
    const kind = statement.explain ? 'explain' : statement.kind;
    if (plan) {
      const shapedPlan = EJSON.serialize(plan, { relaxed: true });
      return { statement: kind, database, collection: statement.collection, plan: shapedPlan, columns: [{ name: 'plan' }], rows: [[cellOf(shapedPlan)]], documents: [shapedPlan], rowCount: 1, truncated: false, masked: [], limit: max, elapsedMs };
    }
    return { statement: kind, database, ...(statement.collection ? { collection: statement.collection } : {}), limit: max, elapsedMs, ...shapeConsoleDocuments(docs, { limit: statement.kind === 'findOne' ? 1 : max }) };
  });
}

module.exports = {
  CONSOLE_NEVER, CONSOLE_STAGES, DEFAULT_ROWS, MAX_ROWS,
  assertConsoleSafe, checkPipeline, parseMongoStatement, pipelineOf, runMongoConsole, shapeConsoleDocuments, tokenize,
};
