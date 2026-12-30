'use strict';
/**
 * lib/mssql/structure.js
 * Level 1 reads of a SQL Server database (#627): structure and health in the shapes of
 * lib/postgres/structure.js, so the Databases view, the ER diagram and the MCP tools show every
 * SQL engine alike. Never the rows of a user table nor the text of another session's statement:
 * everything comes from the catalog views (sys.*) and the dynamic management views (sys.dm_*).
 *
 * A "schema" is a schema of the connected database (MYSQL_DATABASE, the login's default database
 * otherwise). Each section carries { available, reason } so a permission the user lacks hides that
 * section only. The read user needs VIEW DEFINITION on the database for the structure and VIEW
 * SERVER STATE (VIEW DATABASE STATE on Azure SQL) for health; no access to the tables' rows.
 *
 * The statements of sys.dm_exec_query_stats keep their literal values: KUA replaces every string,
 * number and binary literal with ? (normalizeStatement) and keeps only statements that read or
 * change rows, so a password in CREATE LOGIN or a value in a WHERE never leaves this module.
 */

const { mssqlError } = require('./client');

const SYSTEM_SCHEMAS = Object.freeze(['sys', 'INFORMATION_SCHEMA', 'guest']);
const MAX_TABLES = 5000;
const MAX_COLUMNS = 20000;
const MAX_PROCESSES = 200;
const MAX_LOCK_WAITS = 50;
const MAX_DIGESTS = 25;
// Lists of names come as FOR JSON PATH: [{"n":"id"},{"n":"at"}].
const namesOf = json => { try { return (JSON.parse(json || '[]') || []).map(item => item.n).filter(Boolean); } catch { return []; } };
const SCHEMA_NAME = /^[^\u0000\]]{1,128}$/;

const num = value => (value == null || value === '' ? null : Number(value));
const ACTIONS = { NO_ACTION: 'NO ACTION', CASCADE: 'CASCADE', SET_NULL: 'SET NULL', SET_DEFAULT: 'SET DEFAULT' };
// Fixed schemas of database roles (db_owner, db_datareader…) hold no user objects.
const USER_SCHEMA = column => `${column} NOT IN ('sys', 'INFORMATION_SCHEMA', 'guest') AND ${column} NOT LIKE 'db[_]%'`;
const isSystemSchema = name => SYSTEM_SCHEMAS.includes(name) || /^db_/i.test(name);

async function section(read) {
  try {
    return { available: true, ...(await read()) };
  } catch (error) {
    const failed = mssqlError(error);
    return { available: false, reason: failed.kind === 'forbidden' ? 'forbidden' : failed.mssqlCode === 208 ? 'not_supported' : failed.kind, error: failed.message, items: [] };
  }
}

/** A column's type as SQL Server writes it: nvarchar(50), decimal(10,2), datetime2(3), varchar(max). */
const TYPE_SQL = `CASE
    WHEN t.name IN ('varchar', 'char', 'varbinary', 'binary') THEN t.name + '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length AS varchar(10)) END + ')'
    WHEN t.name IN ('nvarchar', 'nchar') THEN t.name + '(' + CASE WHEN c.max_length = -1 THEN 'max' ELSE CAST(c.max_length / 2 AS varchar(10)) END + ')'
    WHEN t.name IN ('decimal', 'numeric') THEN t.name + '(' + CAST(c.precision AS varchar(10)) + ',' + CAST(c.scale AS varchar(10)) + ')'
    WHEN t.name IN ('datetime2', 'time', 'datetimeoffset') THEN t.name + '(' + CAST(c.scale AS varchar(10)) + ')'
    ELSE t.name END`;

/**
 * A statement with its literal values replaced by ?, or null when it is not one KUA keeps (it does
 * not read or change rows, so it could carry a password or a setting).
 */
function normalizeStatement(text) {
  let body = String(text || '');
  // A parameterized batch starts with its declarations: (@p1 int,@p2 nvarchar(10))SELECT …
  body = body.replace(/^\s*\((@[\w]+\s+[^)]*?(\([^)]*\))?[^)]*?)\)\s*/, '');
  body = body
    .replace(/--[^\n]*/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/N?'(?:[^']|'')*'/g, '?')
    .replace(/\b0x[0-9a-fA-F]+\b/g, '?')
    .replace(/(?<![\w@#$\]])[-+]?\d+(\.\d+)?([eE][-+]?\d+)?\b/g, '?')
    .replace(/\s+/g, ' ')
    .trim();
  if (!/^(\(\s*)*(select|insert|update|delete|merge|with)\b/i.test(body)) return null;
  // A string that did not close (a statement cut by the server) could leave a value behind.
  if (body.includes("'")) return null;
  return body.slice(0, 2000);
}

async function readOverview(session) {
  return session(async (query, server) => {
    const schemas = await section(async () => {
      const rows = await query(`SELECT s.name, CAST(DATABASEPROPERTYEX(DB_NAME(), 'Collation') AS nvarchar(128)) AS collation
        FROM sys.schemas s WHERE ${USER_SCHEMA('s.name')} ORDER BY s.name`);
      return { items: rows.map(row => ({ name: row.name, charset: null, collation: row.collation || null })) };
    });
    const tables = await section(async () => {
      const rows = await query(`SELECT TOP (${MAX_TABLES + 1}) s.name AS schemaName, o.name, o.type, o.create_date AS createdAt, o.modify_date AS updatedAt,
          (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = o.object_id AND p.index_id IN (0, 1)) AS estimatedRows,
          CAST(ep.value AS nvarchar(400)) AS comment
        FROM sys.objects o
        JOIN sys.schemas s ON s.schema_id = o.schema_id
        LEFT JOIN sys.extended_properties ep ON ep.major_id = o.object_id AND ep.minor_id = 0 AND ep.class = 1 AND ep.name = 'MS_Description'
        WHERE o.type IN ('U', 'V') AND o.is_ms_shipped = 0 AND ${USER_SCHEMA('s.name')}
        ORDER BY s.name, o.name`);
      // Sizes need VIEW DATABASE STATE: without it the tables are listed without them.
      let sizes = new Map();
      try {
        const sized = await query(`SELECT ps.object_id AS id, OBJECT_SCHEMA_NAME(ps.object_id) AS schemaName, OBJECT_NAME(ps.object_id) AS name,
            SUM(CASE WHEN ps.index_id IN (0, 1) THEN ps.used_page_count ELSE 0 END) * 8192 AS dataBytes,
            SUM(CASE WHEN ps.index_id > 1 THEN ps.used_page_count ELSE 0 END) * 8192 AS indexBytes,
            SUM(ps.reserved_page_count - ps.used_page_count) * 8192 AS freeBytes
          FROM sys.dm_db_partition_stats ps GROUP BY ps.object_id`);
        sizes = new Map(sized.map(row => [`${row.schemaName}.${row.name}`, row]));
      } catch { /* listed without sizes */ }
      return {
        truncated: rows.length > MAX_TABLES,
        items: rows.slice(0, MAX_TABLES).map(row => {
          const size = sizes.get(`${row.schemaName}.${row.name}`);
          return {
            schema: row.schemaName,
            name: row.name,
            type: String(row.type).trim() === 'V' ? 'view' : 'table',
            engine: null,
            estimatedRows: num(row.estimatedRows),
            dataBytes: num(size?.dataBytes),
            indexBytes: num(size?.indexBytes),
            freeBytes: num(size?.freeBytes),
            collation: null,
            createdAt: row.createdAt || null,
            updatedAt: row.updatedAt || null,
            ...(row.comment ? { comment: row.comment } : {}),
          };
        }),
      };
    });
    if (schemas.available && tables.available) {
      for (const schema of schemas.items) {
        const own = tables.items.filter(table => table.schema === schema.name);
        schema.tables = own.length;
        schema.dataBytes = own.reduce((sum, table) => sum + (table.dataBytes || 0), 0);
        schema.indexBytes = own.reduce((sum, table) => sum + (table.indexBytes || 0), 0);
      }
      // Schemas of database roles and users with nothing in them are not worth a tree entry.
      schemas.items = schemas.items.filter(schema => schema.tables || schema.name === 'dbo');
    }
    return { server: { version: server.version, engine: server.engine, flavor: server.flavor, edition: server.edition, database: server.database }, schemas, tables };
  });
}

async function readSchema(session, schema) {
  if (typeof schema !== 'string' || !SCHEMA_NAME.test(schema) || isSystemSchema(schema)) {
    throw Object.assign(new Error('Unknown or system schema'), { kind: 'invalid_schema' });
  }
  return session(async query => {
    const columns = await section(async () => {
      const rows = await query(`SELECT TOP (${MAX_COLUMNS + 1}) o.name AS tableName, c.name, c.column_id AS position, ${TYPE_SQL} AS type, c.is_nullable AS nullable,
          dc.definition AS defaultValue, c.is_identity AS isIdentity, c.is_computed AS isComputed, c.generated_always_type AS generatedAlways, cc.is_persisted AS isPersisted,
          CAST(ep.value AS nvarchar(400)) AS comment,
          CASE WHEN EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
            WHERE ic.object_id = c.object_id AND ic.column_id = c.column_id AND i.is_primary_key = 1) THEN 1 ELSE 0 END AS isPrimary,
          CASE WHEN EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
            WHERE ic.object_id = c.object_id AND ic.column_id = c.column_id AND ic.key_ordinal = 1 AND i.is_unique = 1 AND i.is_primary_key = 0) THEN 1 ELSE 0 END AS isUnique,
          CASE WHEN EXISTS (SELECT 1 FROM sys.index_columns ic JOIN sys.indexes i ON i.object_id = ic.object_id AND i.index_id = ic.index_id
            WHERE ic.object_id = c.object_id AND ic.column_id = c.column_id AND ic.key_ordinal = 1 AND i.is_unique = 0) THEN 1 ELSE 0 END AS isIndexed
        FROM sys.columns c
        JOIN sys.objects o ON o.object_id = c.object_id
        JOIN sys.schemas s ON s.schema_id = o.schema_id
        JOIN sys.types t ON t.user_type_id = c.user_type_id
        LEFT JOIN sys.default_constraints dc ON dc.object_id = c.default_object_id
        LEFT JOIN sys.computed_columns cc ON cc.object_id = c.object_id AND cc.column_id = c.column_id
        LEFT JOIN sys.extended_properties ep ON ep.major_id = c.object_id AND ep.minor_id = c.column_id AND ep.class = 1 AND ep.name = 'MS_Description'
        WHERE s.name = @p1 AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0
        ORDER BY o.name, c.column_id`, [schema]);
      return {
        truncated: rows.length > MAX_COLUMNS,
        items: rows.slice(0, MAX_COLUMNS).map(row => ({
          table: row.tableName,
          name: row.name,
          position: num(row.position),
          type: row.type,
          nullable: Boolean(row.nullable),
          // The MySQL COLUMN_KEY vocabulary, so the view marks keys the same way.
          key: row.isPrimary ? 'PRI' : row.isUnique ? 'UNI' : row.isIndexed ? 'MUL' : null,
          // Identity, computed, rowversion and system-time columns are written by the server, never by KUA.
          extra: row.isIdentity ? 'identity' : row.isComputed ? (row.isPersisted ? 'generated stored' : 'generated virtual') : row.generatedAlways ? 'generated always' : /^(timestamp|rowversion)$/i.test(String(row.type)) ? 'generated rowversion' : null,
          default: row.defaultValue ?? null,
          comment: row.comment || null,
        })),
      };
    });
    const indexes = await section(async () => {
      const rows = await query(`SELECT o.name AS tableName, i.name, i.is_unique AS isUnique, i.is_primary_key AS isPrimary, i.type_desc AS indexType,
          i.filter_definition AS predicate,
          (SELECT SUM(p.rows) FROM sys.partitions p WHERE p.object_id = i.object_id AND p.index_id = i.index_id) AS cardinality,
          (SELECT col.name AS n FROM sys.index_columns ic JOIN sys.columns col ON col.object_id = ic.object_id AND col.column_id = ic.column_id
            WHERE ic.object_id = i.object_id AND ic.index_id = i.index_id AND ic.is_included_column = 0 AND ic.key_ordinal > 0
            ORDER BY ic.key_ordinal FOR JSON PATH) AS columns
        FROM sys.indexes i
        JOIN sys.objects o ON o.object_id = i.object_id
        JOIN sys.schemas s ON s.schema_id = o.schema_id
        WHERE s.name = @p1 AND o.type IN ('U', 'V') AND o.is_ms_shipped = 0 AND i.index_id > 0 AND i.is_hypothetical = 0
        ORDER BY o.name, i.name`, [schema]);
      return {
        items: rows.map(row => ({
          table: row.tableName,
          name: row.name,
          unique: Boolean(row.isUnique),
          primary: Boolean(row.isPrimary),
          type: String(row.indexType || '').replace(/_/g, ' '),
          columns: namesOf(row.columns),
          cardinality: num(row.cardinality),
          ...(row.predicate ? { where: row.predicate } : {}),
        })),
      };
    });
    const foreignKeys = await section(async () => {
      const rows = await query(`SELECT fk.name, OBJECT_NAME(fk.parent_object_id) AS tableName, OBJECT_SCHEMA_NAME(fk.referenced_object_id) AS refSchema,
          OBJECT_NAME(fk.referenced_object_id) AS refTable, fk.update_referential_action_desc AS onUpdate, fk.delete_referential_action_desc AS onDelete,
          (SELECT COL_NAME(k.parent_object_id, k.parent_column_id) AS n FROM sys.foreign_key_columns k WHERE k.constraint_object_id = fk.object_id ORDER BY k.constraint_column_id FOR JSON PATH) AS columns,
          (SELECT COL_NAME(k.referenced_object_id, k.referenced_column_id) AS n FROM sys.foreign_key_columns k WHERE k.constraint_object_id = fk.object_id ORDER BY k.constraint_column_id FOR JSON PATH) AS refColumns
        FROM sys.foreign_keys fk
        WHERE OBJECT_SCHEMA_NAME(fk.parent_object_id) = @p1
        ORDER BY tableName, fk.name`, [schema]);
      return {
        items: rows.map(row => ({
          name: row.name,
          table: row.tableName,
          columns: namesOf(row.columns),
          references: { schema: row.refSchema, table: row.refTable, columns: namesOf(row.refColumns) },
          onUpdate: ACTIONS[row.onUpdate] || row.onUpdate,
          onDelete: ACTIONS[row.onDelete] || row.onDelete,
        })),
      };
    });
    return { schema, columns, indexes, foreignKeys };
  });
}

async function readHealth(session) {
  return session(async (query, server) => {
    const status = await section(async () => {
      const [row] = await query(`SELECT DATEDIFF(second, (SELECT sqlserver_start_time FROM sys.dm_os_sys_info), SYSDATETIME()) AS uptime,
          (SELECT COUNT(*) FROM sys.dm_exec_sessions WHERE is_user_process = 1) AS connected,
          (SELECT COUNT(*) FROM sys.dm_exec_requests r JOIN sys.dm_exec_sessions s ON s.session_id = r.session_id WHERE s.is_user_process = 1 AND r.status IN ('running', 'runnable', 'suspended')) AS running,
          @@MAX_CONNECTIONS AS maxConnections,
          (SELECT cntr_value FROM sys.dm_os_performance_counters WHERE counter_name = 'Batch Requests/sec' AND object_name LIKE '%SQL Statistics%') AS batches,
          (SELECT cntr_value FROM sys.dm_os_performance_counters WHERE counter_name = 'Number of Deadlocks/sec' AND instance_name = '_Total') AS deadlocks,
          (SELECT committed_kb FROM sys.dm_os_sys_info) * 1024 AS memoryBytes,
          CAST(DATABASEPROPERTYEX(DB_NAME(), 'Updateability') AS nvarchar(20)) AS updateability,
          (SELECT COUNT(*) FROM sys.dm_hadr_database_replica_states WHERE database_id = DB_ID() AND is_local = 1 AND is_primary_replica = 0) AS secondary`);
      return {
        uptimeSeconds: num(row.uptime),
        threadsConnected: num(row.connected),
        threadsRunning: num(row.running),
        maxConnections: num(row.maxConnections),
        questions: num(row.batches),
        slowQueries: null,
        abortedConnects: null,
        bufferPoolBytes: num(row.memoryBytes),
        readOnly: row.updateability === 'READ_ONLY',
        performanceSchema: null,
        statements: true,
        replica: Boolean(row.secondary),
        deadlocks: num(row.deadlocks),
      };
    });
    const processes = await section(async () => {
      // Never sys.dm_exec_sql_text: it is the text of the statement, with its values.
      const rows = await query(`SELECT TOP (${MAX_PROCESSES}) s.session_id AS id, s.login_name AS [user], COALESCE(c.client_net_address, s.host_name, 'local') AS host,
          DB_NAME(COALESCE(r.database_id, s.database_id)) AS db, COALESCE(r.command, s.status) AS command,
          DATEDIFF(second, COALESCE(r.start_time, s.last_request_start_time), SYSDATETIME()) AS seconds, r.wait_type AS state
        FROM sys.dm_exec_sessions s
        LEFT JOIN sys.dm_exec_requests r ON r.session_id = s.session_id
        LEFT JOIN sys.dm_exec_connections c ON c.session_id = s.session_id AND c.parent_connection_id IS NULL
        WHERE s.is_user_process = 1 AND s.session_id <> @@SPID
        ORDER BY seconds DESC`);
      return { items: rows.map(row => ({ id: num(row.id), user: row.user, host: row.host, db: row.db || null, command: row.command, seconds: num(row.seconds), state: row.state || null })) };
    });
    const lockWaits = await section(async () => {
      const rows = await query(`SELECT TOP (${MAX_LOCK_WAITS}) r.session_id AS waitingId, r.blocking_session_id AS blockingId, r.wait_time / 1000 AS waitSeconds,
          r.wait_type AS lockMode,
          (SELECT TOP 1 OBJECT_SCHEMA_NAME(l.resource_associated_entity_id, l.resource_database_id) FROM sys.dm_tran_locks l
            WHERE l.request_session_id = r.session_id AND l.resource_type = 'OBJECT') AS schemaName,
          (SELECT TOP 1 OBJECT_NAME(l.resource_associated_entity_id, l.resource_database_id) FROM sys.dm_tran_locks l
            WHERE l.request_session_id = r.session_id AND l.resource_type = 'OBJECT') AS tableName
        FROM sys.dm_exec_requests r WHERE r.blocking_session_id <> 0
        ORDER BY r.wait_time DESC`);
      return { items: rows.map(row => ({ waitingId: num(row.waitingId), blockingId: num(row.blockingId), waitSeconds: num(row.waitSeconds), schema: row.schemaName || null, table: row.tableName || null, lockMode: row.lockMode || null })) };
    });
    const slowQueries = await section(async () => {
      const rows = await query(`SELECT TOP (${MAX_DIGESTS * 4}) CONVERT(varchar(18), qs.query_hash, 1) AS digest, MAX(SUBSTRING(st.text, 1, 4000)) AS text,
          SUM(qs.execution_count) AS calls, SUM(qs.total_elapsed_time) / 1000.0 AS totalMs, MAX(qs.max_elapsed_time) / 1000.0 AS maxMs,
          SUM(qs.total_rows) AS rowsSent, SUM(qs.total_logical_reads) AS reads, DB_NAME(MAX(CAST(st.dbid AS int))) AS schemaName,
          MAX(qs.last_execution_time) AS lastSeen
        FROM sys.dm_exec_query_stats qs CROSS APPLY sys.dm_exec_sql_text(qs.sql_handle) st
        WHERE st.dbid IS NULL OR st.dbid = DB_ID()
        GROUP BY qs.query_hash ORDER BY SUM(qs.total_elapsed_time) DESC`);
      const round = value => (value == null ? null : Math.round(Number(value) * 1000) / 1000);
      return {
        items: rows.map(row => ({ ...row, text: normalizeStatement(row.text) }))
          .filter(row => row.text && !/(\bsys|\[sys\])\s*\.|(INFORMATION_SCHEMA|\[INFORMATION_SCHEMA\])\s*\.|db_name\(|SERVERPROPERTY|DATABASEPROPERTYEX/i.test(row.text))
          .slice(0, MAX_DIGESTS)
          .map(row => ({
            schema: row.schemaName || null,
            digest: row.digest,
            text: row.text,
            calls: num(row.calls),
            totalMs: round(row.totalMs),
            avgMs: row.calls ? round(Number(row.totalMs) / Number(row.calls)) : null,
            maxMs: round(row.maxMs),
            rowsExamined: num(row.reads),
            rowsSent: num(row.rowsSent),
            noIndexUsed: null,
            lastSeen: row.lastSeen || null,
          })),
      };
    });
    return { server: { version: server.version, engine: server.engine, flavor: server.flavor }, status, processes, lockWaits, slowQueries };
  });
}

module.exports = { SYSTEM_SCHEMAS, USER_SCHEMA, isSystemSchema, normalizeStatement, readHealth, readOverview, readSchema };
