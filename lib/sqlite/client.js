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
 *
 * Writes (#549, level 3): only when the connection allows changes to the file (DB_SQLITE_WRITES),
 * for a change a person reviewed. writeSession opens the file writable in its own process, which
 * takes only BEGIN IMMEDIATE, COMMIT, ROLLBACK, SELECT and one INSERT, UPDATE or DELETE at a time
 * (lib/databases/sqlWrites.js and edits.js check them first). A session that ends without COMMIT
 * rolls back. With backup, KUA first copies the file (VACUUM INTO) to its data folder, keeping the
 * last BACKUPS_KEPT copies of each file, so a person can go back to it whatever the change did.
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
const BACKUPS_KEPT = 5;
// A bigger file is changed without a copy: the answer says so.
const MAX_BACKUP_BYTES = 2 * 1024 * 1024 * 1024;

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

// The writer: one file, opened writable, for reviewed changes only. It runs one statement at a time
// and refuses anything but a transaction's own statements, reads and one INSERT, UPDATE or DELETE.
const WRITER_SOURCE = `
let db;
const ALLOWED = /^\\s*(BEGIN IMMEDIATE|COMMIT|ROLLBACK|SELECT|INSERT|UPDATE|DELETE)\\b/i;
process.on('disconnect', () => { try { if (db && db.inTransaction) db.prepare('ROLLBACK').run(); db && db.close(); } catch {} process.exit(0); });
process.on('message', message => {
  if (message.open) {
    try {
      const Database = require(message.open.module);
      db = new Database(message.open.file, { fileMustExist: true, timeout: message.open.busyMs });
      db.defaultSafeIntegers(true);
      let backup = null;
      if (message.open.backup) {
        db.prepare('VACUUM INTO ?').run(message.open.backup);
        backup = message.open.backup;
      }
      process.send({ ready: true, version: String(db.prepare('SELECT sqlite_version()').pluck().get()), backup });
    } catch (error) {
      process.send({ ready: false, error: { message: error.message, code: error.code } });
    }
    return;
  }
  if (message.end) {
    try { if (db && db.inTransaction) db.prepare('ROLLBACK').run(); } catch {}
    try { db && db.close(); } catch {}
    process.send({ id: message.id, rows: [] });
    return;
  }
  const { id, sql, params } = message;
  try {
    if (!ALLOWED.test(sql)) throw Object.assign(new Error('KUA writes with one INSERT, UPDATE or DELETE in a transaction'), { code: 'KUA_NOT_READ' });
    const statement = db.prepare(sql);
    if (statement.reader) {
      const rows = statement.all(params || []);
      const fields = statement.columns().map(column => ({ name: column.name, column: column.column || null, table: column.table || null }));
      process.send({ id, rows, count: rows.length, fields });
    } else {
      const info = statement.run(params || []);
      process.send({ id, rows: [], count: info.changes });
    }
  } catch (error) {
    process.send({ id, error: { message: error.message, code: error.code } });
  }
});
`;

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
function spawnReader(file, { timeoutMs = STATEMENT_TIMEOUT_MS, busyMs = BUSY_TIMEOUT_MS, writer = false, backup = null } = {}) {
  return new Promise((resolve, reject) => {
    // 'advanced' serialization carries BigInt and binary values as they are.
    const child = spawnProcess(process.execPath, [`--max-old-space-size=${MAX_READER_HEAP_MB}`, '-e', writer ? WRITER_SOURCE : READER_SOURCE], {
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
    // Copying a big file takes longer than a statement.
    const openTimer = setTimeout(() => end(refuse(backup ? 'KUA could not copy the file in time: nothing was changed' : 'SQLite did not open the file in time', 'timeout')), backup ? Math.max(timeoutMs, 10 * 60 * 1000) : timeoutMs);
    child.on('error', error => end(refuse(`KUA could not start the SQLite reader: ${error.code || error.message}`, 'failed')));
    child.on('exit', (code, signal) => end(refuse(signal === 'SIGKILL' || code === null ? 'The SQLite reader stopped' : 'The SQLite reader ran out of memory or stopped; read fewer rows', 'failed')));
    child.on('message', message => {
      if (message.ready !== undefined) {
        clearTimeout(openTimer);
        if (!message.ready) { end(sqliteError(message.error)); return; }
        opened = true;
        resolve({
          version: message.version,
          backup: message.backup || null,
          request(body) {
            if (ended) return Promise.reject(refuse('The SQLite session has ended', 'failed'));
            const id = ++sequence;
            return new Promise((answer, fail) => {
              const timer = setTimeout(() => end(refuse('The statement ran past the time limit', 'timeout')), timeoutMs);
              pending.set(id, { resolve: answer, reject: fail, timer });
              child.send({ ...body, id });
            });
          },
          // A writer rolls back what it did not commit before it goes.
          close: async () => {
            if (writer && !ended) {
              const id = ++sequence;
              await new Promise(done => { const timer = setTimeout(done, 2000); pending.set(id, { resolve: done, reject: done, timer }); child.send({ end: true, id }); });
            }
            end(refuse('The SQLite session has ended', 'failed'));
          },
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
    child.send({ open: { module: require.resolve('better-sqlite3'), file, busyMs, backup } });
  });
}

/** Where KUA keeps the copies of the SQLite files it changes. */
const backupDir = (env = process.env) => path.join(env.KUA_DATA_DIR || path.join(os.homedir(), '.kuadashboard'), 'sqlite-backups');

/** A new copy's path for this file, after removing the oldest beyond BACKUPS_KEPT - 1. */
function nextBackup(file, { dir = backupDir(), now = new Date() } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const crypto = require('node:crypto');
  const tag = crypto.createHash('sha256').update(file.path).digest('hex').slice(0, 10);
  const base = file.name.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 80);
  const prefix = `${base}.${tag}.`;
  const kept = fs.readdirSync(dir).filter(name => name.startsWith(prefix) && name.endsWith('.db')).sort();
  for (const name of kept.slice(0, Math.max(0, kept.length - (BACKUPS_KEPT - 1)))) {
    try { fs.unlinkSync(path.join(dir, name)); } catch { /* gone already */ }
  }
  return path.join(dir, `${prefix}${now.toISOString().replace(/[:.]/g, '-')}.db`);
}

function createSqliteClient(profile, { spawn = spawnReader, dataDirs, timeoutMs = STATEMENT_TIMEOUT_MS, backups = {} } = {}) {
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

  /**
   * A session that may change the file, for a change a person reviewed. backup: copy the file first.
   * fn(query, server) — query(sql, params, { withCount }) answers rows, or { rows, count }.
   */
  async function writeSession(fn, { backup = false } = {}) {
    if (!profile.writer?.user) throw refuse('This SQLite connection does not allow changes: the person allows them in the connection\'s settings', 'no_writer');
    const file = checkFile(profile.file, dataDirs ? { dataDirs } : {});
    if (!file.writable) throw refuse(`KUA may not write ${file.name}: check its permissions`, 'forbidden');
    const copy = backup && file.sizeBytes <= MAX_BACKUP_BYTES ? nextBackup(file, backups) : null;
    const writer = await spawn(file.path, { timeoutMs, writer: true, backup: copy });
    try {
      const query = async (sql, params = [], { withCount = false } = {}) => {
        const answer = await writer.request({ sql, params: params.map(value => (typeof value === 'boolean' ? Number(value) : value)) });
        const rows = (answer.rows || []).map(plainRow);
        return withCount ? { rows, count: Number(answer.count ?? rows.length) } : rows;
      };
      return await fn(query, { version: writer.version, engine: 'sqlite', file, backup: writer.backup || null, backupSkipped: Boolean(backup && !copy) });
    } finally {
      await writer.close();
    }
  }

  return {
    engine: 'sqlite',
    session,
    writeSession,
    // The person's viewer reads the same way: there is no other user to read as.
    viewerSession: session,
    testConnection: () => session(async (query, server) => ({ version: server.version, engine: server.engine })),
  };
}

module.exports = { BACKUPS_KEPT, BUSY_TIMEOUT_MS, STATEMENT_TIMEOUT_MS, backupDir, checkFile, nextBackup, createSqliteClient, kuaDataDirs, spawnReader, sqliteError };
