'use strict';
/**
 * lib/sqlite/structure.js
 * Level 1 reads of a SQLite file (#549) with the shapes of lib/mysql/structure.js, so the Databases
 * view, the ER diagram, the data viewer and the MCP tools show it as they show MySQL and
 * PostgreSQL. Everything comes from sqlite_schema, the PRAGMA table functions and, for sizes, the
 * dbstat table; never the rows of a user table.
 *
 * A SQLite file has one schema KUA shows, "main". Row counts are estimates from sqlite_stat1 (what
 * ANALYZE leaves), or unknown: KUA does not COUNT(*) a table to show its size.
 */

const { sqliteError } = require('./client');

const SCHEMA = 'main';
const MAX_TABLES = 5000;
const MAX_COLUMNS = 20000;
const NOT_INTERNAL = column => `substr(${column}, 1, 7) <> 'sqlite_'`;

const num = value => (value == null || value === '' ? null : Number(value));

async function section(read) {
  try {
    return { available: true, ...(await read()) };
  } catch (error) {
    const failed = sqliteError(error);
    return { available: false, reason: failed.kind === 'failed' ? 'not_supported' : failed.kind, error: failed.message, items: [] };
  }
}

/** Pages of each table and index, when this SQLite has dbstat; null when it does not. */
async function sizes(query) {
  try {
    const rows = await query('SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name');
    return new Map(rows.map(row => [row.name, num(row.bytes)]));
  } catch { return null; }
}

/** Rows ANALYZE counted per table (the first number of sqlite_stat1.stat). */
async function estimates(query) {
  try {
    const rows = await query('SELECT tbl, MAX(CAST(stat AS INTEGER)) AS estimate FROM sqlite_stat1 GROUP BY tbl');
    return new Map(rows.map(row => [row.tbl, num(row.estimate)]));
  } catch { return new Map(); }
}

async function readOverview(session) {
  return session(async (query, server) => {
    const tables = await section(async () => {
      const rows = await query(`SELECT name, type, wr AS "withoutRowid", strict FROM pragma_table_list
        WHERE schema = 'main' AND type IN ('table', 'view', 'virtual') AND ${NOT_INTERNAL('name')}
        ORDER BY name LIMIT ${MAX_TABLES + 1}`);
      const indexes = await query(`SELECT name, tbl_name AS "tableName" FROM sqlite_schema WHERE type = 'index'`);
      const bytes = await sizes(query);
      const counted = await estimates(query);
      const indexBytes = table => (bytes ? indexes.filter(index => index.tableName === table).reduce((sum, index) => sum + (bytes.get(index.name) || 0), 0) : null);
      return {
        truncated: rows.length > MAX_TABLES,
        statistics: counted.size > 0,
        items: rows.slice(0, MAX_TABLES).map(row => ({
          schema: SCHEMA,
          name: row.name,
          type: row.type === 'view' ? 'view' : 'table',
          engine: row.type === 'virtual' ? 'virtual' : row.withoutRowid ? 'without rowid' : row.strict ? 'strict' : null,
          estimatedRows: counted.has(row.name) ? counted.get(row.name) : null,
          dataBytes: row.type === 'table' && bytes ? (bytes.get(row.name) ?? null) : null,
          indexBytes: row.type === 'table' ? indexBytes(row.name) : null,
          freeBytes: null,
          collation: null,
          createdAt: null,
          updatedAt: null,
        })),
      };
    });
    const schemas = await section(async () => {
      const [{ encoding = null } = {}] = await query('PRAGMA encoding');
      const own = tables.available ? tables.items : [];
      return {
        items: [{
          name: SCHEMA,
          charset: encoding,
          collation: null,
          tables: tables.available ? own.length : null,
          dataBytes: own.reduce((sum, table) => sum + (table.dataBytes || 0), 0),
          indexBytes: own.reduce((sum, table) => sum + (table.indexBytes || 0), 0),
        }],
      };
    });
    return { server: { version: server.version, engine: 'sqlite' }, file: fileOf(server), schemas, tables };
  });
}

// The file's name and sizes; its folder stays on this computer.
const fileOf = server => ({ name: server.file.name, sizeBytes: server.file.sizeBytes, walBytes: server.file.walBytes, writable: server.file.writable });

async function readSchema(session, schema) {
  if (schema !== SCHEMA) throw Object.assign(new Error('A SQLite file has one schema: main'), { kind: 'invalid_schema' });
  return session(async query => {
    const tableSql = new Map((await query(`SELECT name, sql FROM sqlite_schema WHERE type = 'table'`)).map(row => [row.name, String(row.sql || '')]));
    const indexRows = await section(async () => {
      const rows = await query(`SELECT m.name AS "tableName", il.name, il."unique" AS "isUnique", il.origin, il.partial, ii.seqno, ii.name AS "columnName",
          (SELECT sql FROM sqlite_schema s WHERE s.type = 'index' AND s.name = il.name) AS sql
        FROM pragma_table_list m JOIN pragma_index_list(m.name, 'main') il JOIN pragma_index_xinfo(il.name, 'main') ii
        WHERE m.schema = 'main' AND m.type = 'table' AND ${NOT_INTERNAL('m.name')} AND ii.key = 1
        ORDER BY m.name, il.name, ii.seqno`);
      const byName = new Map();
      for (const row of rows) {
        const key = `${row.tableName}\u0000${row.name}`;
        if (!byName.has(key)) {
          const where = row.partial ? /\bWHERE\b([\s\S]*)$/i.exec(String(row.sql || ''))?.[1]?.trim() : null;
          byName.set(key, { table: row.tableName, name: row.name, unique: Boolean(row.isUnique), primary: row.origin === 'pk', type: 'BTREE', columns: [], cardinality: null, ...(where ? { where } : {}) });
        }
        byName.get(key).columns.push(row.columnName ?? '(expression)');
      }
      return { items: [...byName.values()] };
    });
    const columns = await section(async () => {
      const rows = await query(`SELECT t.name AS "tableName", c.cid, c.name, c.type, c."notnull" AS "notNull", c.dflt_value AS "defaultValue", c.pk, c.hidden
        FROM pragma_table_list t JOIN pragma_table_xinfo(t.name, 'main') c
        WHERE t.schema = 'main' AND t.type IN ('table', 'view', 'virtual') AND ${NOT_INTERNAL('t.name')} AND c.hidden <> 1
        ORDER BY t.name, c.cid LIMIT ${MAX_COLUMNS + 1}`);
      const indexes = indexRows.available ? indexRows.items : [];
      const firstOf = (table, test) => indexes.some(index => index.table === table && test(index) && index.columns[0]);
      return {
        truncated: rows.length > MAX_COLUMNS,
        items: rows.slice(0, MAX_COLUMNS).map(row => {
          const sql = tableSql.get(row.tableName) || '';
          // INTEGER PRIMARY KEY is the rowid: SQLite gives it the next number.
          const rowid = row.pk === 1 && /^integer$/i.test(String(row.type || '')) && !rows.some(other => other.tableName === row.tableName && other.pk > 1) && !/WITHOUT\s+ROWID/i.test(sql);
          const isUnique = firstOf(row.tableName, index => index.unique && !index.primary && index.columns[0] === row.name);
          const isIndexed = firstOf(row.tableName, index => !index.unique && index.columns[0] === row.name);
          return {
            table: row.tableName,
            name: row.name,
            position: num(row.cid) + 1,
            type: row.type || null,
            nullable: !row.notNull && !(row.pk > 0 && rowid),
            key: row.pk > 0 ? 'PRI' : isUnique ? 'UNI' : isIndexed ? 'MUL' : null,
            extra: row.hidden === 2 ? 'generated virtual' : row.hidden === 3 ? 'generated stored' : rowid ? (/AUTOINCREMENT/i.test(sql) ? 'autoincrement' : 'rowid') : null,
            default: row.defaultValue ?? null,
            comment: null,
            ...(row.pk > 0 ? { primaryPosition: num(row.pk) } : {}),
          };
        }),
      };
    });
    // A rowid table's INTEGER PRIMARY KEY has no index of its own: it is the table's key.
    if (indexRows.available && columns.available) {
      const tablesWithKey = new Set(indexRows.items.filter(index => index.primary).map(index => index.table));
      const keys = new Map();
      for (const column of columns.items) {
        if (!column.primaryPosition || tablesWithKey.has(column.table)) continue;
        if (!keys.has(column.table)) keys.set(column.table, []);
        keys.get(column.table).push(column);
      }
      for (const [table, keyColumns] of keys) {
        indexRows.items.push({ table, name: 'PRIMARY', unique: true, primary: true, type: 'ROWID', columns: keyColumns.sort((a, b) => a.primaryPosition - b.primaryPosition).map(column => column.name), cardinality: null });
      }
      for (const column of columns.items) delete column.primaryPosition;
    }
    const foreignKeys = await section(async () => {
      const rows = await query(`SELECT m.name AS "tableName", fk.id, fk.seq, fk."table" AS "refTable", fk."from" AS "fromColumn", fk."to" AS "toColumn", fk.on_update AS "onUpdate", fk.on_delete AS "onDelete"
        FROM pragma_table_list m JOIN pragma_foreign_key_list(m.name, 'main') fk
        WHERE m.schema = 'main' AND m.type = 'table' AND ${NOT_INTERNAL('m.name')}
        ORDER BY m.name, fk.id, fk.seq`);
      const keyOf = table => (indexRows.available ? indexRows.items.find(index => index.table === table && index.primary)?.columns || [] : []);
      const byId = new Map();
      for (const row of rows) {
        const key = `${row.tableName}\u0000${row.id}`;
        if (!byId.has(key)) byId.set(key, { name: `fk_${row.tableName}_${row.id}`, table: row.tableName, columns: [], references: { schema: SCHEMA, table: row.refTable, columns: [] }, onUpdate: row.onUpdate, onDelete: row.onDelete });
        const item = byId.get(key);
        item.columns.push(row.fromColumn);
        // REFERENCES parent with no column list points at the parent's primary key.
        item.references.columns.push(row.toColumn ?? keyOf(row.refTable)[item.columns.length - 1] ?? null);
      }
      return { items: [...byId.values()] };
    });
    return { schema: SCHEMA, columns, indexes: indexRows, foreignKeys };
  });
}

const notSupported = what => ({ available: false, reason: 'not_supported', error: `SQLite has no ${what}`, items: [] });

async function readHealth(session) {
  return session(async (query, server) => {
    const status = await section(async () => {
      const value = async pragma => {
        const [row = {}] = await query(`PRAGMA ${pragma}`);
        return Object.values(row)[0] ?? null;
      };
      const pageSize = num(await value('page_size'));
      const pages = num(await value('page_count'));
      const freePages = num(await value('freelist_count'));
      return {
        sqlite: true,
        fileBytes: server.file.sizeBytes,
        walBytes: server.file.walBytes,
        writable: server.file.writable,
        pageSize,
        pages,
        freePages,
        freeBytes: pageSize !== null && freePages !== null ? pageSize * freePages : null,
        journalMode: String(await value('journal_mode') || '').toLowerCase() || null,
        autoVacuum: ['none', 'full', 'incremental'][num(await value('auto_vacuum'))] || null,
        encoding: await value('encoding'),
        userVersion: num(await value('user_version')),
        // KUA reads the file read-only, whatever the file allows.
        readOnly: true,
        uptimeSeconds: null,
        threadsConnected: null,
        threadsRunning: null,
        maxConnections: null,
      };
    });
    return {
      server: { version: server.version, engine: 'sqlite' },
      file: fileOf(server),
      status,
      processes: notSupported('server processes'),
      lockWaits: notSupported('lock waits KUA can list'),
      slowQueries: notSupported('statement statistics'),
    };
  });
}

module.exports = { SCHEMA, readHealth, readOverview, readSchema };
