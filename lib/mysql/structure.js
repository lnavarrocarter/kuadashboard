'use strict';
/**
 * lib/mysql/structure.js
 * Level 1 reads of a MySQL / MariaDB server (#531): structure and health, never the rows of a
 * user table nor the text or values of a running query. Everything comes from information_schema
 * and performance_schema.
 *
 *   readOverview(session)          server, schemas and their tables (sizes, estimated rows, engine)
 *   readSchema(session, schema)    columns, indexes and foreign keys of one schema
 *   readHealth(session)            server status, processes, lock waits, slowest query digests
 *
 * `session` is createMysqlClient(...).session. Each section carries { available, reason } so a
 * privilege the user lacks hides that section only.
 */

const { mysqlError } = require('./client');

const SYSTEM_SCHEMAS = Object.freeze(['information_schema', 'mysql', 'performance_schema', 'sys']);
const MAX_TABLES = 5000;
const MAX_COLUMNS = 20000;
const MAX_PROCESSES = 200;
const MAX_LOCK_WAITS = 50;
const MAX_DIGESTS = 25;
const SCHEMA_NAME = /^[^\u0000/\\.]{1,64}$/;

const num = value => (value == null || value === '' ? null : Number(value));
const picoToMs = value => (value == null ? null : Math.round(Number(value) / 1e6) / 1000);

async function section(read) {
  try {
    return { available: true, ...(await read()) };
  } catch (error) {
    const failed = mysqlError(error);
    // A missing performance_schema table or a disabled one is not a failure of the connection.
    const reason = failed.mysqlCode === 'ER_NO_SUCH_TABLE' || failed.mysqlCode === 'ER_BAD_DB_ERROR' ? 'not_supported' : failed.kind;
    return { available: false, reason, error: failed.message, items: [] };
  }
}

const notSystem = `NOT IN (${SYSTEM_SCHEMAS.map(() => '?').join(', ')})`;

async function readOverview(session) {
  return session(async (query, server) => {
    const schemas = await section(async () => {
      const rows = await query(`SELECT SCHEMA_NAME AS name, DEFAULT_CHARACTER_SET_NAME AS charset, DEFAULT_COLLATION_NAME AS collation
        FROM information_schema.SCHEMATA WHERE SCHEMA_NAME ${notSystem} ORDER BY SCHEMA_NAME`, SYSTEM_SCHEMAS);
      return { items: rows.map(row => ({ name: row.name, charset: row.charset, collation: row.collation })) };
    });
    const tables = await section(async () => {
      const rows = await query(`SELECT TABLE_SCHEMA AS schemaName, TABLE_NAME AS name, TABLE_TYPE AS type, ENGINE AS engine,
          TABLE_ROWS AS estimatedRows, DATA_LENGTH AS dataBytes, INDEX_LENGTH AS indexBytes, DATA_FREE AS freeBytes,
          TABLE_COLLATION AS collation, CREATE_TIME AS createdAt, UPDATE_TIME AS updatedAt
        FROM information_schema.TABLES WHERE TABLE_SCHEMA ${notSystem}
        ORDER BY TABLE_SCHEMA, TABLE_NAME LIMIT ${MAX_TABLES + 1}`, SYSTEM_SCHEMAS);
      return {
        truncated: rows.length > MAX_TABLES,
        items: rows.slice(0, MAX_TABLES).map(row => ({
          schema: row.schemaName,
          name: row.name,
          type: row.type === 'VIEW' ? 'view' : 'table',
          engine: row.engine || null,
          estimatedRows: num(row.estimatedRows),
          dataBytes: num(row.dataBytes),
          indexBytes: num(row.indexBytes),
          freeBytes: num(row.freeBytes),
          collation: row.collation || null,
          createdAt: row.createdAt || null,
          updatedAt: row.updatedAt || null,
        })),
      };
    });
    // Per-schema totals, so the tree shows sizes before a schema is opened.
    if (schemas.available && tables.available) {
      for (const schema of schemas.items) {
        const own = tables.items.filter(table => table.schema === schema.name);
        schema.tables = own.length;
        schema.dataBytes = own.reduce((sum, table) => sum + (table.dataBytes || 0), 0);
        schema.indexBytes = own.reduce((sum, table) => sum + (table.indexBytes || 0), 0);
      }
    }
    return { server: { version: server.version, engine: server.engine }, schemas, tables };
  });
}

async function readSchema(session, schema) {
  if (typeof schema !== 'string' || !SCHEMA_NAME.test(schema) || SYSTEM_SCHEMAS.includes(schema.toLowerCase())) {
    throw Object.assign(new Error('Unknown or system schema'), { kind: 'invalid_schema' });
  }
  return session(async query => {
    const columns = await section(async () => {
      const rows = await query(`SELECT TABLE_NAME AS tableName, COLUMN_NAME AS name, ORDINAL_POSITION AS position, COLUMN_TYPE AS type,
          IS_NULLABLE AS nullable, COLUMN_KEY AS columnKey, EXTRA AS extra, COLUMN_DEFAULT AS defaultValue, COLUMN_COMMENT AS comment
        FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ?
        ORDER BY TABLE_NAME, ORDINAL_POSITION LIMIT ${MAX_COLUMNS + 1}`, [schema]);
      return {
        truncated: rows.length > MAX_COLUMNS,
        items: rows.slice(0, MAX_COLUMNS).map(row => ({
          table: row.tableName,
          name: row.name,
          position: num(row.position),
          type: row.type,
          nullable: row.nullable === 'YES',
          key: row.columnKey || null,
          extra: row.extra || null,
          default: row.defaultValue ?? null,
          comment: row.comment || null,
        })),
      };
    });
    const indexes = await section(async () => {
      const rows = await query(`SELECT TABLE_NAME AS tableName, INDEX_NAME AS name, NON_UNIQUE AS nonUnique, SEQ_IN_INDEX AS seq,
          COLUMN_NAME AS columnName, INDEX_TYPE AS indexType, CARDINALITY AS cardinality
        FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ?
        ORDER BY TABLE_NAME, INDEX_NAME, SEQ_IN_INDEX`, [schema]);
      const byKey = new Map();
      for (const row of rows) {
        const key = `${row.tableName}\u0000${row.name}`;
        if (!byKey.has(key)) {
          byKey.set(key, { table: row.tableName, name: row.name, unique: Number(row.nonUnique) === 0, primary: row.name === 'PRIMARY', type: row.indexType, columns: [], cardinality: num(row.cardinality) });
        }
        const index = byKey.get(key);
        // An expression index has no column name.
        index.columns.push(row.columnName || '(expression)');
        index.cardinality = num(row.cardinality) ?? index.cardinality;
      }
      return { items: [...byKey.values()] };
    });
    const foreignKeys = await section(async () => {
      const rows = await query(`SELECT k.CONSTRAINT_NAME AS name, k.TABLE_NAME AS tableName, k.COLUMN_NAME AS columnName,
          k.REFERENCED_TABLE_SCHEMA AS refSchema, k.REFERENCED_TABLE_NAME AS refTable, k.REFERENCED_COLUMN_NAME AS refColumn,
          r.UPDATE_RULE AS onUpdate, r.DELETE_RULE AS onDelete
        FROM information_schema.KEY_COLUMN_USAGE k
        JOIN information_schema.REFERENTIAL_CONSTRAINTS r
          ON r.CONSTRAINT_SCHEMA = k.CONSTRAINT_SCHEMA AND r.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND r.TABLE_NAME = k.TABLE_NAME
        WHERE k.TABLE_SCHEMA = ? AND k.REFERENCED_TABLE_NAME IS NOT NULL
        ORDER BY k.TABLE_NAME, k.CONSTRAINT_NAME, k.ORDINAL_POSITION`, [schema]);
      const byKey = new Map();
      for (const row of rows) {
        const key = `${row.tableName}\u0000${row.name}`;
        if (!byKey.has(key)) {
          byKey.set(key, { name: row.name, table: row.tableName, columns: [], references: { schema: row.refSchema, table: row.refTable, columns: [] }, onUpdate: row.onUpdate, onDelete: row.onDelete });
        }
        const fk = byKey.get(key);
        fk.columns.push(row.columnName);
        fk.references.columns.push(row.refColumn);
      }
      return { items: [...byKey.values()] };
    });
    return { schema, columns, indexes, foreignKeys };
  });
}

const LOCK_WAITS_SQL = {
  // MySQL 8: performance_schema.data_lock_waits, joined to the transactions for the thread ids.
  mysql: `SELECT r.trx_mysql_thread_id AS waitingId, b.trx_mysql_thread_id AS blockingId,
      TIMESTAMPDIFF(SECOND, r.trx_wait_started, NOW()) AS waitSeconds, l.OBJECT_SCHEMA AS schemaName, l.OBJECT_NAME AS tableName, l.LOCK_MODE AS lockMode
    FROM performance_schema.data_lock_waits w
    JOIN information_schema.INNODB_TRX r ON r.trx_id = w.REQUESTING_ENGINE_TRANSACTION_ID
    JOIN information_schema.INNODB_TRX b ON b.trx_id = w.BLOCKING_ENGINE_TRANSACTION_ID
    LEFT JOIN performance_schema.data_locks l ON l.ENGINE_LOCK_ID = w.REQUESTING_ENGINE_LOCK_ID
    ORDER BY waitSeconds DESC LIMIT ${MAX_LOCK_WAITS}`,
  // MariaDB keeps the InnoDB lock tables in information_schema.
  mariadb: `SELECT r.trx_mysql_thread_id AS waitingId, b.trx_mysql_thread_id AS blockingId,
      TIMESTAMPDIFF(SECOND, r.trx_wait_started, NOW()) AS waitSeconds, NULL AS schemaName, l.lock_table AS tableName, l.lock_mode AS lockMode
    FROM information_schema.INNODB_LOCK_WAITS w
    JOIN information_schema.INNODB_TRX r ON r.trx_id = w.requesting_trx_id
    JOIN information_schema.INNODB_TRX b ON b.trx_id = w.blocking_trx_id
    LEFT JOIN information_schema.INNODB_LOCKS l ON l.lock_id = w.requested_lock_id
    ORDER BY waitSeconds DESC LIMIT ${MAX_LOCK_WAITS}`,
};

const STATUS_NAMES = ['Uptime', 'Threads_connected', 'Threads_running', 'Questions', 'Slow_queries', 'Aborted_connects'];
const VARIABLE_NAMES = ['max_connections', 'read_only', 'innodb_buffer_pool_size', 'performance_schema'];

async function readHealth(session) {
  return session(async (query, server) => {
    const status = await section(async () => {
      // SHOW works on both engines, and with performance_schema off (the MariaDB default).
      const like = [...STATUS_NAMES, ...VARIABLE_NAMES].map(name => `'${name}'`).join(', ');
      const rows = [...await query(`SHOW GLOBAL STATUS WHERE Variable_name IN (${like})`), ...await query(`SHOW GLOBAL VARIABLES WHERE Variable_name IN (${like})`)]
        .map(row => ({ name: row.Variable_name, value: row.Value }));
      const values = Object.fromEntries(rows.map(row => [String(row.name).toLowerCase(), row.value]));
      const flag = value => (value == null ? null : ['on', '1'].includes(String(value).toLowerCase()));
      return {
        uptimeSeconds: num(values.uptime),
        threadsConnected: num(values.threads_connected),
        threadsRunning: num(values.threads_running),
        maxConnections: num(values.max_connections),
        questions: num(values.questions),
        slowQueries: num(values.slow_queries),
        abortedConnects: num(values.aborted_connects),
        bufferPoolBytes: num(values.innodb_buffer_pool_size),
        readOnly: flag(values.read_only),
        performanceSchema: flag(values.performance_schema),
      };
    });
    const processes = await section(async () => {
      // Never INFO: that column is the text of the running statement, with its values.
      const rows = await query(`SELECT ID AS id, USER AS user, HOST AS host, DB AS db, COMMAND AS command, TIME AS seconds, STATE AS state
        FROM information_schema.PROCESSLIST WHERE COMMAND <> 'Daemon' ORDER BY TIME DESC LIMIT ${MAX_PROCESSES}`);
      return { items: rows.map(row => ({ id: num(row.id), user: row.user, host: row.host, db: row.db || null, command: row.command, seconds: num(row.seconds), state: row.state || null })) };
    });
    const lockWaits = await section(async () => {
      const rows = await query(LOCK_WAITS_SQL[server.engine]);
      return {
        items: rows.map(row => {
          // MariaDB names the table as `schema`.`table` in one column.
          const quoted = /^`((?:[^`]|``)+)`\.`((?:[^`]|``)+)`$/.exec(row.tableName || '');
          const unquote = name => name.replace(/``/g, '`');
          return {
            waitingId: num(row.waitingId),
            blockingId: num(row.blockingId),
            waitSeconds: num(row.waitSeconds),
            schema: row.schemaName || (quoted ? unquote(quoted[1]) : null),
            table: quoted ? unquote(quoted[2]) : (row.tableName || null),
            lockMode: row.lockMode || null,
          };
        }),
      };
    });
    // With performance_schema off its tables exist but stay empty: say why instead of "none".
    const slowQueries = status.available && status.performanceSchema === false
      ? { available: false, reason: 'performance_schema_off', error: 'performance_schema is off on this server', items: [] }
      : await section(async () => {
      // DIGEST_TEXT is normalized by the server: literals are replaced with ?, so no values leave.
      const rows = await query(`SELECT SCHEMA_NAME AS schemaName, DIGEST AS digest, DIGEST_TEXT AS text, COUNT_STAR AS calls,
          SUM_TIMER_WAIT AS totalWait, AVG_TIMER_WAIT AS avgWait, MAX_TIMER_WAIT AS maxWait,
          SUM_ROWS_EXAMINED AS rowsExamined, SUM_ROWS_SENT AS rowsSent, SUM_NO_INDEX_USED AS noIndexUsed, LAST_SEEN AS lastSeen
        FROM performance_schema.events_statements_summary_by_digest
        WHERE DIGEST_TEXT IS NOT NULL AND (SCHEMA_NAME IS NULL OR SCHEMA_NAME ${notSystem})
        ORDER BY SUM_TIMER_WAIT DESC LIMIT ${MAX_DIGESTS}`, SYSTEM_SCHEMAS);
      return {
        items: rows.map(row => ({
          schema: row.schemaName || null,
          digest: row.digest,
          text: row.text,
          calls: num(row.calls),
          totalMs: picoToMs(row.totalWait),
          avgMs: picoToMs(row.avgWait),
          maxMs: picoToMs(row.maxWait),
          rowsExamined: num(row.rowsExamined),
          rowsSent: num(row.rowsSent),
          noIndexUsed: num(row.noIndexUsed),
          lastSeen: row.lastSeen || null,
        })),
      };
      });
    return { server: { version: server.version, engine: server.engine }, status, processes, lockWaits, slowQueries };
  });
}

module.exports = { SYSTEM_SCHEMAS, readHealth, readOverview, readSchema };
