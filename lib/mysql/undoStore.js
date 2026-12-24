'use strict';
/**
 * lib/mysql/undoStore.js
 * The statements that undo applied MySQL changes (#539). They carry the rows as they were, with
 * their real values, so they are sealed like KUA's other secrets: AES-256-GCM with a random key
 * in the OS keychain (or, without one, a key file wrapped with the vault passphrase), one file per
 * change, bound to it through the GCM additional data. They never go to the plan file, the audit
 * log or an agent. Kept for UNDO_TTL_MS; losing the key only loses the undo.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const UNDO_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_FILES = 500;
const IV_LEN = 12;
const TAG_LEN = 16;
const KEYRING_SERVICE = 'kuadashboard';
const KEYRING_ACCOUNT = 'mysql-undo-key';
const ID = /^[0-9a-f-]{36}$/;

function keyFromKeyring(Entry = require('@napi-rs/keyring').Entry) {
  const entry = require('../keyringEntry').createPersistentEntry(KEYRING_SERVICE, KEYRING_ACCOUNT, { Entry });
  const stored = entry.getPassword();
  if (stored) return Buffer.from(stored, 'base64');
  const key = crypto.randomBytes(32);
  entry.setPassword(key.toString('base64'));
  if (entry.getPassword() !== key.toString('base64')) throw new Error('keychain write was not persisted');
  return key;
}

function keyFromFile(directory) {
  const { encrypt, decrypt } = require('../crypto');
  const { resolvePassphrase } = require('../credentialStore');
  const file = path.join(directory, 'undo.key');
  if (fs.existsSync(file)) return Buffer.from(decrypt(fs.readFileSync(file, 'utf8'), resolvePassphrase()), 'base64');
  const key = crypto.randomBytes(32);
  fs.writeFileSync(file, encrypt(key.toString('base64'), resolvePassphrase()), { mode: 0o600 });
  return key;
}

/**
 * @param directory  where the sealed files live (KUA data dir / mysql-undo)
 * @param loadKey    () → 32-byte key; the keychain, else the wrapped key file
 */
function createUndoStore({ directory, loadKey = null, now = () => Date.now() }) {
  let key = null;
  const ensure = () => {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!key) {
      if (loadKey) key = loadKey();
      else {
        try { key = keyFromKeyring(); } catch (error) {
          console.warn('[mysql-undo] OS keychain unavailable, using a passphrase-wrapped key file:', error.message);
          key = keyFromFile(directory);
        }
      }
    }
    return key;
  };
  const fileOf = id => {
    if (!ID.test(String(id))) throw Object.assign(new Error('Invalid change id'), { kind: 'invalid_query' });
    return path.join(directory, `${id}.undo`);
  };
  const aad = id => Buffer.from(`kua-mysql-undo|${id}`);

  function prune() {
    const files = fs.readdirSync(directory).filter(name => name.endsWith('.undo'))
      .map(name => ({ name, at: fs.statSync(path.join(directory, name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    files.forEach((file, index) => {
      if (index >= MAX_FILES || now() - file.at > UNDO_TTL_MS) fs.rmSync(path.join(directory, file.name), { force: true });
    });
  }

  return {
    /** Seals { sql, rows, … } for change `id`. */
    save(id, record) {
      const secret = ensure();
      const iv = crypto.randomBytes(IV_LEN);
      const cipher = crypto.createCipheriv('aes-256-gcm', secret, iv, { authTagLength: TAG_LEN });
      cipher.setAAD(aad(id));
      const body = Buffer.concat([cipher.update(JSON.stringify(record), 'utf8'), cipher.final()]);
      fs.writeFileSync(fileOf(id), Buffer.concat([iv, cipher.getAuthTag(), body]), { mode: 0o600 });
      try { prune(); } catch { /* pruning is best effort */ }
    },
    /** Deletes the record of `id`, if any. */
    remove(id) {
      fs.rmSync(fileOf(id), { force: true });
    },
    /** Deletes every record `test` matches (a deleted connection's, #556). Unreadable ones stay until they expire. */
    removeWhere(test) {
      if (!fs.existsSync(directory)) return 0;
      let removed = 0;
      for (const name of fs.readdirSync(directory).filter(item => item.endsWith('.undo'))) {
        const id = name.slice(0, -'.undo'.length);
        if (!ID.test(id)) continue;
        const record = this.load(id);
        if (record && test(record)) { this.remove(id); removed += 1; }
      }
      return removed;
    },
    /** The record of change `id`, or null when there is none (expired, never kept, or tampered). */
    load(id) {
      const file = fileOf(id);
      if (!fs.existsSync(file)) return null;
      if (now() - fs.statSync(file).mtimeMs > UNDO_TTL_MS) return null;
      try {
        const buffer = fs.readFileSync(file);
        const decipher = crypto.createDecipheriv('aes-256-gcm', ensure(), buffer.subarray(0, IV_LEN), { authTagLength: TAG_LEN });
        decipher.setAAD(aad(id));
        decipher.setAuthTag(buffer.subarray(IV_LEN, IV_LEN + TAG_LEN));
        return JSON.parse(Buffer.concat([decipher.update(buffer.subarray(IV_LEN + TAG_LEN)), decipher.final()]).toString('utf8'));
      } catch { return null; }
    },
  };
}

/** In memory, for tests. */
function memoryUndoStore() {
  const records = new Map();
  return {
    save: (id, record) => records.set(id, JSON.parse(JSON.stringify(record))),
    load: id => records.get(id) || null,
    remove: id => { records.delete(id); },
    removeWhere(test) {
      let removed = 0;
      for (const [id, record] of records) if (test(record)) { records.delete(id); removed += 1; }
      return removed;
    },
  };
}

module.exports = { UNDO_TTL_MS, createUndoStore, memoryUndoStore };
