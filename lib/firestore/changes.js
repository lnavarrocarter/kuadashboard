'use strict';
/**
 * lib/firestore/changes.js
 * Writes agents request on Firestore at level 3 (#550): one new document, or one document updated
 * or deleted by its path, approved by a person in the KUA desktop app. lib/mysql/changes.js keeps
 * the plans, the approval and the undo for every engine; this module checks, applies and undoes the
 * Firestore ones.
 *
 * The statement is the plan's text, and the desktop app approves its hash. Values are plain JSON,
 * as read_firestore_documents shows them ({"$timestamp": "…"} for a timestamp):
 *
 *   createDocument("orders/o9", { …fields })                 a new document only
 *   updateDocument("orders/o1", { "set": { "status": "paid", "address.city": "Lima" },
 *                                 "remove": [ "draft" ], "increment": { "total": 5 } })
 *   deleteDocument("orders/o1")
 *
 * Updates name field paths ("a" or "a.b"); "increment" takes numbers.
 *
 * Firestore has no rollback to rehearse with, but it checks preconditions on the server. The write
 * profile reads the document when the change is proposed and keeps its update time and fingerprint
 * (sha256 of its fields). Applying reads it again and writes the whole document KUA computed, with
 * the precondition that its update time is still the one read (a new document: that none exists).
 * A document written in between makes Firestore refuse the write: the change is aborted. The
 * document before and after is sealed in the undo store; undoing has the same precondition on what
 * the change left.
 *
 * Cost (billed by Google, declared in #550): proposing reads the document once; applying reads it
 * again and writes or deletes it. Standard edition on demand (us-central1): $0.03 per 100,000
 * reads, $0.09 per 100,000 writes and $0.01 per 100,000 deletes: about $0.0000015 a change. The
 * emulator costs nothing.
 */

const crypto = require('node:crypto');
const { fromValue, pathOf, toValue } = require('./documents');

const MAX_STATEMENT_BYTES = 64 * 1024;
// Firestore documents are at most 1 MiB: a bigger record is not kept as an undo.
const MAX_UNDO_BYTES = 1024 * 1024;
const PREVIEW_CHARS = 200;
const FIELD_PATH = /^[A-Za-z_][A-Za-z_0-9]*(?:\.[A-Za-z_][A-Za-z_0-9]*){0,19}$/;
const RESERVED = /^__.*__$/;
const USD_PER_100K = { read: 0.03, write: 0.09, delete: 0.01 };

const fail = (kind, message) => Object.assign(new Error(message), { kind, safe: true });
const isPlain = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));

// ── Canonical form: typed fields with map keys sorted ───────────────────────────
function sortedValue(value) {
  if (Array.isArray(value)) return value.map(sortedValue);
  if (!isPlain(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedValue(value[key])]));
}
const canonical = fields => JSON.stringify(sortedValue(fields || {}));
const sha256 = doc => (doc ? crypto.createHash('sha256').update(canonical(doc.fields)).digest('hex') : 'none');

function typed(value, what) {
  try { return toValue(value); } catch (error) { throw fail('invalid_query', `${what}: ${error.message}`); }
}

function checkFieldNames(object, what) {
  for (const name of Object.keys(object)) {
    if (!name || Buffer.byteLength(name) > 1500 || RESERVED.test(name)) throw fail('invalid_query', `${what}: "${name.slice(0, 40)}" is not a field name Firestore takes`);
  }
}

function checkPath(name, what) {
  if (typeof name !== 'string' || !FIELD_PATH.test(name) || name.split('.').some(part => RESERVED.test(part))) throw fail('invalid_query', `${what}: "${String(name).slice(0, 40)}" is not a field path such as "status" or "address.city"`);
  return name;
}

/**
 * { op, path, fields?, update?, sql } for createDocument, updateDocument and deleteDocument;
 * anything else is refused. sql is the canonical text the person approves.
 */
function parseFirestoreStatement(text) {
  const source = String(text || '').trim().replace(/;\s*$/, '');
  if (Buffer.byteLength(source) > MAX_STATEMENT_BYTES) throw fail('invalid_query', 'A change KUA proposes is at most 64 KiB');
  const match = /^(createDocument|updateDocument|deleteDocument)\s*\(([\s\S]*)\)$/.exec(source);
  if (!match) throw fail('invalid_query', 'KUA proposes one createDocument("collection/id", {…fields}), updateDocument("collection/id", {"set": {…}, "remove": […], "increment": {…}}) or deleteDocument("collection/id")');
  let args;
  try { args = JSON.parse(`[${match[2]}]`); } catch { throw fail('invalid_query', 'The arguments are not valid JSON'); }
  const op = match[1];
  const expected = { createDocument: 2, updateDocument: 2, deleteDocument: 1 }[op];
  if (args.length !== expected) throw fail('invalid_query', `${op} takes ${expected} argument${expected > 1 ? 's' : ''}`);
  let segments;
  try { segments = pathOf(args[0], 'document'); } catch (error) { throw fail('invalid_schema', error.message); }
  const path = segments.join('/');
  const head = JSON.stringify(path);
  if (op === 'deleteDocument') return { op: 'delete', path, sql: `deleteDocument(${head})` };
  if (op === 'createDocument') {
    const fields = args[1];
    if (!isPlain(fields) || !Object.keys(fields).length) throw fail('invalid_query', 'createDocument takes the new document\'s fields: { "field": value, … }');
    checkFieldNames(fields, 'createDocument');
    typed(fields, 'The document');
    return { op: 'insert', path, fields, sql: `createDocument(${head}, ${JSON.stringify(fields)})` };
  }
  const update = args[1];
  if (!isPlain(update) || !Object.keys(update).length) throw fail('invalid_query', 'The update is { "set": { … } }, with "remove": [ … ] or "increment": { … } if needed');
  const clean = {};
  for (const [clause, value] of Object.entries(update)) {
    if (!['set', 'remove', 'increment'].includes(clause)) throw fail('invalid_query', `KUA updates with "set", "remove" and "increment" only, not "${clause.slice(0, 30)}"`);
    if (clause === 'remove') {
      if (!Array.isArray(value) || !value.length) throw fail('invalid_query', '"remove" takes a list of field paths');
      clean.remove = [...new Set(value.map(name => checkPath(name, '"remove"')))];
      continue;
    }
    if (!isPlain(value) || !Object.keys(value).length) throw fail('invalid_query', `"${clause}" takes { "field": value }`);
    for (const name of Object.keys(value)) checkPath(name, `"${clause}"`);
    if (clause === 'increment' && Object.values(value).some(number => typeof number !== 'number' || !Number.isFinite(number))) throw fail('invalid_query', '"increment" takes numbers');
    typed(value, `"${clause}"`);
    clean[clause] = value;
  }
  const named = [...Object.keys(clean.set || {}), ...(clean.remove || []), ...Object.keys(clean.increment || {})];
  for (const name of named) {
    const clash = named.find(other => other !== name && (other.startsWith(`${name}.`) || other === name));
    if (clash || named.indexOf(name) !== named.lastIndexOf(name)) throw fail('invalid_query', `A field appears in more than one place: ${name}`);
  }
  return { op: 'update', path, update: clean, sql: `updateDocument(${head}, ${JSON.stringify(clean)})` };
}

/** The map that holds a field path's last part, creating maps on the way when asked. */
function holderOf(fields, fieldPath, create) {
  const parts = fieldPath.split('.');
  let holder = fields;
  for (const part of parts.slice(0, -1)) {
    let next = holder[part];
    if (!next) {
      if (!create) return null;
      next = { mapValue: { fields: {} } };
      holder[part] = next;
    }
    if (!next.mapValue) throw fail('invalid_query', `${fieldPath}: ${part} is not a map`);
    next.mapValue.fields ||= {};
    holder = next.mapValue.fields;
  }
  return { holder, name: parts.at(-1) };
}

/** The document's fields after the update, computed by KUA: it writes exactly these. */
function applyUpdateLocally(fields, update) {
  const after = JSON.parse(JSON.stringify(fields || {}));
  for (const [fieldPath, value] of Object.entries(update.set || {})) {
    const { holder, name } = holderOf(after, fieldPath, true);
    holder[name] = typed(value, `"set" ${fieldPath}`);
  }
  for (const fieldPath of update.remove || []) {
    const found = holderOf(after, fieldPath, false);
    if (found) delete found.holder[found.name];
  }
  for (const [fieldPath, amount] of Object.entries(update.increment || {})) {
    const { holder, name } = holderOf(after, fieldPath, true);
    const current = holder[name];
    if (current && !('integerValue' in current) && !('doubleValue' in current)) throw fail('invalid_query', `"increment" ${fieldPath}: the field is not a number`);
    const integer = (!current || 'integerValue' in current) && Number.isInteger(amount);
    const total = Number(current?.integerValue ?? current?.doubleValue ?? 0) + amount;
    if (integer && !Number.isSafeInteger(total)) throw fail('invalid_query', `"increment" ${fieldPath}: the total is too big for KUA to compute`);
    holder[name] = integer ? { integerValue: String(total) } : { doubleValue: total };
  }
  return after;
}

/** One document as the field/value table a request shows: masked by name, values cut. */
function sideTable(fields, mask) {
  const columns = [{ name: 'field' }, { name: 'value' }];
  if (!fields) return { columns, rows: [] };
  const state = { masked: false, cut: false };
  const shown = fromValue({ mapValue: { fields } }, mask, state);
  return {
    columns,
    rows: Object.keys(shown).sort().map(name => {
      const value = shown[name];
      const text = typeof value === 'string' ? value : JSON.stringify(value);
      return [name, text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}…` : text];
    }),
  };
}

/** The estimated cost of applying it: one read and one write or delete. */
function estimateCost({ op, emulator }) {
  const writes = op === 'delete' ? 0 : 1;
  const deletes = op === 'delete' ? 1 : 0;
  if (emulator) return { reads: 1, writes, deletes, billing: 'local', usd: 0 };
  const usd = (USD_PER_100K.read + writes * USD_PER_100K.write + deletes * USD_PER_100K.delete) / 100000;
  return { reads: 1, writes, deletes, billing: 'on-demand', usd: Number(usd.toFixed(9)), price: '$0.03 per 100,000 reads, $0.09 per 100,000 writes and $0.01 per 100,000 deletes (us-central1 list price)' };
}

async function readCurrent(call, path) {
  try { return await call('getDocument', { path }); } catch (error) {
    if (error.kind === 'not_found') return null;
    throw error;
  }
}

/** Calls Firestore refuses for the request itself (a bad value, a document too big) say so. */
async function committed(call, write) {
  try { return await call('commit', { write }); } catch (error) {
    if (error.kind === 'conflict' || (error.kind === 'not_found' && write.currentDocument)) throw fail('row_changed', 'The document was written while the change ran: Firestore did not apply it');
    if (error.kind === 'invalid_argument') throw fail('invalid_query', `Firestore refused the write: ${String(error.message).slice(0, 300)}`);
    throw error;
  }
}

const documentName = (server, path) => `projects/${server.project}/databases/${server.database}/documents/${path}`;
const bytes = fields => (fields ? Buffer.byteLength(canonical(fields)) : 0);

/**
 * Checks a proposed statement with the write profile and takes the document's fingerprint.
 * Answers { parsed, fingerprint, updateTime, before, after, undoPossible, notes, cost }.
 */
async function prepareFirestoreChange({ profile, client, sql, mask = [] }) {
  const parsed = parseFirestoreStatement(sql);
  if (!profile.writer?.user) throw fail('no_writer', 'This Firestore connection has no write profile: the user chooses one in the connection\'s settings');
  return client.writeSession(async (call, server) => {
    const current = await readCurrent(call, parsed.path);
    if (parsed.op === 'insert' && current) throw fail('invalid_query', 'A document already exists at this path: createDocument only adds new documents. Use updateDocument to change it');
    if (parsed.op !== 'insert' && !current) throw fail('not_found', 'No document at this path');
    const after = parsed.op === 'insert' ? typed(parsed.fields, 'The document').mapValue.fields : parsed.op === 'delete' ? null : applyUpdateLocally(current.fields, parsed.update);
    const big = bytes(current?.fields) > MAX_UNDO_BYTES || bytes(after) > MAX_UNDO_BYTES;
    return {
      parsed,
      fingerprint: sha256(current),
      updateTime: current?.updateTime || null,
      before: sideTable(current?.fields || (current ? {} : null), mask),
      after: sideTable(after, mask),
      undoPossible: !big,
      notes: big ? ['firestore_no_undo_big'] : [],
      cost: estimateCost({ op: parsed.op, emulator: server.emulator }),
    };
  });
}

/**
 * Runs an approved statement: the same document as when it was proposed, then one write with the
 * precondition that it is still that document. Answers { undo: { before, after, afterTime } | null }.
 */
async function applyFirestoreChange({ client, parsed, fingerprint }) {
  return client.writeSession(async (call, server) => {
    const current = await readCurrent(call, parsed.path);
    if (sha256(current) !== fingerprint) throw fail('row_changed', 'The document changed since the request: nothing was written. Ask for the change again');
    const name = documentName(server, parsed.path);
    let after = null;
    let answer;
    if (parsed.op === 'delete') {
      answer = await committed(call, { delete: name, currentDocument: { updateTime: current.updateTime } });
    } else {
      after = parsed.op === 'insert' ? typed(parsed.fields, 'The document').mapValue.fields : applyUpdateLocally(current.fields, parsed.update);
      answer = await committed(call, { update: { name, fields: after }, currentDocument: parsed.op === 'insert' ? { exists: false } : { updateTime: current.updateTime } });
    }
    const afterTime = parsed.op === 'delete' ? null : answer?.writeResults?.[0]?.updateTime || answer?.commitTime || null;
    const big = bytes(current?.fields) > MAX_UNDO_BYTES || bytes(after) > MAX_UNDO_BYTES;
    return { undo: big ? null : { before: current ? canonical(current.fields) : null, after: after ? canonical(after) : null, afterTime } };
  });
}

/** Puts the document back as it was before the change, if it still holds what the change left. */
async function applyFirestoreUndo({ client, path, before, after, afterTime }) {
  return client.writeSession(async (call, server) => {
    const name = documentName(server, path);
    const current = await readCurrent(call, path);
    // What the change left: the update time its commit gave, exact to the microsecond (Firestore
    // normalises values such as timestamps, so their text may differ from what KUA sent).
    const left = after ? Boolean(current) && (afterTime ? current.updateTime === afterTime : canonical(current.fields) === after) : !current;
    if (!left) throw fail('row_changed', 'The document was written again since the change');
    if (!before) return committed(call, { delete: name, currentDocument: { updateTime: current.updateTime } });
    const fields = JSON.parse(before);
    return committed(call, { update: { name, fields }, currentDocument: current ? { updateTime: current.updateTime } : { exists: false } });
  });
}

/** The statement an undo shows the person: what it restores, never the values themselves. */
function undoStatement(record) {
  const head = JSON.stringify(record.path);
  if (!record.before) return `deleteDocument(${head}) <the document the change created>`;
  if (!record.after) return `createDocument(${head}, <the document before the change>)`;
  return `restoreDocument(${head}, <the document before the change>) if it still holds what the change left`;
}

module.exports = {
  MAX_UNDO_BYTES, USD_PER_100K,
  applyFirestoreChange, applyFirestoreUndo, applyUpdateLocally, canonical, estimateCost,
  parseFirestoreStatement, prepareFirestoreChange, sha256, undoStatement,
};
