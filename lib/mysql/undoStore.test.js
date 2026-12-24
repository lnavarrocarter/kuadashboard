'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createUndoStore } = require('./undoStore');

test('a deleted connection takes its sealed undo records with it, and only those (#556)', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-undo-'));
  try {
    const key = crypto.randomBytes(32);
    const undo = createUndoStore({ directory, loadKey: () => key });
    const [a, b, c] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
    undo.save(a, { kind: 'viewer-edits', profileId: 'gone', edits: [] });
    undo.save(b, { kind: 'viewer-edits', profileId: 'kept', edits: [] });
    undo.save(c, { kind: 'inverse', sql: 'x' });
    fs.writeFileSync(path.join(directory, 'not-an-id.undo'), 'junk');

    assert.equal(undo.removeWhere(record => record.kind === 'viewer-edits' && record.profileId === 'gone'), 1);
    assert.equal(undo.load(a), null);
    assert.ok(undo.load(b));
    undo.remove(c);
    assert.equal(undo.load(c), null);
    undo.remove(c);
    assert.ok(fs.existsSync(path.join(directory, 'not-an-id.undo')), 'files it does not own are left alone');
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
});

test('removeWhere on a directory not created yet removes nothing', () => {
  const undo = createUndoStore({ directory: path.join(os.tmpdir(), `kua-undo-missing-${process.pid}-${Date.now()}`), loadKey: () => crypto.randomBytes(32) });
  assert.equal(undo.removeWhere(() => true), 0);
});
