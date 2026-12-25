'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EJSON, ObjectId } = require('mongodb').BSON;
const { applyUpdateLocally, parseMongoStatement, undoStatement } = require('./changes');

test('statements: three operations, canonical text, an _id added to an insert', () => {
  const update = parseMongoStatement('updateOne("shop", "orders", {"_id": 7}, {"$set": {"status": "paid", "a.b": 1}, "$inc": {"n": 2}});');
  assert.deepEqual([update.op, update.db, update.collection, update.id.valueOf()], ['update', 'shop', 'orders', 7]);
  assert.equal(update.sql, 'updateOne("shop", "orders", {"_id":7}, {"$set":{"status":"paid","a.b":1},"$inc":{"n":2}})');
  assert.equal(parseMongoStatement(update.sql).sql, update.sql, 'the canonical text parses to itself');
  const insert = parseMongoStatement('insertOne("shop", "orders", {"total": 3})');
  assert.ok(insert.id instanceof ObjectId);
  assert.equal(parseMongoStatement(insert.sql).id.toHexString(), insert.id.toHexString());
  assert.equal(parseMongoStatement('deleteOne("shop", "orders", {"_id": {"$oid": "65a1b2c3d4e5f60718293a4b"}})').op, 'delete');
});

test('refused: other operations and operators, filters other than _id, system and unlisted databases', () => {
  for (const [sql, kind] of [
    ['db.orders.drop()', 'invalid_query'],
    ['updateMany("shop", "orders", {"_id": 1}, {"$set": {"a": 1}})', 'invalid_query'],
    ['updateOne("shop", "orders", {"_id": 1}, {"$rename": {"a": "b"}})', 'invalid_query'],
    ['updateOne("shop", "orders", {"_id": 1}, {"$set": {"_id": 2}})', 'invalid_query'],
    ['updateOne("shop", "orders", {"_id": 1}, {"$set": {"$where": 2}})', 'invalid_query'],
    ['updateOne("shop", "orders", {"_id": 1}, {"$inc": {"n": "x"}})', 'invalid_query'],
    ['updateOne("shop", "orders", {"status": "open"}, {"$set": {"a": 1}})', 'invalid_query'],
    ['deleteOne("shop", "orders", {"_id": {"$gt": 1}})', 'invalid_query'],
    ['insertOne("shop", "orders", {"a": {"$function": {}}})', 'invalid_query'],
    ['insertOne("shop", "orders", [1])', 'invalid_query'],
    ['deleteOne("admin", "x", {"_id": 1})', 'policy'],
    ['deleteOne("shop", "system.views", {"_id": 1})', 'policy'],
    ['deleteOne("shop", "orders", {"_id": 1}) ; deleteOne("shop", "orders", {"_id": 2})', 'invalid_query'],
  ]) assert.throws(() => parseMongoStatement(sql), { kind }, sql);
  assert.throws(() => parseMongoStatement('deleteOne("crm", "leads", {"_id": 1})', { allowedDatabases: ['shop'] }), { kind: 'schema_not_allowed' });
});

test('the preview of an update: $set with paths, $unset, $inc on a missing field', () => {
  const before = EJSON.parse('{"_id": 1, "n": 2, "a": {"b": 1, "c": 2}, "gone": true}', { relaxed: false });
  const after = applyUpdateLocally(before, { $set: { 'a.b': 5, 'x.y': 'new' }, $unset: { gone: '' }, $inc: { n: 3, m: 1 } });
  assert.deepEqual(EJSON.serialize(after, { relaxed: true }), { _id: 1, n: 5, a: { b: 5, c: 2 }, x: { y: 'new' }, m: 1 });
  assert.deepEqual(EJSON.serialize(before, { relaxed: true }).gone, true, 'the document read is not changed');
});

test('an undo shows what it restores, never the values', () => {
  const id = EJSON.stringify(1, { relaxed: false });
  assert.equal(undoStatement({ db: 'shop', collection: 'orders', id, before: null, after: '{}' }), 'deleteOne("shop", "orders", {"_id":1}) <the document the change inserted>');
  assert.match(undoStatement({ db: 'shop', collection: 'orders', id, before: '{"secret": 1}', after: '{}' }), /^replaceOne\("shop", "orders", \{"_id":1\}, <the document before the change>\)$/);
  assert.doesNotMatch(undoStatement({ db: 'shop', collection: 'orders', id, before: '{"secret": 1}', after: null }), /secret/);
});
