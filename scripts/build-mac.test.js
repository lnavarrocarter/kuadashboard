'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const path = require('node:path');
const { mergeManifests, sqliteBinary } = require('./build-mac');

test('merges x64 and arm64 update files while keeping x64 as the default path', () => {
  const merged = mergeManifests(
    {
      version: '1.11.3', files: [{ url: 'KuaDashboard-1.11.3-mac.zip', sha512: 'x64' }],
      path: 'KuaDashboard-1.11.3-mac.zip', sha512: 'x64', releaseDate: '2026-08-11T10:00:00Z',
    },
    {
      version: '1.11.3', files: [{ url: 'KuaDashboard-1.11.3-arm64-mac.zip', sha512: 'arm64' }],
      path: 'KuaDashboard-1.11.3-arm64-mac.zip', sha512: 'arm64', releaseDate: '2026-08-11T10:01:00Z',
    },
  );
  assert.deepEqual(merged.files.map(file => file.url), [
    'KuaDashboard-1.11.3-mac.zip', 'KuaDashboard-1.11.3-arm64-mac.zip',
  ]);
  assert.equal(merged.path, 'KuaDashboard-1.11.3-mac.zip');
  assert.equal(merged.sha512, 'x64');
  assert.equal(merged.releaseDate, '2026-08-11T10:01:00Z');
});
test('checks the SQLite binary the app loads: compiled first, else the prebuilt one for the architecture', () => {
  const app = '/dist/mac/KuaDashboard.app';
  const module = path.join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'better-sqlite3');
  const compiled = path.join(module, 'build', 'Release', 'better_sqlite3.node');
  const only = files => file => files.includes(file);
  assert.equal(sqliteBinary(app, 'x86_64', only([compiled, path.join(module, 'prebuilds', 'darwin-x64.node')])), compiled);
  // better-sqlite3 13 ships prebuilt binaries and compiles nothing.
  assert.equal(sqliteBinary(app, 'x86_64', only([path.join(module, 'prebuilds', 'darwin-x64.node')])), path.join(module, 'prebuilds', 'darwin-x64.node'));
  assert.equal(sqliteBinary(app, 'arm64', only([path.join(module, 'prebuilds', 'darwin-arm64.node')])), path.join(module, 'prebuilds', 'darwin-arm64.node'));
  assert.throws(() => sqliteBinary(app, 'arm64', only([path.join(module, 'prebuilds', 'darwin-x64.node')])), /No better-sqlite3 binary for arm64/);
});
