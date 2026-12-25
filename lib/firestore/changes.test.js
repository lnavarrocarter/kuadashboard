'use strict';
// Firestore level 3 (#550) without Google: the statements KUA accepts, the document it computes
// and the cost it estimates.

const test = require('node:test');
const assert = require('node:assert/strict');
const { applyUpdateLocally, estimateCost, parseFirestoreStatement, undoStatement } = require('./changes');

test('statements: create, update and delete one document by path; anything else refused', () => {
  assert.deepEqual(parseFirestoreStatement('createDocument("users/u1/notes/n1", {"text": "hola"});'), { op: 'insert', path: 'users/u1/notes/n1', fields: { text: 'hola' }, sql: 'createDocument("users/u1/notes/n1", {"text":"hola"})' });
  assert.equal(parseFirestoreStatement('updateDocument("/users/u1/", {"set": {"a.b": 1}, "remove": ["c", "c"]})').sql, 'updateDocument("users/u1", {"set":{"a.b":1},"remove":["c"]})');
  assert.equal(parseFirestoreStatement('deleteDocument("users/u1")').op, 'delete');
  for (const [bad, kind] of [
    ['setDocument("users/u1", {})', 'invalid_query'], ['deleteDocument("users")', 'invalid_schema'], ['createDocument("users/u1", {})', 'invalid_query'],
    ['createDocument("users/u1", {"__name__": 1})', 'invalid_query'], ['updateDocument("users/u1", {"merge": {"a": 1}})', 'invalid_query'],
    ['updateDocument("users/u1", {"set": {"a b": 1}})', 'invalid_query'], ['updateDocument("users/u1", {"increment": {"n": "1"}})', 'invalid_query'],
    ['updateDocument("users/u1", {"set": {"a": 1}, "remove": ["a"]})', 'invalid_query'], ['updateDocument("users/u1", {"set": {"a": 1, "a.b": 2}})', 'invalid_query'],
    ['deleteDocument("users/u1", "x")', 'invalid_query'], ['deleteDocument(users/u1)', 'invalid_query'],
  ]) assert.throws(() => parseFirestoreStatement(bad), { kind }, bad);
});

test('the document KUA writes: set and remove field paths, increment numbers, maps created on the way', () => {
  const fields = { n: { integerValue: '3' }, x: { doubleValue: 1.5 }, m: { mapValue: { fields: { a: { stringValue: 'A' }, b: { stringValue: 'B' } } } }, s: { stringValue: 's' } };
  const after = applyUpdateLocally(fields, { set: { 'm.c': 'C', 'new.deep': true }, remove: ['m.b', 'missing.x'], increment: { n: 2, x: 1, fresh: 1 } });
  assert.deepEqual(after, {
    n: { integerValue: '5' }, x: { doubleValue: 2.5 }, s: { stringValue: 's' }, fresh: { integerValue: '1' },
    m: { mapValue: { fields: { a: { stringValue: 'A' }, c: { stringValue: 'C' } } } }, new: { mapValue: { fields: { deep: { booleanValue: true } } } },
  });
  assert.equal(fields.m.mapValue.fields.b.stringValue, 'B', 'the document read is not changed');
  assert.throws(() => applyUpdateLocally(fields, { increment: { s: 1 } }), { kind: 'invalid_query' });
  assert.throws(() => applyUpdateLocally(fields, { set: { 's.a': 1 } }), { kind: 'invalid_query' });
});

test('cost and undo text: Google bills a read and a write or delete; the emulator nothing', () => {
  assert.deepEqual(estimateCost({ op: 'update', emulator: true }), { reads: 1, writes: 1, deletes: 0, billing: 'local', usd: 0 });
  assert.equal(estimateCost({ op: 'update', emulator: false }).usd, 0.0000012);
  assert.equal(estimateCost({ op: 'delete', emulator: false }).usd, 0.0000004);
  assert.match(undoStatement({ path: 'a/b', before: null, after: '{}' }), /^deleteDocument\("a\/b"\)/);
  assert.match(undoStatement({ path: 'a/b', before: '{}', after: null }), /^createDocument/);
});
