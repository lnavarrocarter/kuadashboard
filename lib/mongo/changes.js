'use strict';
/**
 * lib/mongo/changes.js
 * Writes agents request on MongoDB at level 3 (#548): one insertOne, or one updateOne or deleteOne
 * by _id, approved by a person in the KUA desktop app. lib/mysql/changes.js keeps the plans, the
 * approval and the undo for every engine; this module checks, applies and undoes the MongoDB ones.
 *
 * The statement is the plan's text, and the desktop app approves its hash:
 *
 *   insertOne("db", "collection", { …document })             KUA adds an ObjectId _id when missing
 *   updateOne("db", "collection", { "_id": … }, { "$set": { … }, "$unset": { … }, "$inc": { … } })
 *   deleteOne("db", "collection", { "_id": … })
 *
 * Arguments are Extended JSON. Updates take $set, $unset and $inc only (no upsert, no pipeline,
 * no _id change); field names never start with "$". The system databases, system.* collections and
 * databases outside the connection's list are refused, as for reads.
 *
 * MongoDB has no rollback to rehearse with. The write user reads the document when the change is
 * proposed and keeps its fingerprint (sha256 of its canonical Extended JSON). Applying reads it again
 * and writes with a filter that matches only that exact document ($expr: $$ROOT equals it), so a
 * document written in between makes the write match nothing: the change is aborted. The document
 * before and after is sealed in the undo store; undoing checks the document still holds what the
 * change left, and puts back what was there (or deletes what the change inserted).
 */

const crypto = require('crypto');
const { EJSON, ObjectId } = require('mongodb').BSON;
const { assertNoForbiddenOperators } = require('./client');
const { shapeDocuments, targetOf } = require('./documents');

const MAX_STATEMENT_BYTES = 64 * 1024;
// A bigger document is not kept as an undo.
const MAX_UNDO_BYTES = 1024 * 1024;
const PREVIEW_CHARS = 200;
const UPDATE_OPERATORS = new Set(['$set', '$unset', '$inc']);

const fail = (kind, message) => Object.assign(new Error(message), { kind, safe: true });
const canonical = value => EJSON.stringify(value, { relaxed: false });
const sha256 = doc => (doc ? crypto.createHash('sha256').update(canonical(doc)).digest('hex') : 'none');
const isBson = value => Boolean(value && typeof value === 'object' && value._bsontype);
const isPlain = value => Boolean(value && typeof value === 'object' && !Array.isArray(value) && !isBson(value) && !(value instanceof Date) && !(value instanceof RegExp));

/** Field names of a document or an update's values: never an operator, never empty. */
function checkFieldNames(value, depth = 0) {
  if (depth > 32) throw fail('invalid_query', 'The document is nested too deeply');
  if (Array.isArray(value)) { value.forEach(item => checkFieldNames(item, depth + 1)); return; }
  if (!isPlain(value)) return;
  for (const [key, inner] of Object.entries(value)) {
    if (!key || key.startsWith('$') || key.includes('\0')) throw fail('invalid_query', `KUA does not write a field named "${key.slice(0, 40)}"`);
    checkFieldNames(inner, depth + 1);
  }
}

function idFilterOf(filter) {
  if (!isPlain(filter) || Object.keys(filter).length !== 1 || !('_id' in filter)) throw fail('invalid_query', 'The filter is the document\'s _id only: { "_id": … }');
  const id = filter._id;
  if (id === null || id === undefined || (isPlain(id) && Object.keys(id).some(key => key.startsWith('$')))) throw fail('invalid_query', 'The _id is a value, not an operator');
  return id;
}

function checkUpdate(update) {
  if (!isPlain(update) || !Object.keys(update).length) throw fail('invalid_query', 'The update is { "$set": { … } }, with $unset or $inc if needed');
  for (const [operator, fields] of Object.entries(update)) {
    if (!UPDATE_OPERATORS.has(operator)) throw fail('invalid_query', `KUA updates with $set, $unset and $inc only, not ${operator.slice(0, 30)}`);
    if (!isPlain(fields) || !Object.keys(fields).length) throw fail('invalid_query', `${operator} takes { field: value }`);
    for (const [path, value] of Object.entries(fields)) {
      if (!path || path.startsWith('$') || path.split('.').some(part => !part || part.startsWith('$'))) throw fail('invalid_query', `"${path.slice(0, 60)}" is not a field path`);
      if (path === '_id' || path.startsWith('_id.')) throw fail('invalid_query', 'KUA does not change a document\'s _id');
      if (operator === '$inc' && !(typeof value === 'number' || ['Int32', 'Long', 'Double', 'Decimal128'].includes(value?._bsontype))) throw fail('invalid_query', `$inc ${path.slice(0, 60)} takes a number`);
      checkFieldNames(value);
    }
  }
  assertNoForbiddenOperators(update);
}

const quote = value => JSON.stringify(String(value));
const ejson = value => EJSON.stringify(value, { relaxed: true });

/**
 * { op, db, collection, id, document?, update?, sql } for insertOne, updateOne and deleteOne;
 * anything else is refused. sql is the canonical text the person approves.
 */
function parseMongoStatement(text, { allowedDatabases = null } = {}) {
  const source = String(text || '').trim().replace(/;\s*$/, '');
  if (Buffer.byteLength(source) > MAX_STATEMENT_BYTES) throw fail('invalid_query', 'A change KUA proposes is at most 64 KiB');
  const match = /^(insertOne|updateOne|deleteOne)\s*\(([\s\S]*)\)$/.exec(source);
  if (!match) throw fail('invalid_query', 'KUA proposes one insertOne("db", "collection", {…}), updateOne("db", "collection", {"_id": …}, {"$set": {…}}) or deleteOne("db", "collection", {"_id": …})');
  let args;
  try { args = EJSON.parse(`[${match[2]}]`, { relaxed: false }); } catch { throw fail('invalid_query', 'The arguments are not valid Extended JSON'); }
  const op = match[1];
  const expected = { insertOne: 3, updateOne: 4, deleteOne: 3 }[op];
  if (args.length !== expected) throw fail('invalid_query', `${op} takes ${expected} arguments`);
  const [databaseArg, collectionArg] = args;
  if (typeof databaseArg !== 'string' || typeof collectionArg !== 'string') throw fail('invalid_query', 'The database and the collection are strings');
  const { db, collection } = targetOf({ database: databaseArg, collection: collectionArg }, { allowedDatabases });
  const head = `${quote(db)}, ${quote(collection)}`;
  if (op === 'insertOne') {
    const document = args[2];
    if (!isPlain(document)) throw fail('invalid_query', 'insertOne takes one document');
    checkFieldNames(Object.fromEntries(Object.entries(document).filter(([key]) => key !== '_id')));
    assertNoForbiddenOperators(document);
    // The _id goes in the text the person approves, so the undo deletes that document and no other.
    const full = '_id' in document ? document : { _id: new ObjectId(), ...document };
    idFilterOf({ _id: full._id });
    return { op: 'insert', db, collection, id: full._id, document: full, sql: `insertOne(${head}, ${ejson(full)})` };
  }
  const id = idFilterOf(args[2]);
  if (op === 'deleteOne') return { op: 'delete', db, collection, id, sql: `deleteOne(${head}, ${ejson({ _id: id })})` };
  checkUpdate(args[3]);
  return { op: 'update', db, collection, id, update: args[3], sql: `updateOne(${head}, ${ejson({ _id: id })}, ${ejson(args[3])})` };
}

/** The document after $set, $unset and $inc, computed by KUA for the preview (MongoDB applies the real one). */
function applyUpdateLocally(before, update) {
  const doc = EJSON.parse(canonical(before), { relaxed: false });
  const walk = (path, create) => {
    const parts = path.split('.');
    let node = doc;
    for (const part of parts.slice(0, -1)) {
      if (Array.isArray(node) && /^\d+$/.test(part)) { node = node[Number(part)]; continue; }
      if (!isPlain(node)) return null;
      if (!isPlain(node[part]) && !Array.isArray(node[part])) {
        if (!create) return null;
        if (node[part] !== undefined && node[part] !== null) throw fail('invalid_query', `${path.slice(0, 60)} goes through a field that is not a document`);
        node[part] = {};
      }
      node = node[part];
    }
    return { node, key: parts.at(-1) };
  };
  for (const [path, value] of Object.entries(update.$set || {})) { const at = walk(path, true); at.node[at.key] = value; }
  for (const path of Object.keys(update.$unset || {})) { const at = walk(path, false); if (at && isPlain(at.node)) delete at.node[at.key]; }
  for (const [path, value] of Object.entries(update.$inc || {})) {
    const at = walk(path, true);
    const current = at.node[at.key];
    const number = item => (item === undefined ? 0 : typeof item === 'number' ? item : typeof item?.valueOf() === 'number' ? item.valueOf() : Number(item?.toString()));
    if (current !== undefined && Number.isNaN(number(current))) throw fail('invalid_query', `$inc ${path.slice(0, 60)}: the field is not a number`);
    at.node[at.key] = number(current) + number(value);
  }
  return doc;
}

/** One document as the field/value table a request shows: masked by name, values cut. */
function sideTable(doc, mask) {
  if (!doc) return { columns: [{ name: 'field' }, { name: 'value' }], rows: [] };
  const [shaped] = shapeDocuments([doc], { limit: 1, mask }).documents;
  return {
    columns: [{ name: 'field' }, { name: 'value' }],
    rows: Object.entries(shaped).map(([field, value]) => {
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return [field, text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text];
    }),
  };
}

/**
 * Checks a proposed statement with the write user and takes the document's fingerprint.
 * Answers { parsed, fingerprint, before, after, undoPossible, notes }.
 */
async function prepareMongoChange({ profile, client, sql, mask = [] }) {
  const parsed = parseMongoStatement(sql, { allowedDatabases: profile.agentSchemas?.length ? profile.agentSchemas : null });
  if (!profile.writer?.user) throw fail('no_writer', 'This MongoDB connection has no write user: the user adds one in the connection\'s AI agents tab');
  return client.writeSession(async write => {
    const current = await write.findOne(parsed.db, parsed.collection, { _id: parsed.id });
    if (parsed.op === 'insert' && current) throw fail('invalid_query', 'A document with this _id already exists: insertOne would fail');
    if (parsed.op !== 'insert' && !current) throw fail('not_found', 'No document with this _id');
    const after = parsed.op === 'insert' ? parsed.document : parsed.op === 'delete' ? null : applyUpdateLocally(current, parsed.update);
    const big = current && Buffer.byteLength(canonical(current)) > MAX_UNDO_BYTES;
    return {
      parsed,
      fingerprint: sha256(current),
      before: sideTable(current, mask),
      after: sideTable(after, mask),
      undoPossible: !big,
      notes: big ? ['mongo_no_undo_big'] : [],
    };
  });
}

/** The filter that matches the document only while it is exactly `doc`. */
const exactly = doc => ({ _id: doc._id, $expr: { $eq: ['$$ROOT', { $literal: doc }] } });

/**
 * Runs an approved statement: the same document as when it was proposed, then one write that
 * matches only that document. Answers { undo: { before, after } | null } as canonical Extended JSON.
 */
async function applyMongoChange({ client, parsed, fingerprint }) {
  return client.writeSession(async write => {
    const current = await write.findOne(parsed.db, parsed.collection, { _id: parsed.id });
    if (sha256(current) !== fingerprint) throw fail('row_changed', 'The document changed since the request: nothing was written. Ask for the change again');
    let after = null;
    if (parsed.op === 'insert') {
      try { await write.insertOne(parsed.db, parsed.collection, parsed.document); } catch (error) {
        if (error?.code === 11000 || /E11000/.test(String(error?.message))) throw fail('row_changed', 'A document with this _id was inserted since the request: nothing was written');
        throw error;
      }
      after = parsed.document;
    } else if (parsed.op === 'update') {
      after = await write.findOneAndUpdate(parsed.db, parsed.collection, exactly(current), parsed.update);
      if (!after) throw fail('row_changed', 'The document was written while the change ran: MongoDB did not apply it');
    } else {
      const deleted = await write.findOneAndDelete(parsed.db, parsed.collection, exactly(current));
      if (!deleted) throw fail('row_changed', 'The document was written while the change ran: MongoDB did not delete it');
    }
    const before = current ? canonical(current) : null;
    const undo = before && Buffer.byteLength(before) > MAX_UNDO_BYTES ? null : { before, after: after ? canonical(after) : null };
    return { undo };
  });
}

/** Puts the document back as it was before the change, if it still holds what the change left. */
async function applyMongoUndo({ client, db, collection, before, after }) {
  const was = before ? EJSON.parse(before, { relaxed: false }) : null;
  const left = after ? EJSON.parse(after, { relaxed: false }) : null;
  return client.writeSession(async write => {
    if (left && !was) {
      // The change inserted it: delete it, only while it is what the change wrote.
      if (!(await write.findOneAndDelete(db, collection, exactly(left)))) throw fail('row_changed', 'The document was written again since the change');
    } else if (left && was) {
      if (!(await write.findOneAndReplace(db, collection, exactly(left), was))) throw fail('row_changed', 'The document was written again since the change');
    } else if (was) {
      // The change deleted it: insert it again, unless a document with that _id exists now.
      try { await write.insertOne(db, collection, was); } catch (error) {
        if (error?.code === 11000 || /E11000/.test(String(error?.message))) throw fail('row_changed', 'A document with this _id exists again since the change');
        throw error;
      }
    }
  });
}

/** The statement an undo shows the person: what it restores, never the values themselves. */
function undoStatement(record) {
  const head = `${quote(record.db)}, ${quote(record.collection)}`;
  const id = ejson({ _id: EJSON.parse(record.id, { relaxed: false }) });
  if (!record.before) return `deleteOne(${head}, ${id}) <the document the change inserted>`;
  if (!record.after) return `insertOne(${head}, <the document before the change, ${id}>)`;
  return `replaceOne(${head}, ${id}, <the document before the change>)`;
}

module.exports = {
  MAX_UNDO_BYTES, UPDATE_OPERATORS,
  applyMongoChange, applyMongoUndo, applyUpdateLocally, canonical, parseMongoStatement, prepareMongoChange, sha256, undoStatement,
};
