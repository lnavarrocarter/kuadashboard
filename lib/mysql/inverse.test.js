'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { buildInverse } = require('./inverse');
const { createUndoStore } = require('./undoStore');
const { parseWriteStatement } = require('./writeStatement');

const table = { schema: 'shop', name: 'orders' };
const columns = [{ name: 'id' }, { name: 'note' }, { name: 'total' }, { name: 'double_id', generated: true }];

test('a DELETE comes back as one INSERT of the rows as they were', () => {
  const inverse = buildInverse({ kind: 'delete', table, columns, primaryKey: ['id'], before: [[1, "it's", '9.50', 2], [2, null, '1.00', 4]] });
  assert.equal(inverse.sql, "INSERT INTO `shop`.`orders` (`id`, `note`, `total`) VALUES (1, 'it\\'s', '9.50'), (2, NULL, '1.00')");
  assert.equal(inverse.rows, 2);
  assert.equal(parseWriteStatement(inverse.sql, { generated: true }).kind, 'insert');
});

test('an UPDATE comes back as one UPDATE of the columns it changed, by primary key', () => {
  const inverse = buildInverse({ kind: 'update', table, columns, primaryKey: ['id'], before: [[1, 'a', '9.50', 2], [2, 'b', '1.00', 4]], after: [[2, 'b', '2.00', 4], [1, 'a', '10.50', 2]] });
  assert.equal(inverse.sql, "UPDATE `shop`.`orders` SET `total` = CASE WHEN (`id`) = (1) THEN '9.50' WHEN (`id`) = (2) THEN '1.00' ELSE `total` END WHERE (`id`) IN ((1), (2))");
  assert.equal(parseWriteStatement(inverse.sql, { generated: true }).kind, 'update');
  const binary = buildInverse({ kind: 'update', table, columns, primaryKey: ['id'], before: [[1, Buffer.from([0, 255]), '1', 2]], after: [[1, null, '1', 2]] });
  assert.match(binary.sql, /X'00ff'/);
});

test('values KUA cannot write back as they were are refused', () => {
  assert.deepEqual(buildInverse({ kind: 'delete', table, columns, primaryKey: ['id'], before: [[1, { role: 'admin' }, '1', 2]] }), { unavailable: 'unsupported_values' });
  assert.deepEqual(buildInverse({ kind: 'delete', table, columns, primaryKey: ['id'], before: [[1, { x: 1, y: 2 }, '1', 2]] }), { unavailable: 'unsupported_values' });
  assert.deepEqual(buildInverse({ kind: 'update', table, columns, primaryKey: ['id'], before: [[1, '{"a":1}', '1', 2]], after: [[1, [1, 2], '1', 2]] }), { unavailable: 'unsupported_values' });
  assert.match(buildInverse({ kind: 'delete', table, columns, primaryKey: ['id'], before: [[1, '{"role": "admin"}', '1', 2]] }).sql, /'\{\\"role\\": \\"admin\\"\}'/, 'JSON as text');
});

test('no undo when KUA cannot find the rows again', () => {
  assert.deepEqual(buildInverse({ kind: 'update', table, columns, primaryKey: [], before: [[1, 'a', '1', 2]], after: [] }), { unavailable: 'no_primary_key' });
  assert.deepEqual(buildInverse({ kind: 'update', table, columns, primaryKey: ['id'], before: [[1, 'a', '1', 2]], after: [[9, 'a', '1', 2]] }), { unavailable: 'primary_key_changed' });
  assert.deepEqual(buildInverse({ kind: 'delete', table, columns, primaryKey: ['id'], before: [] }), { unavailable: 'no_rows' });
  assert.deepEqual(buildInverse({ kind: 'delete', table, columns, before: Array.from({ length: 1001 }, (_, id) => [id, 'x', '1', 0]) }), { unavailable: 'too_many_rows' });
});

test('the undo is sealed: no value in clear on disk, bound to its change', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-undo-'));
  try {
    const key = crypto.randomBytes(32);
    const store = createUndoStore({ directory, loadKey: () => key });
    const id = crypto.randomUUID();
    const other = crypto.randomUUID();
    store.save(id, { sql: "INSERT INTO t VALUES ('TOPSECRET')" });
    assert.deepEqual(store.load(id), { sql: "INSERT INTO t VALUES ('TOPSECRET')" });
    assert.ok(!fs.readFileSync(path.join(directory, `${id}.undo`)).includes('TOPSECRET'));
    assert.equal((fs.statSync(path.join(directory, `${id}.undo`)).mode & 0o777), 0o600);
    fs.copyFileSync(path.join(directory, `${id}.undo`), path.join(directory, `${other}.undo`));
    assert.equal(store.load(other), null, 'a file moved to another change does not open');
    assert.equal(createUndoStore({ directory, loadKey: () => crypto.randomBytes(32) }).load(id), null, 'another key does not open it');
    assert.throws(() => store.load('../../etc/passwd'), /Invalid change id/);
    const later = createUndoStore({ directory, loadKey: () => key, now: () => Date.now() + 31 * 24 * 60 * 60 * 1000 });
    assert.equal(later.load(id), null, 'expired after 30 days');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});
