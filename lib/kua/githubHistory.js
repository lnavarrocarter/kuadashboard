'use strict';
/**
 * lib/kua/githubHistory.js
 * Everything the GitHub tab has read (#238), kept on this computer: workflow runs, deployments, pull
 * requests and snapshots of coverage and code scanning, by repository. Each read of GitHub covers
 * only the last week; what was read before stays here, so a longer period comes from this history.
 * Nothing is deleted. It never leaves this computer (no sync, no export).
 */

const path = require('path');

const FILE = 'github-history.sqlite3';

function createGithubHistory({ dataDir = null, Database = require('better-sqlite3') } = {}) {
  let db = null;
  // Opened on first use: a computer that never reads GitHub gets no file.
  function open() {
    if (db) return db;
    db = new Database(dataDir ? path.join(dataDir, FILE) : ':memory:');
    if (dataDir) db.pragma('journal_mode = WAL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS github_items (
        repository TEXT NOT NULL, kind TEXT NOT NULL, key TEXT NOT NULL, at TEXT NOT NULL, data TEXT NOT NULL,
        PRIMARY KEY (repository, kind, key)
      );
      CREATE INDEX IF NOT EXISTS github_items_by_time ON github_items (repository, kind, at);
      CREATE TABLE IF NOT EXISTS github_coverage (
        repository TEXT NOT NULL, kind TEXT NOT NULL, since INTEGER NOT NULL, read_at INTEGER NOT NULL,
        PRIMARY KEY (repository, kind)
      );`);
    return db;
  }
  const key = repository => repository.toLowerCase();

  return {
    /** Adds or updates items; an item read again replaces what was kept of it. */
    save(repository, kind, items) {
      if (!items.length) return;
      const statement = open().prepare(`INSERT INTO github_items (repository, kind, key, at, data) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT (repository, kind, key) DO UPDATE SET at = excluded.at, data = excluded.data`);
      open().transaction(() => {
        for (const item of items) statement.run(key(repository), kind, String(item.key), item.at, JSON.stringify(item.data));
      })();
    },
    /** Items of one kind from `since` (ISO), newest first. */
    list(repository, kind, since) {
      return open().prepare('SELECT data FROM github_items WHERE repository = ? AND kind = ? AND at >= ? ORDER BY at DESC')
        .all(key(repository), kind, since).map(row => JSON.parse(row.data));
    },
    latest(repository, kind) {
      const row = open().prepare('SELECT data FROM github_items WHERE repository = ? AND kind = ? ORDER BY at DESC LIMIT 1').get(key(repository), kind);
      return row ? JSON.parse(row.data) : null;
    },
    /** Since when the history of a repository has every item of a kind ("runs", "pulls"), and when it was last read. */
    reads(repository, kind) {
      const row = open().prepare('SELECT since, read_at AS readAt FROM github_coverage WHERE repository = ? AND kind = ?').get(key(repository), kind);
      return row || null;
    },
    setReads(repository, kind, { since, readAt }) {
      open().prepare(`INSERT INTO github_coverage (repository, kind, since, read_at) VALUES (?, ?, ?, ?)
        ON CONFLICT (repository, kind) DO UPDATE SET since = excluded.since, read_at = excluded.read_at`).run(key(repository), kind, since, readAt);
    },
    close() { db?.close(); db = null; },
  };
}

module.exports = { createGithubHistory };
