'use strict';
/**
 * lib/sqlite/client.js
 * A local SQLite file (#549), opened read-only. better-sqlite3 runs synchronously and SQLite cannot
 * be interrupted from JavaScript, so each session opens the file in a small child process (KUA's
 * own Node or Electron binary, with ELECTRON_RUN_AS_NODE): a slow statement never blocks KUA, and
 * one that runs past the time limit ends with its process (SIGKILL). The reader opens the file with
 * readonly and query_only, so nothing it runs changes the file, its journal or its WAL; a file
 * another program is writing is read as it was at its last commit.
 *
 * Before opening, KUA checks the path: absolute, a regular file (links resolved), a SQLite
 * database by its header, and never one of KUA's own databases (KUA_DATA_DIR or ~/.kuadashboard).
 * The session hands the structure readers query(sql, params, options), as the other clients do.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn: spawnProcess } = require('node:child_process');

const STATEMENT_TIMEOUT_MS = 15 * 1000;
// How long SQLite waits for a lock another program holds before it answers "busy".
const BUSY_TIMEOUT_MS = 2000;
const MAX_READER_HEAP_MB = 512;
const HEADER = Buffer.from('SQLite format 3\u0000', 'latin1');

const refuse = (message, kind = 'invalid_profile') => Object.assign(new Error(message), { kind });

/** KUA's own data folders: their databases are never opened as a connection. */
const kuaDataDirs = (env = process.env) => [env.KUA_DATA_DIR, path.join(os.homedir(), '.kuadashboard')].filter(Boolean);

const inside = (child, parent) => {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
};
const realOrResolved = file => {
  try { return fs.realpathSync.native(file); } catch { return path.resolve(file); }
};

/** The file a connection opens: { path, name, sizeBytes, walBytes, writable }, or why not. */
function checkFile(file, { dataDirs = kuaDataDirs() } = {}) {
  if (typeof file !== 'string' || !file.trim()) throw refuse('Choose the SQLite file');
  if (file.includes('\u0000') || file.length > 4096) throw refuse('That is not a file path');
  if (!path.isAbsolute(file)) throw refuse('The SQLite file needs an absolute path');
  // KUA's own folders first, so a path there says nothing about which files exist.
  const ownData = target => dataDirs.some(dir => inside(target, path.resolve(dir)) || inside(target, realOrResolved(dir)));
  if (ownData(path.resolve(file))) throw refuse('KUA does not open its own databases', 'forbidden');
  let real;
  try { real = fs.realpathSync.native(file); } catch { throw refuse(`${file} does not exist`, 'not_found'); }
  if (ownData(real)) throw refuse('KUA does not open its own databases', 'forbidden');
  const stat = fs.statSync(real);
  if (!stat.isFile()) throw refuse(`${path.basename(real)} is not a file`);
  const header = Buffer.alloc(HEADER.length);
  let read = 0;
  try {
    const fd = fs.openSync(real, 'r');
    try { read = fs.readSync(fd, header, 0, HEADER.length, 0); } finally { fs.closeSync(fd); }
  } catch (error) {
    throw refuse(`KUA cannot read ${path.basename(real)}: ${error.code === 'EACCES' || error.code === 'EPERM' ? 'permission denied' : error.code || 'failed'}`, 'forbidden');
  }
  if (read < HEADER.length || !header.equals(HEADER)) throw refuse(`${path.basename(real)} is not a SQLite database`);
  let walBytes = null;
  try { walBytes = fs.statSync(`${real}-wal`).size; } catch { /* no WAL file */ }
  let writable = true;
  try { fs.accessSync(real, fs.constants.W_OK); } catch { writable = false; }
  return { path: real, name: path.basename(real), sizeBytes: stat.size, walBytes, writable };
}

/** A SQLite error as KUA's kinds; the message of a statement error is for the person only. */
function sqliteError(error) {
  if (error?.kind && !error.sqliteCode) return error;
  const code = String(error?.code || '');
  const message = String(error?.message || 'SQLite failed');
  if (code === 'KUA_NOT_READ') return Object.assign(new Error(message), { kind: 'invalid_query' });
  if (/^SQLITE_(BUSY|LOCKED)/.test(code)) return Object.assign(new Error('Another program holds a lock on the file; try again in a moment'), { kind: 'busy', sqliteCode: code });
  if (/^SQLITE_(NOTADB|CORRUPT)/.test(code)) return Object.assign(new Error('The file is not a SQLite database or is damaged'), { kind: 'invalid_profile', sqliteCode: code });
  if (/^SQLITE_(CANTOPEN|PERM|AUTH)/.test(code)) return Object.assign(new Error('SQLite cannot open the file: check that KUA may read it and its folder'), { kind: 'forbidden', sqliteCode: code });
  if (/^SQLITE_READONLY/.test(code)) return Object.assign(new Error('KUA opens SQLite files read-only'), { kind: 'forbidden', sqliteCode: code });
  if (code === 'SQLITE_INTERRUPT') return Object.assign(new Error('The statement ran past the time limit'), { kind: 'timeout', sqliteCode: code });
  // Syntax, an unknown table or column: the person's to fix. The message names the statement's own
  // parts, never stored values, but agents and the audit log get the code only.
  return Object.assign(new Error(`SQLite refused the statement (${code || 'SQLITE_ERROR'})`), { kind: 'failed', sqliteCode: code || 'SQLITE_ERROR', serverMessage: message });
}

// The reader: one file, opened read-only; it runs the statements the session sends, one at a time.
// A guarded statement (the person's SQL editor) must read rows and change nothing.
const READER_SOURCE = `
let db;
process.on('disconnect', () => process.exit(0));
process.on('message', message => {
  if (message.open) {
    try {
      const Database = require(message.open.module);
      db = new Database(message.open.file, { readonly: true, fileMustExist: true, timeout: message.open.busyMs });
      db.pragma('query_only = ON');
      db.defaultSafeIntegers(true);
      process.send({ ready: true, version: String(db.prepare('SELECT sqlite_version()').pluck().get()) });
    } catch (error) {
      process.send({ ready: false, error: { message: error.message, code: error.code } });
    }
    return;
  }
  const { id, sql, params, rowsAsArray, withFields, guard, max } = message;
  try {
    const statement = db.prepare(sql);
    if (!statement.reader || (guard && !statement.readonly)) {
      throw Object.assign(new Error('Only statements that read rows run here'), { code: 'KUA_NOT_READ' });
    }
    if (rowsAsArray) statement.raw(true);
    let rows;
    if (max) {
      rows = [];
      for (const row of statement.iterate(params || [])) {
        rows.push(row);
        if (rows.length >= max) break;
      }
    } else {
      rows = statement.all(params || []);
    }
    const fields = withFields ? statement.columns().map(column => ({ name: column.name, column: column.column || null, type: column.type || null, table: column.table || null })) : undefined;
    process.send({ id, rows, fields });
  } catch (error) {
    process.send({ id, error: { message: error.message, code: error.code } });
  }
});
`;

/** Values as the readers expect them: integers as numbers (text past 2^53), blobs as Buffers. */
function plain(value) {
  if (typeof value === 'bigint') return value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(value) : value.toString();
  if (value instanceof Uint8Array && !Buffer.isBuffer(value)) return Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  return value;
}
const plainRow = row => {
  if (Array.isArray(row)) return row.map(plain);
  if (row && typeof row === 'object') return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, plain(value)]));
  return plain(row);
};

/** Starts a reader process on the file: { version, request(message), close() }. */
function spawnReader(file, { timeoutMs = STATEMENT_TIMEOUT_MS, busyMs = BUSY_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    // 'advanced' serialization carries BigInt and binary values as they are.
    const child = spawnProcess(process.execPath, [`--max-old-space-size=${MAX_READER_HEAP_MB}`, '-e', READER_SOURCE], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
    });
    const pending = new Map();
    let sequence = 0;
    let ended = false;
    let opened = false;
    const end = error => {
      if (ended) return;
      ended = true;
      clearTimeout(openTimer);
      for (const { reject: fail, timer } of pending.values()) { clearTimeout(timer); fail(error); }
      pending.clear();
      if (!opened) reject(error);
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    };
    const openTimer = setTimeout(() => end(refuse('SQLite did not open the file in time', 'timeout')), timeoutMs);
    child.on('error', error => end(refuse(`KUA could not start the SQLite reader: ${error.code || error.message}`, 'failed')));
    child.on('exit', (code, signal) => end(refuse(signal === 'SIGKILL' || code === null ? 'The SQLite reader stopped' : 'The SQLite reader ran out of memory or stopped; read fewer rows', 'failed')));
    child.on('message', message => {
      if (message.ready !== undefined) {
        clearTimeout(openTimer);
        if (!message.ready) { end(sqliteError(message.error)); return; }
        opened = true;
        resolve({
          version: message.version,
          request(body) {
            if (ended) return Promise.reject(refuse('The SQLite session has ended', 'failed'));
            const id = ++sequence;
            return new Promise((answer, fail) => {
              const timer = setTimeout(() => end(refuse('The statement ran past the time limit', 'timeout')), timeoutMs);
              pending.set(id, { resolve: answer, reject: fail, timer });
              child.send({ ...body, id });
            });
          },
          close: () => end(refuse('The SQLite session has ended', 'failed')),
        });
        return;
      }
      const waiting = pending.get(message.id);
      if (!waiting) return;
      pending.delete(message.id);
      clearTimeout(waiting.timer);
      if (message.error) waiting.reject(sqliteError(message.error));
      else waiting.resolve(message);
    });
    child.send({ open: { module: require.resolve('better-sqlite3'), file, busyMs } });
  });
}

function createSqliteClient(profile, { spawn = spawnReader, dataDirs, timeoutMs = STATEMENT_TIMEOUT_MS } = {}) {
  async function session(fn) {
    const file = checkFile(profile.file, dataDirs ? { dataDirs } : {});
    const reader = await spawn(file.path, { timeoutMs });
    try {
      // guard: the statement must read rows and change nothing (the person's SQL). max: stop after
      // that many rows, so a SELECT without LIMIT never reads a whole table into memory.
      const query = async (sql, params = [], { withFields = false, rowsAsArray = false, guard = false, max = 0 } = {}) => {
        const answer = await reader.request({ sql, params: params.map(value => (typeof value === 'boolean' ? Number(value) : value)), withFields, rowsAsArray, guard, max });
        const rows = (answer.rows || []).map(plainRow);
        return withFields ? { rows, fields: answer.fields || [] } : rows;
      };
      return await fn(query, { version: reader.version, engine: 'sqlite', file });
    } finally {
      reader.close();
    }
  }

  return {
    engine: 'sqlite',
    session,
    // The person's viewer reads the same way: there is no other user to read as.
    viewerSession: session,
    testConnection: () => session(async (query, server) => ({ version: server.version, engine: server.engine })),
  };
}

module.exports = { BUSY_TIMEOUT_MS, STATEMENT_TIMEOUT_MS, checkFile, createSqliteClient, kuaDataDirs, spawnReader, sqliteError };
