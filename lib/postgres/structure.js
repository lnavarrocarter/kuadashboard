'use strict';
/**
 * lib/postgres/structure.js
 * Level 1 reads of a PostgreSQL database (#546): structure and health with the shapes of
 * lib/mysql/structure.js, so the Databases view and the MCP tools show both engines. Never the
 * rows of a user table nor the text of a running statement; everything comes from pg_catalog,
 * the statistics views and, when installed, pg_stat_statements (whose text is normalized).
 *
 * A "schema" here is a PostgreSQL schema of the connected database (MYSQL_DATABASE, "postgres" by
 * default). Each section carries { available, reason } so a privilege the user lacks hides that
 * section only. The read user needs CONNECT on the database and, for other sessions' activity and
 * statements, the pg_monitor role; it needs no access to the tables' rows.
 */

const { postgresError } = require('./client');

const SYSTEM_SCHEMAS = Object.freeze(['pg_catalog', 'information_schema', 'pg_toast']);
const MAX_TABLES = 5000;
const MAX_COLUMNS = 20000;
const MAX_PROCESSES = 200;
const MAX_LOCK_WAITS = 50;
const MAX_DIGESTS = 25;
const SCHEMA_NAME = /^[^\u0000]{1,63}$/;
// pg_stat_statements normalizes constants in these statements only; utility commands could carry
// literal values (a password in ALTER ROLE, for example), so they are never read.
const NORMALIZED_STATEMENT = "query ~* '^\\s*(select|insert|update|delete|with|merge|values|table)\\M'";

const num = value => (value == null || value === '' ? null : Number(value));
const ACTIONS = { a: 'NO ACTION', r: 'RESTRICT', c: 'CASCADE', n: 'SET NULL', d: 'SET DEFAULT' };

async function section(read) {
  try {
    return { available: true, ...(await read()) };
  } catch (error) {
    const failed = postgresError(error);
    const reason = failed.postgresCode === '42P01' || failed.postgresCode === '42883' ? 'not_supported' : failed.kind;
    return { available: false, reason, error: failed.message, items: [] };
  }
}

const userSchema = column => `${column} NOT IN ('pg_catalog', 'information_schema', 'pg_toast') AND ${column} NOT LIKE 'pg_temp_%' AND ${column} NOT LIKE 'pg_toast_temp_%'`;
// Objects an extension created (pg_stat_statements' views, for example) are not the user's tables.
const NOT_EXTENSION_MEMBER = "NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.classid = 'pg_class'::regclass AND dep.objid = c.oid AND dep.deptype = 'e')";
const KINDS = { r: 'table', p: 'table', v: 'view', m: 'view', f: 'table' };

async function readOverview(session) {
  return session(async (query, server) => {
    const schemas = await section(async () => {
      const rows = await query(`SELECT n.nspname AS name, pg_encoding_to_char(d.encoding) AS charset, d.datcollate AS collation
        FROM pg_namespace n CROSS JOIN pg_database d
        WHERE d.datname = current_database() AND ${userSchema('n.nspname')}
        ORDER BY n.nspname`);
      return { items: rows.map(row => ({ name: row.name, charset: row.charset, collation: row.collation })) };
    });
    const tables = await section(async () => {
      // Sizes need no privilege on the table; a table being dropped can fail them, so they are guarded.
      const rows = await query(`SELECT n.nspname AS "schemaName", c.relname AS name, c.relkind AS kind, am.amname AS engine,
          GREATEST(c.reltuples, 0)::bigint AS "estimatedRows",
          CASE WHEN c.relkind IN ('r', 'p', 'm') THEN pg_table_size(c.oid) END AS "dataBytes",
          CASE WHEN c.relkind IN ('r', 'p', 'm') THEN pg_indexes_size(c.oid) END AS "indexBytes",
          s.n_dead_tup AS "deadRows", s.last_autovacuum AS "lastAutovacuum", s.last_autoanalyze AS "lastAutoanalyze"
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_am am ON am.oid = c.relam
        LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
        WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition AND ${userSchema('n.nspname')} AND ${NOT_EXTENSION_MEMBER}
        ORDER BY n.nspname, c.relname LIMIT ${MAX_TABLES + 1}`);
      return {
        truncated: rows.length > MAX_TABLES,
        items: rows.slice(0, MAX_TABLES).map(row => ({
          schema: row.schemaName,
          name: row.name,
          type: KINDS[row.kind] || 'table',
          engine: row.kind === 'p' ? 'partitioned' : row.kind === 'm' ? 'materialized view' : row.kind === 'f' ? 'foreign' : (row.engine || null),
          estimatedRows: num(row.estimatedRows),
          dataBytes: num(row.dataBytes),
          indexBytes: num(row.indexBytes),
          freeBytes: null,
          deadRows: num(row.deadRows),
          collation: null,
          createdAt: null,
          updatedAt: row.lastAutovacuum || null,
          lastAutoanalyze: row.lastAutoanalyze || null,
        })),
      };
    });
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
  if (typeof schema !== 'string' || !SCHEMA_NAME.test(schema) || SYSTEM_SCHEMAS.includes(schema) || /^pg_(toast_)?temp_/.test(schema)) {
    throw Object.assign(new Error('Unknown or system schema'), { kind: 'invalid_schema' });
  }
  return session(async query => {
    const columns = await section(async () => {
      const rows = await query(`SELECT c.relname AS "tableName", a.attname AS name, a.attnum AS position,
          format_type(a.atttypid, a.atttypmod) AS type, NOT a.attnotnull AS nullable,
          pg_get_expr(d.adbin, d.adrelid) AS "defaultValue", a.attidentity AS identity, a.attgenerated AS generated,
          col_description(c.oid, a.attnum) AS comment,
          EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisprimary AND a.attnum = ANY (i.indkey)) AS "isPrimary",
          EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND i.indisunique AND NOT i.indisprimary AND i.indkey[0] = a.attnum) AS "isUnique",
          EXISTS (SELECT 1 FROM pg_index i WHERE i.indrelid = c.oid AND NOT i.indisunique AND i.indkey[0] = a.attnum) AS "isIndexed"
        FROM pg_attribute a
        JOIN pg_class c ON c.oid = a.attrelid
        JOIN pg_namespace n ON n.oid = c.relnamespace
        LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
        WHERE n.nspname = $1 AND c.relkind IN ('r', 'p', 'v', 'm', 'f') AND NOT c.relispartition AND a.attnum > 0 AND NOT a.attisdropped AND ${NOT_EXTENSION_MEMBER}
        ORDER BY c.relname, a.attnum LIMIT ${MAX_COLUMNS + 1}`, [schema]);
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
          extra: row.identity === 'a' ? 'identity always' : row.identity === 'd' ? 'identity by default' : row.generated === 's' ? 'generated stored' : (/^nextval\(/.test(row.defaultValue || '') ? 'serial' : null),
          default: row.defaultValue ?? null,
          comment: row.comment || null,
        })),
      };
    });
    const indexes = await section(async () => {
      const rows = await query(`SELECT t.relname AS "tableName", ic.relname AS name, i.indisunique AS "isUnique", i.indisprimary AS "isPrimary",
          am.amname AS "indexType", ic.reltuples::bigint AS cardinality, i.indnkeyatts AS "keyCount",
          ARRAY(SELECT CASE WHEN k.attnum = 0 THEN pg_get_indexdef(i.indexrelid, k.ord::int, true) ELSE a.attname::text END
                FROM unnest(i.indkey) WITH ORDINALITY AS k(attnum, ord)
                LEFT JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = k.attnum
                ORDER BY k.ord)::text[] AS columns,
          pg_get_expr(i.indpred, i.indrelid) AS predicate
        FROM pg_index i
        JOIN pg_class ic ON ic.oid = i.indexrelid
        JOIN pg_class t ON t.oid = i.indrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_am am ON am.oid = ic.relam
        WHERE n.nspname = $1
        ORDER BY t.relname, ic.relname`, [schema]);
      return {
        items: rows.map(row => ({
          table: row.tableName,
          name: row.name,
          unique: Boolean(row.isUnique),
          primary: Boolean(row.isPrimary),
          type: String(row.indexType || '').toUpperCase(),
          // INCLUDE columns are not part of the key.
          columns: (row.columns || []).slice(0, num(row.keyCount) || undefined),
          cardinality: num(row.cardinality),
          ...(row.predicate ? { where: row.predicate } : {}),
        })),
      };
    });
    const foreignKeys = await section(async () => {
      const rows = await query(`SELECT con.conname AS name, t.relname AS "tableName", rn.nspname AS "refSchema", rt.relname AS "refTable",
          con.confupdtype AS "onUpdate", con.confdeltype AS "onDelete",
          ARRAY(SELECT a.attname::text FROM unnest(con.conkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.attnum ORDER BY k.ord)::text[] AS columns,
          ARRAY(SELECT a.attname::text FROM unnest(con.confkey) WITH ORDINALITY k(attnum, ord) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.attnum ORDER BY k.ord)::text[] AS "refColumns"
        FROM pg_constraint con
        JOIN pg_class t ON t.oid = con.conrelid
        JOIN pg_namespace n ON n.oid = t.relnamespace
        JOIN pg_class rt ON rt.oid = con.confrelid
        JOIN pg_namespace rn ON rn.oid = rt.relnamespace
        WHERE con.contype = 'f' AND n.nspname = $1
        ORDER BY t.relname, con.conname`, [schema]);
      return {
        items: rows.map(row => ({
          name: row.name,
          table: row.tableName,
          columns: row.columns || [],
          references: { schema: row.refSchema, table: row.refTable, columns: row.refColumns || [] },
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
      const [row] = await query(`SELECT EXTRACT(EPOCH FROM now() - pg_postmaster_start_time())::bigint AS uptime,
          (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend') AS connected,
          (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend' AND state = 'active') AS running,
          current_setting('max_connections')::int AS "maxConnections",
          (SELECT sum(xact_commit + xact_rollback) FROM pg_stat_database) AS transactions,
          (SELECT setting::bigint * 8192 FROM pg_settings WHERE name = 'shared_buffers') AS "sharedBuffers",
          pg_is_in_recovery() AS "inRecovery", current_setting('default_transaction_read_only') = 'on' AS "readOnlyDefault",
          EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS statements,
          (SELECT sum(deadlocks) FROM pg_stat_database) AS deadlocks`);
      return {
        uptimeSeconds: num(row.uptime),
        threadsConnected: num(row.connected),
        threadsRunning: num(row.running),
        maxConnections: num(row.maxConnections),
        questions: num(row.transactions),
        slowQueries: null,
        abortedConnects: null,
        bufferPoolBytes: num(row.sharedBuffers),
        readOnly: Boolean(row.inRecovery || row.readOnlyDefault),
        performanceSchema: null,
        statements: Boolean(row.statements),
        replica: Boolean(row.inRecovery),
        deadlocks: num(row.deadlocks),
      };
    });
    const processes = await section(async () => {
      // Never the query column: it is the text of the statement, with its values.
      const rows = await query(`SELECT pid AS id, usename AS "user", COALESCE(host(client_addr), 'local') AS host, datname AS db,
          COALESCE(state, backend_type) AS command, EXTRACT(EPOCH FROM now() - COALESCE(query_start, backend_start))::bigint AS seconds,
          NULLIF(concat_ws(':', wait_event_type, wait_event), '') AS state
        FROM pg_stat_activity WHERE backend_type = 'client backend' AND pid <> pg_backend_pid()
        ORDER BY seconds DESC NULLS LAST LIMIT ${MAX_PROCESSES}`);
      return { items: rows.map(row => ({ id: num(row.id), user: row.user, host: row.host, db: row.db || null, command: row.command, seconds: num(row.seconds), state: row.state || null })) };
    });
    const lockWaits = await section(async () => {
      // A row lock waits on the blocker's transaction id, not on a table: the table is the one
      // both sessions hold a lock on (the waiter's ungranted lock first, when it names one).
      const rows = await query(`SELECT w.pid AS "waitingId", b.pid AS "blockingId", EXTRACT(EPOCH FROM now() - w.query_start)::bigint AS "waitSeconds",
          t.schema_name AS "schemaName", t.table_name AS "tableName",
          (SELECT l.mode || CASE WHEN l.locktype = 'relation' THEN '' ELSE ' (' || l.locktype || ')' END FROM pg_locks l WHERE l.pid = w.pid AND NOT l.granted LIMIT 1) AS "lockMode"
        FROM pg_stat_activity w
        CROSS JOIN LATERAL unnest(pg_blocking_pids(w.pid)) AS b(pid)
        LEFT JOIN LATERAL (
          SELECT n.nspname AS schema_name, c.relname AS table_name
          FROM pg_locks lw
          JOIN pg_locks lb ON lb.pid = b.pid AND lb.relation = lw.relation AND lb.database IS NOT DISTINCT FROM lw.database
          JOIN pg_class c ON c.oid = lw.relation
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE lw.pid = w.pid AND c.relkind IN ('r', 'p', 'm')
          ORDER BY lw.granted, c.relname LIMIT 1
        ) t ON true
        WHERE w.wait_event_type = 'Lock'
        ORDER BY "waitSeconds" DESC NULLS LAST LIMIT ${MAX_LOCK_WAITS}`);
      return { items: rows.map(row => ({ waitingId: num(row.waitingId), blockingId: num(row.blockingId), waitSeconds: num(row.waitSeconds), schema: row.schemaName || null, table: row.tableName || null, lockMode: row.lockMode || null })) };
    });
    const slowQueries = status.available && status.statements === false
      ? { available: false, reason: 'statements_off', error: 'pg_stat_statements is not installed in this database', items: [] }
      : await section(async () => {
        const rows = await query(`SELECT s.queryid::text AS digest, s.query AS text, s.calls, s.total_exec_time AS "totalMs", s.mean_exec_time AS "avgMs",
            s.max_exec_time AS "maxMs", s.rows AS "rowsSent", s.shared_blks_hit + s.shared_blks_read AS blocks, d.datname AS "schemaName"
          FROM pg_stat_statements s LEFT JOIN pg_database d ON d.oid = s.dbid
          WHERE s.queryid IS NOT NULL AND ${NORMALIZED_STATEMENT.replace('query', 's.query')}
          ORDER BY s.total_exec_time DESC LIMIT ${MAX_DIGESTS}`);
        const round = value => (value == null ? null : Math.round(Number(value) * 1000) / 1000);
        return {
          items: rows.map(row => ({
            schema: row.schemaName || null,
            digest: row.digest,
            text: row.text,
            calls: num(row.calls),
            totalMs: round(row.totalMs),
            avgMs: round(row.avgMs),
            maxMs: round(row.maxMs),
            rowsExamined: null,
            rowsSent: num(row.rowsSent),
            noIndexUsed: null,
            lastSeen: null,
          })),
        };
      });
    return { server: { version: server.version, engine: server.engine }, status, processes, lockWaits, slowQueries };
  });
}

module.exports = { NORMALIZED_STATEMENT, SYSTEM_SCHEMAS, readHealth, readOverview, readSchema };
