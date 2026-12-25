'use strict';
/**
 * The Firestore emulator, level 3 (#550). Runs when KUA_FIRESTORE_IT names the emulator, as CI does:
 *   KUA_FIRESTORE_IT=127.0.0.1:38080 node --test lib/firestore/changes.integration.test.js
 * An agent proposes createDocument, updateDocument and deleteDocument; each is approved by hash,
 * applied with a precondition on the document shown, aborted when it changed, and undone.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const EMULATOR = process.env.KUA_FIRESTORE_IT;

test('Firestore emulator level 3: create, update and delete approved by hash, aborted when the document changes, and undone', { skip: !EMULATOR && 'set KUA_FIRESTORE_IT to run' }, async () => {
  const { createFirestoreClient } = require('./client');
  const { createMysqlChanges, memoryStore, sha256 } = require('../mysql/changes');
  const { memoryUndoStore } = require('../mysql/undoStore');
  const project = `kua-it-${crypto.randomBytes(3).toString('hex')}`;
  const root = `http://${EMULATOR}/v1/projects/${project}/databases/(default)/documents`;
  const rest = async (method, path, body) => {
    const response = await fetch(`${root}/${path}`, { method, headers: { authorization: 'Bearer owner', 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    return response.status === 404 ? null : response.json();
  };
  const doc = async path => (await rest('GET', path))?.fields || null;
  await rest('PATCH', 'users/u1', { fields: {
    email: { stringValue: 'ana@example.com' }, plan: { stringValue: 'free' }, visits: { integerValue: '3' },
    tags: { arrayValue: { values: [{ stringValue: 'a' }] } }, office: { mapValue: { fields: { city: { stringValue: 'Lima' } } } },
  } });
  const original = await doc('users/u1');

  const profile = {
    engine: 'firestore', gcp: { emulator: `http://${EMULATOR}`, project, database: '(default)' }, writer: { user: 'emulator', gcpProfile: null }, maskColumns: [],
    policy: { level: 3, id: 'request-writes', production: false, writeApproval: 'kua-ui' },
  };
  const changes = createMysqlChanges({ resolveProfile: async () => profile, createClient: p => createFirestoreClient(p), store: memoryStore(), undo: memoryUndoStore() });
  const approve = async plan => changes.apply(plan.id, { sqlHash: sha256(changes.reveal(changes.get(plan.id)).sql) });

  // updateDocument: before and after, masked, with its cost.
  const update = await changes.preview({ profileId: 'f', sql: 'updateDocument("users/u1", {"set": {"plan": "pro", "email": "ana@new.example", "office.zip": "15001"}, "remove": ["tags"], "increment": {"visits": 1}})', actor: 'mcp' });
  assert.equal(update.engine, 'firestore');
  assert.equal(update.firestore.cost.billing, 'local');
  const after = Object.fromEntries(update.dryRun.after.rows);
  assert.deepEqual([after.plan, after.visits, after.email, after.tags, after.office], ['pro', '4', '[masked]', undefined, '{"city":"Lima","zip":"15001"}']);
  assert.ok(!JSON.stringify(update).includes('ana@example.com'), 'the agent never sees the stored email');
  const updated = await approve(update);
  assert.equal(updated.status, 'applied', updated.error);
  const written = await doc('users/u1');
  assert.deepEqual([written.plan.stringValue, written.visits.integerValue, written.email.stringValue, written.tags, written.office.mapValue.fields.zip.stringValue], ['pro', '4', 'ana@new.example', undefined, '15001']);

  // Undo: the document as it was.
  const undone = await approve(await changes.revert(update.id));
  assert.equal(undone.status, 'applied', undone.error);
  assert.deepEqual(await doc('users/u1'), original);

  // Written between the request and the approval: aborted, nothing written.
  const stale = await changes.preview({ profileId: 'f', sql: 'updateDocument("users/u1", {"set": {"plan": "team"}})', actor: 'mcp' });
  await rest('PATCH', 'users/u1?updateMask.fieldPaths=visits', { fields: { visits: { integerValue: '9' } } });
  const aborted = await approve(stale);
  assert.equal(aborted.status, 'aborted');
  assert.equal((await doc('users/u1')).plan.stringValue, 'free');

  // An undo after a later write is aborted too, and keeps that write.
  const later = await approve(await changes.preview({ profileId: 'f', sql: 'updateDocument("users/u1", {"set": {"plan": "team"}})', actor: 'mcp' }));
  assert.equal(later.status, 'applied', later.error);
  const undoLater = await changes.revert(later.id);
  await rest('PATCH', 'users/u1?updateMask.fieldPaths=plan', { fields: { plan: { stringValue: 'enterprise' } } });
  assert.equal((await approve(undoLater)).status, 'aborted');
  assert.equal((await doc('users/u1')).plan.stringValue, 'enterprise');

  // createDocument adds a new document only, and its undo deletes it.
  await assert.rejects(changes.preview({ profileId: 'f', sql: 'createDocument("users/u1", {"plan": "x"})', actor: 'mcp' }), /already exists/);
  const created = await approve(await changes.preview({ profileId: 'f', sql: 'createDocument("users/u2/notes/n1", {"text": "hola", "at": {"$timestamp": "2026-12-25T00:00:00Z"}})', actor: 'mcp' }));
  assert.equal(created.status, 'applied', created.error);
  assert.equal((await doc('users/u2/notes/n1')).at.timestampValue, '2026-12-25T00:00:00Z');
  assert.equal((await approve(await changes.revert(created.id))).status, 'applied');
  assert.equal(await doc('users/u2/notes/n1'), null);

  // deleteDocument, and its undo puts the document back.
  const before = await doc('users/u1');
  const removed = await approve(await changes.preview({ profileId: 'f', sql: 'deleteDocument("users/u1")', actor: 'mcp' }));
  assert.equal(removed.status, 'applied', removed.error);
  assert.equal(await doc('users/u1'), null);
  assert.equal((await approve(await changes.revert(removed.id))).status, 'applied');
  assert.deepEqual(await doc('users/u1'), before);

  // Refused before anything is written.
  for (const bad of ['updateDocument("users/u1", {"set": {"__name__": 1}})', 'updateDocument("users", {"set": {"a": 1}})', 'setDocument("users/u1", {})', 'updateDocument("users/u1", {"merge": {}})', 'updateDocument("users/none", {"set": {"a": 1}})', 'updateDocument("users/u1", {"set": {"a": 1, "a.b": 2}})']) {
    await assert.rejects(changes.preview({ profileId: 'f', sql: bad, actor: 'mcp' }), error => ['invalid_query', 'invalid_schema', 'not_found'].includes(error.kind), bad);
  }
});
