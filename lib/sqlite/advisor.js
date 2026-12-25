'use strict';
/**
 * lib/sqlite/advisor.js
 * Deterministic findings for a SQLite file (#549), with the same shape as the other advisors
 * ({ findings, passed, sources }). Level 1: the file's structure and its page counts; never rows.
 *
 *   readSqliteAdvisorFacts(session)   overview, the main schema and the file's health
 *   evaluateSqliteAdvisor({ facts })
 *
 * SQLite keeps no statement statistics, so the checks are about the structure: foreign keys
 * without an index, redundant indexes, tables without a key, free pages, a WAL that grew, and
 * missing ANALYZE statistics. Suggestions are for the person to review; KUA does not run them.
 */

const { readHealth, readOverview, readSchema, SCHEMA } = require('./structure');

const MAX_ITEMS = 20;
const MB = 1024 * 1024;
const FREE_SHARE = 0.25;
const FREE_MIN_BYTES = 10 * MB;
const WAL_MIN_BYTES = 64 * MB;
const STATS_MIN_BYTES = 10 * MB;

function finding(id, severity, category, { params = {}, items = [], suggestions = [] } = {}) {
  return { id, severity, category, params, count: items.length, items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS, suggestions: suggestions.slice(0, MAX_ITEMS) };
}

const quote = name => `"${String(name).replace(/"/g, '""')}"`;

async function readSqliteAdvisorFacts(session) {
  const overview = await readOverview(session);
  const schema = await readSchema(session, SCHEMA);
  const health = await readHealth(session);
  return { overview, schema, health };
}

/** Whether some index (or the table's key) starts with these columns, in any order. */
const covered = (indexes, columns) => indexes.some(index => columns.length <= index.columns.length
  && columns.every(column => index.columns.slice(0, columns.length).includes(column)));

function evaluateSqliteAdvisor({ facts }) {
  const findings = [];
  const passed = [];
  const sources = [];
  const check = (id, result) => (result ? findings.push(result) : passed.push(id));
  const { overview, schema, health } = facts;
  const tables = overview.tables?.available ? overview.tables.items.filter(table => table.type === 'table' && table.engine !== 'virtual') : [];
  const indexes = schema.indexes?.available ? schema.indexes.items : [];
  const indexesOf = table => indexes.filter(index => index.table === table);

  // ── Indexes ─────────────────────────────────────────────────────────────────
  // A foreign key with no index on the child's columns: deleting or updating a parent row reads
  // the whole child table, and joins from the parent do too.
  const unindexed = (schema.foreignKeys?.available ? schema.foreignKeys.items : [])
    .filter(key => key.columns.length && !covered(indexesOf(key.table), key.columns))
    .map(key => ({ table: key.table, columns: key.columns.join(', '), references: `${key.references.table}(${key.references.columns.join(', ')})` }));
  check('sqlite_fk_without_index', unindexed.length ? finding('sqlite_fk_without_index', 'medium', 'indexes', {
    items: unindexed,
    suggestions: unindexed.map(item => `CREATE INDEX ${quote(`${item.table}_${item.columns.split(', ').join('_')}`)} ON ${quote(item.table)} (${item.columns.split(', ').map(quote).join(', ')})`),
  }) : null);

  // An index whose columns start another index of the same table: the longer one serves the same lookups.
  const redundant = [];
  for (const index of indexes.filter(item => !item.unique && !item.primary && !item.where && item.type !== 'ROWID')) {
    const wider = indexesOf(index.table).find(other => other !== index && !other.where && other.columns.length >= index.columns.length
      && index.columns.every((column, position) => other.columns[position] === column) && (other.columns.length > index.columns.length || other.unique));
    if (wider) redundant.push({ table: index.table, index: index.name, coveredBy: wider.name });
  }
  check('sqlite_redundant_index', redundant.length ? finding('sqlite_redundant_index', 'low', 'indexes', {
    items: redundant, suggestions: redundant.map(item => `DROP INDEX ${quote(item.index)}`),
  }) : null);

  // A table with no primary key: its rows have no stable name, so the viewer cannot edit them and
  // VACUUM may renumber their rowid.
  const keyless = tables.filter(table => !indexesOf(table.name).some(index => index.primary)).map(table => ({ table: table.name, estimatedRows: table.estimatedRows }));
  check('sqlite_no_primary_key', keyless.length ? finding('sqlite_no_primary_key', 'low', 'tables', { items: keyless }) : null);

  // ── File ────────────────────────────────────────────────────────────────────
  const status = health.status?.available ? health.status : null;
  if (status) {
    // Free pages stay in the file until VACUUM gives them back.
    const freeHigh = status.freeBytes >= FREE_MIN_BYTES && status.fileBytes && status.freeBytes / status.fileBytes >= FREE_SHARE;
    check('sqlite_free_pages', freeHigh ? finding('sqlite_free_pages', 'low', 'configuration', {
      params: { share: Math.round((status.freeBytes / status.fileBytes) * 100) },
      items: [{ freeBytes: status.freeBytes, fileBytes: status.fileBytes, freePages: status.freePages }],
      suggestions: ['VACUUM'],
    }) : null);
    // A WAL bigger than the file: a reader kept it from being checkpointed, and every read pays for it.
    const walHigh = status.walBytes >= WAL_MIN_BYTES && status.walBytes >= status.fileBytes;
    check('sqlite_big_wal', walHigh ? finding('sqlite_big_wal', 'medium', 'configuration', {
      items: [{ walBytes: status.walBytes, fileBytes: status.fileBytes }],
      suggestions: ['PRAGMA wal_checkpoint(TRUNCATE)'],
    }) : null);
    // Without ANALYZE the planner guesses how selective each index is.
    const noStats = overview.tables?.available && !overview.tables.statistics && status.fileBytes >= STATS_MIN_BYTES && tables.length > 0;
    check('sqlite_no_statistics', noStats ? finding('sqlite_no_statistics', 'low', 'queries', {
      items: [{ fileBytes: status.fileBytes, tables: tables.length }],
      suggestions: ['PRAGMA optimize'],
    }) : null);
  } else sources.push({ id: 'file', reason: 'failed' });

  if (!schema.indexes?.available || !schema.foreignKeys?.available) sources.push({ id: 'structure', reason: 'failed' });
  const rank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
  return { findings, passed, sources, server: overview.server, uptimeSeconds: 0 };
}

module.exports = { evaluateSqliteAdvisor, readSqliteAdvisorFacts };
