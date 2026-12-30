'use strict';
/**
 * lib/mysql/changes.js
 * Writes an AI agent proposes for a MySQL connection, approved by a person in KUA (#534).
 *
 *   preview  needs agent level 3. Checks the statement (writeStatement.js), reads the table
 *            (engine, size, primary key), counts the rows a DML statement touches, explains it
 *            and rehearses it with the write user inside a transaction that is rolled back,
 *            showing a few rows before and after (masked). Stores a pending plan: the connection,
 *            the exact statement and the most rows it may change. Changes nothing.
 *   apply    runs a pending plan with the write user. There is no HTTP route for it: only the
 *            KUA desktop app calls it, after a person confirms a native dialog (electron/main.js
 *            → server.js IPC). DML runs in a transaction that is rolled back if it changes more
 *            rows than the preview found. Applying a plan again returns its recorded outcome.
 *   reject   closes a pending plan without running it.
 *
 * DDL commits implicitly in MySQL, so it is never rehearsed: its preview shows the table size and
 * suggests a backup, and a production connection refuses it unless MYSQL_ALLOW_DDL is on.
 * Only InnoDB tables take DML: the rehearsal and the row check need a transaction.
 *
 * What runs is what the person saw:
 *   - the statement cannot depend on when or how it runs (writeStatement.js), and the desktop app
 *     sends the hash of the SQL it showed, which must match the plan;
 *   - everything the change reads is read first by the read user (writeStatement.js `mirror`,
 *     the count and the sample rows), so the write user's grants never widen what an agent reads;
 *   - the rehearsal keeps a fingerprint of the rows the change touches, before and after. The
 *     apply takes the same rows FOR UPDATE in its transaction and rolls back if either differs, or
 *     if it changes more rows than the rehearsal;
 *   - a table with triggers is not rehearsed (a trigger can write where a rollback does not
 *     reach), and foreign keys that cascade are listed, refused when they reach a schema agents
 *     may not use.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { requireLevel } = require('./policy');
const { shapeResult } = require('./readQuery');
const { safeError } = require('./safeError');
const { parseWriteStatement } = require('./writeStatement');
const { ddlImpact } = require('./ddlImpact');
const { inspectSetting, readSetting, sameValue } = require('./serverSettings');
const { MAX_UNDO_ROWS, buildInverse } = require('./inverse');
const { memoryUndoStore } = require('./undoStore');
const postgresChanges = require('../postgres/changes');
const sqliteChanges = require('../sqlite/changes');
const mssqlChanges = require('../mssql/changes');
const dynamoChanges = require('../dynamodb/changes');
const firestoreChanges = require('../firestore/changes');
const redisChanges = require('../redis/changes');
const mongoChanges = require('../mongo/changes');

const PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const SAMPLE_ROWS = 5;
const MAX_PLANS = 200;
const MAX_PENDING = 20;
const MAX_ROWS_CHANGED = 10000;
const APPLY_TIMEOUT_MS = 120 * 1000;
const MANY_ROWS = 1000;
const CASCADE_DEPTH = 5;
const FINAL = new Set(['applied', 'aborted', 'failed', 'rejected', 'expired', 'cancelled', 'unknown']);
const HIGH_RISK = new Set(['production', 'ddl', 'no_where', 'many_rows', 'triggers', 'cascades', 'table_copy', 'changed_since', 'table_rebuild', 'server_setting']);

const quoteId = name => `\`${String(name).replace(/`/g, '``')}\``;
const tableSql = table => `${quoteId(table.schema)}.${quoteId(table.name)}`;
const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');

/** Keeps every pending plan and the newest of the others, up to MAX_PLANS. */
function trim(plans) {
  const pending = plans.filter(plan => plan.status === 'pending' || plan.status === 'applying');
  const done = plans.filter(plan => !pending.includes(plan));
  return [...done.slice(-Math.max(0, MAX_PLANS - pending.length)), ...pending];
}

/** Plans kept in one JSON file of the KUA data directory, readable only by this user. */
function createFileStore(file) {
  const read = () => {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')).plans || []; } catch { return []; }
  };
  const write = plans => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify({ plans: trim(plans) }, null, 2), { mode: 0o600 });
    fs.renameSync(temporary, file);
  };
  return {
    list: () => read(),
    get: id => read().find(plan => plan.id === id) || null,
    save(plan) {
      const plans = read().filter(item => item.id !== plan.id);
      plans.push(plan);
      write(plans);
      return plan;
    },
  };
}

function memoryStore() {
  const plans = new Map();
  return { list: () => [...plans.values()], get: id => plans.get(id) || null, save: plan => (plans.set(plan.id, plan), plan) };
}

function fail(kind, message, extra = {}) {
  return Object.assign(new Error(message), { kind, ...extra });
}

function riskOf({ parsed, production, expectedRows, dryRun, triggers, cascades, impact }) {
  const reasons = [];
  if (production) reasons.push('production');
  if (parsed.setting) reasons.push('server_setting');
  else if (parsed.ddl === 'optimize table') reasons.push('table_rebuild');
  else if (parsed.kind === 'ddl' && parsed.ddl !== 'analyze table') reasons.push('ddl');
  if ((parsed.kind === 'update' || parsed.kind === 'delete') && !parsed.where) reasons.push('no_where');
  if (expectedRows > MANY_ROWS) reasons.push('many_rows');
  if (triggers?.length) reasons.push('triggers');
  if (cascades?.length) reasons.push('cascades');
  if (impact?.algorithm === 'copy') reasons.push('table_copy');
  if (impact?.algorithm === 'unknown') reasons.push('online_unknown');
  if (parsed.kind !== 'ddl' && !dryRun?.available) reasons.push('no_rehearsal');
  const high = reasons.some(reason => HIGH_RISK.has(reason));
  const level = high ? 'high' : (reasons.length || expectedRows > 100 ? 'medium' : 'low');
  return { level, reasons };
}

/** The schemas a statement names, and its table, must all be ones agents may use. */
function checkSchemas(profile, parsed) {
  if (!profile.agentSchemas) return;
  if (parsed.setting) throw fail('schema_not_allowed', 'A server setting affects every schema, and this connection lets agents use only some');
  const named = [...new Set([...parsed.schemas, String(parsed.table.schema).toLowerCase()])];
  const outside = named.filter(schema => !profile.agentSchemas.includes(schema));
  if (outside.length) throw fail('schema_not_allowed', `The change names schema ${outside.join(', ')}, outside the schemas this connection lets agents use (${profile.agentSchemas.join(', ')})`);
}

/** What the approval of a statement that commits by itself must warn of. */
function commitNotes(parsed, impact) {
  if (parsed.setting) return ['server_setting'];
  if (parsed.ddl === 'analyze table') return [];
  return ['implicit_commit', 'backup_first', ...(parsed.ddl !== 'optimize table' && impact && !(impact.enforced?.algorithm && impact.enforced?.lock) ? ['online_estimate'] : [])];
}

/** ANALYZE and OPTIMIZE answer with rows, also when they fail. */
const maintenanceFailed = result => Array.isArray(result) && result.some(row => /^error$/i.test(row.Msg_type || '') || /failed|corrupt/i.test(row.Msg_type === 'status' ? row.Msg_text : ''));

const rowsOf = parsed => parsed.kind === 'update' || parsed.kind === 'delete';
const whereSql = parsed => (parsed.where ? ` WHERE ${parsed.where}` : '');

/** A stable digest of rows: the same rows with the same values give the same digest. */
const digest = rows => sha256(JSON.stringify(rows.map(row => JSON.stringify(row)).sort()));

/**
 * @param resolveProfile  id → profile (routes/mysql.js resolveMysqlProfile)
 * @param createClient    profile → { session, writeSession } (client.js)
 * @param store           plan store (createFileStore)
 * @param audit           { log } (lib/auditLog.js)
 */
function createMysqlChanges({ resolveProfile, createClient, store = memoryStore(), undo = memoryUndoStore(), audit = null, now = () => Date.now(), postgres = postgresChanges, sqlite = sqliteChanges, mssql = mssqlChanges, redis = redisChanges, mongo = mongoChanges, dynamo = dynamoChanges, firestore = firestoreChanges }) {
  // Engines whose changes are one INSERT, UPDATE or DELETE on a keyed table, through the SQL
  // editor's writes: PostgreSQL (#546), SQLite files (#549) and SQL Server (#627). Same plan,
  // approval and undo.
  const KEYED = {
    postgres: {
      label: 'PostgreSQL', prepare: postgres.preparePostgresChange, rehearse: postgres.rehearsePostgresChange, count: postgres.countPostgresChange,
      apply: postgres.applyPostgresChange, applyUndo: postgres.applyPostgresUndo, currentTable: postgres.currentTable, undoStatements: postgres.undoStatements,
    },
    sqlite: {
      label: 'SQLite', prepare: sqlite.prepareSqliteChange, rehearse: sqlite.rehearseSqliteChange, count: sqlite.countSqliteChange,
      apply: sqlite.applySqliteChange, applyUndo: sqlite.applySqliteUndo, currentTable: sqlite.currentTable, undoStatements: sqlite.undoStatements,
    },
    mssql: {
      label: 'SQL Server', prepare: mssql.prepareMssqlChange, rehearse: mssql.rehearseMssqlChange, count: mssql.countMssqlChange,
      apply: mssql.applyMssqlChange, applyUndo: mssql.applyMssqlUndo, currentTable: mssql.currentTable, undoStatements: mssql.undoStatements,
    },
  };
  const isKeyed = engine => Object.hasOwn(KEYED, engine);
  // An undo plan (revertOf) carries the table's real values: its SQL is sealed in the undo store
  // (undoStore.js), never in the plan file or the audit log, and only the person sees it.
  // Its rehearsal samples hold the restored values too: they are sealed with it.
  const put = plan => store.save(plan.sealed ? { ...plan, sql: undefined, dryRun: plan.dryRun && { available: plan.dryRun.available, affectedRows: plan.dryRun.affectedRows, ...(plan.dryRun.reason ? { reason: plan.dryRun.reason } : {}) } } : plan);
  // An undo is KUA's only when its statement opens from the undo store as a plan record: the plan
  // file is plain JSON, and a plan written into it by hand must not pass for one.
  const sealedRecord = plan => {
    if (!plan.revertOf || !plan.sealed) return null;
    const kept = undo.load(plan.id);
    return kept?.kind === 'plan' && typeof kept.sql === 'string' ? kept : null;
  };
  const sqlOf = plan => (plan.revertOf || plan.sealed ? sealedRecord(plan)?.sql ?? null : plan.sql);
  const reveal = plan => {
    if (!plan.revertOf && !plan.sealed) return plan;
    const kept = sealedRecord(plan);
    return { ...plan, sql: kept?.sql ?? null, ...(kept?.dryRun ? { dryRun: kept.dryRun } : {}) };
  };
  const record = (action, plan, details = {}, level = 'info') => {
    try {
      audit?.log({ category: 'mysql', action, resource: plan.profileId, context: 'mysql', level, details: { planId: plan.id, kind: plan.ddl || plan.kind, table: `${plan.table.schema}.${plan.table.name}`, sql: plan.sealed ? `[undo of change ${plan.revertOf}: values not logged]` : String(plan.sql).slice(0, 4000), ...details } });
    } catch { /* the audit log never blocks a change */ }
  };

  function expire(plan) {
    if (plan.status === 'pending' && now() > Date.parse(plan.expiresAt)) {
      plan.status = 'expired';
      put(plan);
    }
    return plan;
  }

  // MySQL lists a table's triggers only to a user with the TRIGGER privilege on it: both users ask.
  const triggersOf = async (query, table) => (await query(`SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, EVENT_MANIPULATION AS event
    FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ?`, [table.schema, table.name]))
    .map(trigger => ({ name: trigger.name, timing: trigger.timing, event: trigger.event }));

  /** With the read user: the table, its columns, triggers and cascades, and what the change reads. */
  async function inspect(client, profile, parsed, { undo = false } = {}) {
    return client.session(async (query, server) => {
      const num = value => (value === null || value === undefined ? null : Number(value));
      if (parsed.setting) return { info: null, setting: await inspectSetting(query, server, parsed.setting, { undo }) };
      const [row] = await query(`SELECT ENGINE AS engine, TABLE_TYPE AS type, TABLE_ROWS AS rowsEstimate, DATA_LENGTH AS dataBytes, INDEX_LENGTH AS indexBytes
        FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?`, [parsed.table.schema, parsed.table.name]);
      if (!row) {
        if (parsed.ddl === 'create table') return { info: null, impact: ddlImpact(parsed.sql, { server }) };
        throw fail('not_found', `Table ${parsed.table.schema}.${parsed.table.name} was not found, or the read user cannot see it`);
      }
      if (row.type !== 'BASE TABLE') throw fail('invalid_query', `${parsed.table.schema}.${parsed.table.name} is a view: change its tables`);
      if (parsed.kind !== 'ddl' && row.engine !== 'InnoDB') {
        throw fail('invalid_query', `KUA changes rows only in InnoDB tables, which it can rehearse and roll back; ${parsed.table.name} is ${row.engine}`);
      }
      const columns = await query(`SELECT COLUMN_NAME AS name, EXTRA AS extra, COLUMN_KEY AS keyType, COLUMN_TYPE AS type, IS_NULLABLE = 'YES' AS nullable, CHARACTER_OCTET_LENGTH AS octets FROM information_schema.COLUMNS
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [parsed.table.schema, parsed.table.name]);
      const keys = await query(`SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE
        WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION`, [parsed.table.schema, parsed.table.name]);
      const info = { engine: row.engine, type: row.type, rowsEstimate: num(row.rowsEstimate), dataBytes: num(row.dataBytes), indexBytes: num(row.indexBytes), primaryKey: keys.map(key => key.name) };
      if (parsed.kind === 'ddl') return { info, impact: ddlImpact(parsed.sql, { server, columns, tableEngine: row.engine }) };

      const triggers = await triggersOf(query, parsed.table);

      // Foreign keys that change other tables when these rows change, as far as the read user sees.
      const cascades = [];
      const seen = new Set([`${parsed.table.schema}.${parsed.table.name}`.toLowerCase()]);
      let level = [parsed.table];
      for (let depth = 0; depth < CASCADE_DEPTH && level.length; depth++) {
        const next = [];
        for (const parent of level) {
          const children = await query(`SELECT CONSTRAINT_SCHEMA AS childSchema, TABLE_NAME AS childTable, CONSTRAINT_NAME AS name, DELETE_RULE AS onDelete, UPDATE_RULE AS onUpdate
            FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE UNIQUE_CONSTRAINT_SCHEMA = ? AND REFERENCED_TABLE_NAME = ?
            AND (DELETE_RULE IN ('CASCADE', 'SET NULL', 'SET DEFAULT') OR UPDATE_RULE IN ('CASCADE', 'SET NULL', 'SET DEFAULT'))`, [parent.schema, parent.name]);
          for (const child of children) {
            const key = `${child.childSchema}.${child.childTable}`.toLowerCase();
            cascades.push({ table: `${child.childSchema}.${child.childTable}`, constraint: child.name, onDelete: child.onDelete, onUpdate: child.onUpdate });
            if (!seen.has(key)) { seen.add(key); next.push({ schema: child.childSchema, name: child.childTable }); }
          }
        }
        level = next;
      }
      if (profile.agentSchemas) {
        const outside = [...new Set(cascades.map(cascade => cascade.table.split('.')[0].toLowerCase()))].filter(schema => !profile.agentSchemas.includes(schema));
        if (outside.length) throw fail('schema_not_allowed', `A foreign key of this table changes rows in schema ${outside.join(', ')} too, outside the schemas this connection lets agents use`);
      }

      // What the change reads, read first by the read user: a change never reads more than it may.
      for (const sql of parsed.mirror || []) {
        try { await query(sql); } catch (error) {
          throw fail(error.kind === 'forbidden' || /DENIED/.test(error.mysqlCode || '') ? 'forbidden' : 'invalid_query',
            `KUA checks what a change reads with the read user first, and that failed: ${safeError(error).message}. A change may read only what the read user may read`);
        }
      }

      let count = null;
      let before = null;
      if (rowsOf(parsed)) {
        const [{ n }] = await query(`SELECT COUNT(*) AS n FROM ${tableSql(parsed.table)}${whereSql(parsed)}`);
        count = parsed.limit === null ? Number(n) : Math.min(Number(n), parsed.limit);
        if (count > MAX_ROWS_CHANGED) throw fail('invalid_query', `The change touches ${count} rows; KUA runs changes of at most ${MAX_ROWS_CHANGED} rows. Narrow it, or a person runs it`);
        const result = await query(`SELECT * FROM ${tableSql(parsed.table)}${whereSql(parsed)}${parsed.orderBy ? ` ORDER BY ${parsed.orderBy}` : ''} LIMIT ${SAMPLE_ROWS}`, [], { withFields: true, rowsAsArray: true });
        before = shapeResult(result, { limit: SAMPLE_ROWS, extraMask: profile.maskColumns, allowedSchemas: profile.agentSchemas });
      }
      return {
        info,
        triggers,
        cascades,
        count,
        before,
        // Columns MySQL sets itself on update (ON UPDATE CURRENT_TIMESTAMP) differ on every run.
        fingerprintColumns: columns.filter(column => !/on update/i.test(column.extra || '')).map(column => column.name),
        visibleColumns: columns.map(column => column.name),
      };
    });
  }

  /** The rows a DML change touches, locked in the caller's transaction, and their digest. */
  async function lockRows(query, parsed, columns) {
    const order = parsed.orderBy ? ` ORDER BY ${parsed.orderBy}` : '';
    const limit = ` LIMIT ${parsed.limit === null ? MAX_ROWS_CHANGED + 1 : Math.min(parsed.limit, MAX_ROWS_CHANGED + 1)}`;
    const rows = await query(`SELECT ${columns.map(quoteId).join(', ')} FROM ${tableSql(parsed.table)}${whereSql(parsed)}${order}${limit} FOR UPDATE`, [], { rowsAsArray: true });
    if (rows.length > MAX_ROWS_CHANGED) throw fail('invalid_query', `The change now touches more than ${MAX_ROWS_CHANGED} rows`);
    return rows;
  }

  /** The same rows after an UPDATE, found again by their primary key. */
  async function rowsAfter(query, parsed, columns, primaryKey, rows) {
    const positions = primaryKey.map(name => columns.indexOf(name));
    if (!primaryKey.length || positions.some(position => position < 0) || !rows.length) return null;
    const found = [];
    for (let start = 0; start < rows.length; start += 500) {
      const chunk = rows.slice(start, start + 500);
      const tuple = `(${positions.map(() => '?').join(', ')})`;
      found.push(...await query(`SELECT ${columns.map(quoteId).join(', ')} FROM ${tableSql(parsed.table)} WHERE (${primaryKey.map(quoteId).join(', ')}) IN (${chunk.map(() => tuple).join(', ')})`,
        chunk.flatMap(row => positions.map(position => row[position])), { rowsAsArray: true }));
    }
    return found;
  }

  /** EXPLAIN and a rolled-back rehearsal with the write user, and the fingerprint of the rows. */
  async function rehearse(client, profile, parsed, facts) {
    const columns = facts.fingerprintColumns;
    return client.writeSession(async (query, server) => {
      for (const trigger of await triggersOf(query, parsed.table)) {
        if (!facts.triggers.some(known => known.name === trigger.name)) facts.triggers.push(trigger);
      }
      await query('START TRANSACTION');
      const prefix = server.engine === 'mariadb' ? 'EXPLAIN ' : 'EXPLAIN FORMAT=TRADITIONAL ';
      const explain = await query(`${prefix}${parsed.sql}`);
      const locked = rowsOf(parsed) ? await lockRows(query, parsed, columns) : null;
      const fingerprint = locked ? { columns, before: digest(locked), after: null } : null;
      if (facts.triggers.length) {
        await query('ROLLBACK');
        return { explain, fingerprint, dryRun: { available: false, reason: 'triggers' } };
      }
      const result = await query(parsed.sql);
      let after = null;
      if (parsed.kind === 'update' && locked) {
        const changed = await rowsAfter(query, parsed, columns, facts.info.primaryKey, locked);
        if (changed) {
          fingerprint.after = digest(changed);
          // The sample shows only columns the read user sees, masked as for reads.
          const shown = facts.visibleColumns.filter(name => columns.includes(name));
          const firstKeys = facts.info.primaryKey.map(name => columns.indexOf(name));
          const sample = changed.filter(row => locked.slice(0, SAMPLE_ROWS).some(original => firstKeys.every(position => String(original[position]) === String(row[position])))).slice(0, SAMPLE_ROWS);
          after = shapeResult({ rows: sample.map(row => shown.map(name => row[columns.indexOf(name)])), fields: shown.map(name => ({ name })) }, { limit: SAMPLE_ROWS, extraMask: profile.maskColumns, allowedSchemas: profile.agentSchemas });
        }
      }
      await query('ROLLBACK');
      return {
        explain,
        fingerprint,
        dryRun: {
          available: true,
          affectedRows: Number(result?.affectedRows ?? 0),
          before: facts.before,
          after: after || (parsed.kind === 'delete' ? { columns: facts.before?.columns || [], rows: [], rowCount: 0 } : null),
        },
      };
    });
  }

  async function preview({ profileId, sql, reason = '', actor = 'mcp' }) {
    const profile = await resolveProfile(profileId);
    requireLevel(profile.policy, 3);
    if (isKeyed(profile.engine)) {
      busy(profileId);
      return proposePostgres({ profile, profileId, sql, reason, actor });
    }
    if (profile.engine === 'redis') {
      busy(profileId);
      return proposeRedis({ profile, profileId, sql, reason, actor });
    }
    if (profile.engine === 'mongo') {
      busy(profileId);
      return proposeMongo({ profile, profileId, sql, reason, actor });
    }
    if (profile.engine === 'dynamodb') {
      busy(profileId);
      return proposeDynamo({ profile, profileId, sql, reason, actor });
    }
    if (profile.engine === 'firestore') {
      busy(profileId);
      return proposeFirestore({ profile, profileId, sql, reason, actor });
    }
    const parsed = parseWriteStatement(sql);
    checkSchemas(profile, parsed);
    if (parsed.kind === 'ddl' && profile.policy.production && !profile.allowDdl) {
      throw fail('policy', 'This production connection does not accept DDL. The user can allow it for this connection in KUA (MYSQL_ALLOW_DDL)');
    }
    if (Number.isInteger(parsed.limit) && !parsed.orderBy) throw fail('invalid_query', 'Write ORDER BY with LIMIT, so the rows it changes are the ones KUA rehearsed');
    busy(profileId);
    return propose({ profile, profileId, parsed, reason, actor });
  }

  /**
   * A suggestion of the advisor the person turns into a request (#541): the caller checked that it
   * is one of the advisor's own. The limits KUA puts on agents (level, schemas) do not apply; the
   * preview, the production rule and the approval do. That it is the person's is sealed in the
   * undo store: the plan file is plain JSON, and a plan written into it must not pass for one.
   */
  async function requestSuggestion({ profileId, sql, reason = '' }) {
    const profile = await resolveProfile(profileId);
    if ((profile.engine || 'mysql') !== 'mysql') throw fail('unsupported_engine', 'Suggestions become requests on MySQL and MariaDB connections only');
    const parsed = parseWriteStatement(sql);
    if (parsed.kind !== 'ddl') throw fail('invalid_query', 'The advisor suggests no changes to rows');
    if (!profile.writer?.user) throw fail('no_writer', 'This connection has no write user: add one in its AI agents tab to run the advisor\'s suggestions');
    if (profile.policy.production && !profile.allowDdl) throw fail('invalid_request', 'This production connection does not accept structure or server changes. Allow them in its AI agents tab first');
    const waiting = store.list().map(expire).find(plan => plan.profileId === profileId && plan.status === 'pending' && plan.requestedBy === 'ui' && plan.sql === parsed.sql);
    if (waiting) return waiting;
    busy(profileId);
    return propose({ profile: { ...profile, agentSchemas: null }, profileId, parsed, reason, actor: 'ui', personal: true });
  }

  const isPersonal = (plan, sql) => {
    if (plan.requestedBy !== 'ui' || plan.revertOf) return false;
    const kept = undo.load(plan.id);
    return kept?.kind === 'personal' && kept.sql === sql;
  };

  function busy(profileId) {
    const waiting = store.list().map(expire).filter(plan => plan.profileId === profileId && plan.status === 'pending').length;
    if (waiting >= MAX_PENDING) throw fail('busy', `${waiting} changes already wait for the user on this connection: wait until they approve or reject them`);
  }

  // ── PostgreSQL (#546): one INSERT, UPDATE or DELETE on a keyed table (lib/postgres/changes.js) ──
  /** Stores a checked, rehearsed PostgreSQL plan; the same requests, approval and undo as MySQL. */
  async function proposePostgres({ profile, profileId, sql, reason, actor, revertOf = null, undoEdits = null, warnings = [] }) {
    const client = createClient(profile);
    const keyed = KEYED[profile.engine];
    let parsed;
    let table;
    let triggers = [];
    let cascades = [];
    if (undoEdits) {
      ({ table } = undoEdits);
      parsed = { op: undoEdits.op, where: 'key' };
    } else {
      ({ parsed, table, triggers, cascades } = await keyed.prepare({ profile, client, sql }));
    }
    const writer = Boolean(profile.writer?.user);
    let rehearsal = null;
    if (writer && !undoEdits) rehearsal = await keyed.rehearse({ profile, client, parsed, table });
    const expectedRows = undoEdits ? undoEdits.edits.length : (rehearsal ? rehearsal.affectedRows : await keyed.count({ client, parsed, table }));
    const dryRun = rehearsal ? rehearsal.dryRun : { available: false, reason: undoEdits ? 'undo_checked_on_apply' : 'no_writer' };
    const kind = parsed.op;
    const notes = [
      ...(!undoEdits && kind === 'insert' ? ['inserts_not_fingerprinted'] : []),
      ...(rehearsal && !rehearsal.undo ? ['no_undo'] : []),
    ];
    const created = now();
    const plan = {
      id: crypto.randomUUID(),
      profileId,
      engine: profile.engine,
      status: 'pending',
      kind,
      table: { schema: table.schema, name: table.name },
      sql: undoEdits ? undoEdits.sql : parsed.sql,
      reason: String(reason || '').slice(0, 1000),
      environment: profile.policy.production ? 'production' : 'other',
      expectedRows,
      canApply: writer,
      tableInfo: { primaryKey: table.primaryKey, keyKind: table.keyKind },
      triggers,
      cascades,
      count: expectedRows,
      explain: null,
      dryRun,
      fingerprint: rehearsal ? rehearsal.fingerprint : null,
      // Triggers and cascades run inside the rehearsal, which rolls them back.
      risk: riskOf({ parsed: { kind, where: parsed.where }, production: profile.policy.production, expectedRows, dryRun: undoEdits ? { available: true } : dryRun, triggers, cascades }),
      ...(notes.length ? { notes } : {}),
      requestedBy: actor,
      ...(revertOf ? { revertOf, sealed: true } : {}),
      ...(warnings.length ? { warnings } : {}),
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + PLAN_TTL_MS).toISOString(),
    };
    if (plan.sealed) undo.save(plan.id, { kind: 'plan', sql: plan.sql, dryRun: plan.dryRun, edits: undoEdits.edits, schema: table.schema, table: table.name });
    put(plan);
    record(revertOf ? 'MySQL change undo requested' : 'MySQL change requested', plan, { engine: profile.engine, expectedRows, risk: plan.risk.level, requestedBy: actor, ...(revertOf ? { revertOf } : {}) });
    return plan;
  }

  /** Runs an approved PostgreSQL plan, or its undo, with the write user. */
  async function applyPostgres(plan, profile, sql, approvedBy) {
    if (!plan.revertOf) requireLevel(profile.policy, 3);
    if (!plan.canApply) throw fail('no_writer', 'This change was not rehearsed with the write user: ask for it again now that the connection has one');
    const client = createClient(profile);
    const keyed = KEYED[plan.engine];
    // The rules of now: the statement, its schemas and its table again (none for the person's undo).
    let prepared = null;
    let undoRecord = null;
    if (plan.revertOf) {
      undoRecord = sealedRecord(plan);
      if (!Array.isArray(undoRecord?.edits)) throw fail('not_found', 'The undo of this change is no longer kept');
    } else {
      prepared = await keyed.prepare({ profile, client, sql });
    }
    Object.assign(plan, { status: 'applying', approvedBy, approvedAt: new Date(now()).toISOString() });
    put(plan);
    try {
      if (plan.revertOf) {
        const table = await keyed.currentTable(client, undoRecord.schema, undoRecord.table);
        const { counts } = await keyed.applyUndo({ client, table, edits: undoRecord.edits });
        Object.assign(plan, { status: 'applied', affectedRows: counts.update + counts.insert + counts.delete });
      } else {
        const { inverse, rows } = await keyed.apply({ client, parsed: prepared.parsed, table: prepared.table, plan });
        plan.affectedRows = rows;
        Object.assign(plan, { status: 'applied', undo: keepPostgresUndo(plan, prepared, inverse) });
      }
    } catch (error) {
      if (error.kind === 'row_changed') Object.assign(plan, { status: 'aborted', affectedRows: null, error: plan.revertOf ? 'The rows were written again since this change: nothing was undone, so those later edits are kept' : error.message });
      else Object.assign(plan, { status: 'failed', error: error.serverMessage ? `${keyed.label} refused the change: ${String(error.serverMessage).slice(0, 300)}` : safeError(error).message, ...(error.postgresCode ? { postgresCode: error.postgresCode } : {}), ...(error.sqliteCode ? { sqliteCode: error.sqliteCode } : {}), ...(error.mssqlCode ? { mssqlCode: error.mssqlCode } : {}) });
    }
    plan.finishedAt = new Date(now()).toISOString();
    put(plan);
    const action = { applied: 'MySQL change applied', aborted: 'MySQL change aborted', failed: 'MySQL change failed' }[plan.status];
    record(action, plan, {
      engine: plan.engine, requestedBy: plan.requestedBy, approvedBy, expectedRows: plan.expectedRows, affectedRows: plan.affectedRows ?? null,
      ...(plan.error ? { error: plan.error } : {}),
    }, plan.status === 'applied' ? 'info' : 'warning');
    return plan;
  }

  // ── Redis and Valkey (#547): SET, DEL or EXPIRE on one key (lib/redis/changes.js) ──────────────
  /** Stores a checked Redis plan with the key's fingerprint; the same requests, approval and undo. */
  async function proposeRedis({ profile, profileId, sql, reason, actor, revertOf = null, undoRecord = null }) {
    let prepared = null;
    if (!undoRecord) prepared = await redis.prepareRedisChange({ profile, client: createClient(profile), sql, mask: profile.maskColumns || [] });
    const db = undoRecord ? undoRecord.db : prepared.db;
    const key = undoRecord ? undoRecord.key : prepared.parsed.key;
    const created = now();
    const plan = {
      id: crypto.randomUUID(),
      profileId,
      engine: 'redis',
      status: 'pending',
      kind: undoRecord ? 'restore' : prepared.parsed.op,
      table: { schema: `db${db}`, name: key },
      sql: undoRecord ? redis.undoStatement(key, undoRecord) : prepared.parsed.sql,
      reason: String(reason || '').slice(0, 1000),
      environment: profile.policy.production ? 'production' : 'other',
      expectedRows: 1,
      canApply: Boolean(profile.writer?.user),
      triggers: [],
      cascades: [],
      count: 1,
      explain: null,
      // No rehearsal: Redis has no rollback. The key's state now and after, from the write user.
      dryRun: undoRecord ? { available: false, reason: 'undo_checked_on_apply' } : { available: true, affectedRows: 1, before: prepared.before, after: prepared.after },
      redis: { db, fingerprint: undoRecord ? undoRecord.after : prepared.fingerprint, undoPossible: undoRecord ? false : prepared.undoPossible },
      risk: (() => {
        const reasons = profile.policy.production ? ['production'] : [];
        return { level: reasons.length ? 'high' : (!undoRecord && prepared.parsed.op === 'expire' ? 'low' : 'medium'), reasons };
      })(),
      ...(prepared?.notes?.length ? { notes: prepared.notes } : {}),
      requestedBy: actor,
      ...(revertOf ? { revertOf, sealed: true } : {}),
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + PLAN_TTL_MS).toISOString(),
    };
    if (plan.sealed) undo.save(plan.id, { kind: 'plan', sql: plan.sql, dryRun: plan.dryRun, redis: undoRecord });
    put(plan);
    record(revertOf ? 'MySQL change undo requested' : 'MySQL change requested', plan, { engine: 'redis', expectedRows: 1, risk: plan.risk.level, requestedBy: actor, ...(revertOf ? { revertOf } : {}) });
    return plan;
  }

  /** Runs an approved Redis plan, or its undo, with the write user: WATCH, the same DUMP, MULTI/EXEC. */
  async function applyRedis(plan, profile, sql, approvedBy) {
    if (!plan.revertOf) requireLevel(profile.policy, 3);
    if (!plan.canApply || !profile.writer?.user) throw fail('no_writer', 'This Redis connection has no write user: add one and ask for the change again');
    const client = createClient(profile);
    let parsed = null;
    let undoRecord = null;
    if (plan.revertOf) {
      undoRecord = sealedRecord(plan)?.redis;
      if (!undoRecord) throw fail('not_found', 'The undo of this change is no longer kept');
    } else {
      // The rules of now: the command is parsed again from the text the person approved.
      parsed = redis.parseRedisCommand(sql);
      if (parsed.key !== plan.table.name) throw fail('invalid_query', 'This is not the change that was shown for approval: open it again');
    }
    Object.assign(plan, { status: 'applying', approvedBy, approvedAt: new Date(now()).toISOString() });
    put(plan);
    try {
      if (plan.revertOf) {
        await redis.applyRedisUndo({ client, db: undoRecord.db, key: undoRecord.key, dump: undoRecord.dump, pttlMs: undoRecord.pttlMs, expect: undoRecord.after });
        Object.assign(plan, { status: 'applied', affectedRows: 1 });
      } else {
        const { undo: kept, after } = await redis.applyRedisChange({ client, parsed, db: plan.redis.db, fingerprint: plan.redis.fingerprint });
        Object.assign(plan, { status: 'applied', affectedRows: 1, undo: keepRedisUndo(plan, parsed, kept, after) });
      }
    } catch (error) {
      if (error.kind === 'row_changed') Object.assign(plan, { status: 'aborted', affectedRows: null, error: plan.revertOf ? 'The key was written again since this change: nothing was undone, so those later writes are kept' : error.message });
      else Object.assign(plan, { status: 'failed', error: safeError(error).message });
    }
    plan.finishedAt = new Date(now()).toISOString();
    put(plan);
    const action = { applied: 'MySQL change applied', aborted: 'MySQL change aborted', failed: 'MySQL change failed' }[plan.status];
    record(action, plan, {
      engine: 'redis', requestedBy: plan.requestedBy, approvedBy, expectedRows: 1, affectedRows: plan.affectedRows ?? null,
      ...(plan.error ? { error: plan.error } : {}),
    }, plan.status === 'applied' ? 'info' : 'warning');
    return plan;
  }

  /** Seals the key as it was before an applied Redis change. */
  function keepRedisUndo(plan, parsed, kept, after) {
    if (!kept) return { available: false, reason: 'redis_too_big' };
    try {
      undo.save(plan.id, { kind: 'redis-undo', db: plan.redis.db, key: parsed.key, dump: kept.dump, pttlMs: kept.pttlMs, after, createdAt: new Date(now()).toISOString() });
    } catch { return { available: false, reason: 'store_unavailable' }; }
    return { available: true, rows: 1 };
  }

  /** The undo of an applied Redis change: a new plan with the sealed DUMP, approved like any other. */
  async function revertRedis(plan) {
    const kept = undo.load(plan.id);
    if (kept?.kind !== 'redis-undo' || typeof kept.key !== 'string') throw fail('not_found', 'The undo of this change is no longer kept');
    const profile = await resolveProfile(plan.profileId);
    const created = await proposeRedis({ profile, profileId: plan.profileId, sql: null, reason: `Undo of change ${plan.id}`, actor: 'ui', revertOf: plan.id, undoRecord: kept });
    plan.revertedBy = created.id;
    put(plan);
    return created;
  }

  // ── MongoDB (#548): one insertOne, or updateOne or deleteOne by _id (lib/mongo/changes.js) ─────
  /** Stores a checked MongoDB plan with the document's fingerprint; the same requests, approval and undo. */
  async function proposeMongo({ profile, profileId, sql, reason, actor, revertOf = null, undoRecord = null }) {
    let prepared = null;
    if (!undoRecord) prepared = await mongo.prepareMongoChange({ profile, client: createClient(profile), sql, mask: profile.maskColumns || [] });
    const target = undoRecord || prepared.parsed;
    const created = now();
    const plan = {
      id: crypto.randomUUID(),
      profileId,
      engine: 'mongo',
      status: 'pending',
      kind: undoRecord ? 'restore' : prepared.parsed.op,
      table: { schema: target.db, name: target.collection },
      sql: undoRecord ? mongo.undoStatement(undoRecord) : prepared.parsed.sql,
      reason: String(reason || '').slice(0, 1000),
      environment: profile.policy.production ? 'production' : 'other',
      expectedRows: 1,
      canApply: Boolean(profile.writer?.user),
      triggers: [],
      cascades: [],
      count: 1,
      explain: null,
      // No rehearsal: MongoDB has no rollback here. The document now and as KUA expects it after.
      dryRun: undoRecord ? { available: false, reason: 'undo_checked_on_apply' } : { available: true, affectedRows: 1, before: prepared.before, after: prepared.after },
      mongo: { fingerprint: undoRecord ? null : prepared.fingerprint, undoPossible: undoRecord ? false : prepared.undoPossible },
      risk: (() => {
        const reasons = profile.policy.production ? ['production'] : [];
        return { level: reasons.length ? 'high' : (!undoRecord && prepared.parsed.op === 'insert' ? 'low' : 'medium'), reasons };
      })(),
      ...(prepared?.notes?.length ? { notes: prepared.notes } : {}),
      requestedBy: actor,
      ...(revertOf ? { revertOf, sealed: true } : {}),
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + PLAN_TTL_MS).toISOString(),
    };
    if (plan.sealed) undo.save(plan.id, { kind: 'plan', sql: plan.sql, dryRun: plan.dryRun, mongo: undoRecord });
    put(plan);
    record(revertOf ? 'MySQL change undo requested' : 'MySQL change requested', plan, { engine: 'mongo', expectedRows: 1, risk: plan.risk.level, requestedBy: actor, ...(revertOf ? { revertOf } : {}) });
    return plan;
  }

  /** Runs an approved MongoDB plan, or its undo, with the write user: one write on that exact document. */
  async function applyMongo(plan, profile, sql, approvedBy) {
    if (!plan.revertOf) requireLevel(profile.policy, 3);
    if (!plan.canApply || !profile.writer?.user) throw fail('no_writer', 'This MongoDB connection has no write user: add one and ask for the change again');
    const client = createClient(profile);
    let parsed = null;
    let undoRecord = null;
    if (plan.revertOf) {
      undoRecord = sealedRecord(plan)?.mongo;
      if (!undoRecord) throw fail('not_found', 'The undo of this change is no longer kept');
    } else {
      // The rules of now: the statement is parsed again from the text the person approved.
      parsed = mongo.parseMongoStatement(sql, { allowedDatabases: profile.agentSchemas?.length ? profile.agentSchemas : null });
      if (parsed.db !== plan.table.schema || parsed.collection !== plan.table.name) throw fail('invalid_query', 'This is not the change that was shown for approval: open it again');
    }
    Object.assign(plan, { status: 'applying', approvedBy, approvedAt: new Date(now()).toISOString() });
    put(plan);
    try {
      if (plan.revertOf) {
        await mongo.applyMongoUndo({ client, db: undoRecord.db, collection: undoRecord.collection, before: undoRecord.before, after: undoRecord.after });
        Object.assign(plan, { status: 'applied', affectedRows: 1 });
      } else {
        const { undo: kept } = await mongo.applyMongoChange({ client, parsed, fingerprint: plan.mongo.fingerprint });
        Object.assign(plan, { status: 'applied', affectedRows: 1, undo: keepMongoUndo(plan, parsed, kept) });
      }
    } catch (error) {
      if (error.kind === 'row_changed') Object.assign(plan, { status: 'aborted', affectedRows: null, error: plan.revertOf ? 'The document was written again since this change: nothing was undone, so those later writes are kept' : error.message });
      else Object.assign(plan, { status: 'failed', error: error.safe ? error.message : 'MongoDB refused the change' });
    }
    plan.finishedAt = new Date(now()).toISOString();
    put(plan);
    const action = { applied: 'MySQL change applied', aborted: 'MySQL change aborted', failed: 'MySQL change failed' }[plan.status];
    record(action, plan, {
      engine: 'mongo', requestedBy: plan.requestedBy, approvedBy, expectedRows: 1, affectedRows: plan.affectedRows ?? null,
      ...(plan.error ? { error: plan.error } : {}),
    }, plan.status === 'applied' ? 'info' : 'warning');
    return plan;
  }

  /** Seals the document before and after an applied MongoDB change. */
  function keepMongoUndo(plan, parsed, kept) {
    if (!kept) return { available: false, reason: 'mongo_too_big' };
    try {
      undo.save(plan.id, { kind: 'mongo-undo', db: parsed.db, collection: parsed.collection, id: mongo.canonical(parsed.id), before: kept.before, after: kept.after, createdAt: new Date(now()).toISOString() });
    } catch { return { available: false, reason: 'store_unavailable' }; }
    return { available: true, rows: 1 };
  }

  /** The undo of an applied MongoDB change: a new plan with the sealed document, approved like any other. */
  async function revertMongo(plan) {
    const kept = undo.load(plan.id);
    if (kept?.kind !== 'mongo-undo' || typeof kept.collection !== 'string') throw fail('not_found', 'The undo of this change is no longer kept');
    const profile = await resolveProfile(plan.profileId);
    const created = await proposeMongo({ profile, profileId: plan.profileId, sql: null, reason: `Undo of change ${plan.id}`, actor: 'ui', revertOf: plan.id, undoRecord: kept });
    plan.revertedBy = created.id;
    put(plan);
    return created;
  }

  // ── DynamoDB (#550): one new item, or one item updated or deleted by key (lib/dynamodb/changes.js) ──
  /** Stores a checked DynamoDB plan with the item's fingerprint and the cost of applying it. */
  async function proposeDynamo({ profile, profileId, sql, reason, actor, revertOf = null, undoRecord = null }) {
    let prepared = null;
    if (!undoRecord) prepared = await dynamo.prepareDynamoChange({ profile, client: createClient(profile), sql, mask: profile.maskColumns || [] });
    const table = undoRecord ? undoRecord.table : prepared.parsed.table;
    const created = now();
    const plan = {
      id: crypto.randomUUID(),
      profileId,
      engine: 'dynamodb',
      status: 'pending',
      kind: undoRecord ? 'restore' : prepared.parsed.op,
      table: { schema: profile.aws?.region || null, name: table },
      sql: undoRecord ? dynamo.undoStatement(undoRecord) : prepared.parsed.sql,
      reason: String(reason || '').slice(0, 1000),
      environment: profile.policy.production ? 'production' : 'other',
      expectedRows: 1,
      canApply: Boolean(profile.writer?.awsProfile),
      triggers: [],
      cascades: [],
      count: 1,
      explain: null,
      // No rehearsal: DynamoDB has no rollback. The item now and as KUA expects it after.
      dryRun: undoRecord ? { available: false, reason: 'undo_checked_on_apply' } : { available: true, affectedRows: 1, before: prepared.before, after: prepared.after },
      dynamo: { fingerprint: undoRecord ? null : prepared.fingerprint, undoPossible: undoRecord ? false : prepared.undoPossible, cost: prepared?.cost || null },
      risk: (() => {
        const reasons = profile.policy.production ? ['production'] : [];
        return { level: reasons.length ? 'high' : (!undoRecord && prepared.parsed.op === 'insert' ? 'low' : 'medium'), reasons };
      })(),
      ...(prepared?.notes?.length ? { notes: prepared.notes } : {}),
      requestedBy: actor,
      ...(revertOf ? { revertOf, sealed: true } : {}),
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + PLAN_TTL_MS).toISOString(),
    };
    if (plan.sealed) undo.save(plan.id, { kind: 'plan', sql: plan.sql, dryRun: plan.dryRun, dynamo: undoRecord });
    put(plan);
    record(revertOf ? 'MySQL change undo requested' : 'MySQL change requested', plan, { engine: 'dynamodb', expectedRows: 1, risk: plan.risk.level, requestedBy: actor, ...(revertOf ? { revertOf } : {}) });
    return plan;
  }

  /** Runs an approved DynamoDB plan, or its undo, with the write profile: one conditioned write. */
  async function applyDynamo(plan, profile, sql, approvedBy) {
    if (!plan.revertOf) requireLevel(profile.policy, 3);
    if (!plan.canApply || !profile.writer?.awsProfile) throw fail('no_writer', 'This DynamoDB connection has no write profile: choose one and ask for the change again');
    const client = createClient(profile);
    let parsed = null;
    let undoRecord = null;
    if (plan.revertOf) {
      undoRecord = sealedRecord(plan)?.dynamo;
      if (!undoRecord) throw fail('not_found', 'The undo of this change is no longer kept');
    } else {
      // The rules of now: the statement is parsed again from the text the person approved.
      parsed = dynamo.parseDynamoStatement(sql);
      if (parsed.table !== plan.table.name) throw fail('invalid_query', 'This is not the change that was shown for approval: open it again');
    }
    Object.assign(plan, { status: 'applying', approvedBy, approvedAt: new Date(now()).toISOString() });
    put(plan);
    try {
      if (plan.revertOf) {
        await dynamo.applyDynamoUndo({ client, table: undoRecord.table, before: undoRecord.before, after: undoRecord.after, keyNames: undoRecord.keyNames });
        Object.assign(plan, { status: 'applied', affectedRows: 1 });
      } else {
        const { undo: kept, consumed } = await dynamo.applyDynamoChange({ client, parsed, fingerprint: plan.dynamo.fingerprint });
        Object.assign(plan, { status: 'applied', affectedRows: 1, undo: keepDynamoUndo(plan, parsed, kept), dynamo: { ...plan.dynamo, consumed } });
      }
    } catch (error) {
      if (error.kind === 'row_changed') Object.assign(plan, { status: 'aborted', affectedRows: null, error: plan.revertOf ? 'The item was written again since this change: nothing was undone, so those later writes are kept' : error.message });
      else Object.assign(plan, { status: 'failed', error: error.safe || error.kind === 'forbidden' ? error.message : 'DynamoDB refused the change' });
    }
    plan.finishedAt = new Date(now()).toISOString();
    put(plan);
    const action = { applied: 'MySQL change applied', aborted: 'MySQL change aborted', failed: 'MySQL change failed' }[plan.status];
    record(action, plan, {
      engine: 'dynamodb', requestedBy: plan.requestedBy, approvedBy, expectedRows: 1, affectedRows: plan.affectedRows ?? null,
      ...(plan.error ? { error: plan.error } : {}),
    }, plan.status === 'applied' ? 'info' : 'warning');
    return plan;
  }

  /** Seals the item before and after an applied DynamoDB change. */
  function keepDynamoUndo(plan, parsed, kept) {
    if (!kept) return { available: false, reason: 'dynamo_too_big' };
    try {
      undo.save(plan.id, { kind: 'dynamo-undo', table: parsed.table, key: dynamo.keyText(parsed, kept.keyNames), keyNames: kept.keyNames, before: kept.before, after: kept.after, createdAt: new Date(now()).toISOString() });
    } catch { return { available: false, reason: 'store_unavailable' }; }
    return { available: true, rows: 1 };
  }

  /** The undo of an applied DynamoDB change: a new plan with the sealed item, approved like any other. */
  async function revertDynamo(plan) {
    const kept = undo.load(plan.id);
    if (kept?.kind !== 'dynamo-undo' || typeof kept.table !== 'string') throw fail('not_found', 'The undo of this change is no longer kept');
    const profile = await resolveProfile(plan.profileId);
    const created = await proposeDynamo({ profile, profileId: plan.profileId, sql: null, reason: `Undo of change ${plan.id}`, actor: 'ui', revertOf: plan.id, undoRecord: kept });
    plan.revertedBy = created.id;
    put(plan);
    return created;
  }

  // ── Firestore (#550): one new document, or one document updated or deleted by path (lib/firestore/changes.js) ──
  /** Stores a checked Firestore plan with the document's fingerprint and the cost of applying it. */
  async function proposeFirestore({ profile, profileId, sql, reason, actor, revertOf = null, undoRecord = null }) {
    let prepared = null;
    if (!undoRecord) prepared = await firestore.prepareFirestoreChange({ profile, client: createClient(profile), sql, mask: profile.maskColumns || [] });
    const path = undoRecord ? undoRecord.path : prepared.parsed.path;
    const created = now();
    const plan = {
      id: crypto.randomUUID(),
      profileId,
      engine: 'firestore',
      status: 'pending',
      kind: undoRecord ? 'restore' : prepared.parsed.op,
      table: { schema: profile.gcp?.database || '(default)', name: path },
      sql: undoRecord ? firestore.undoStatement(undoRecord) : prepared.parsed.sql,
      reason: String(reason || '').slice(0, 1000),
      environment: profile.policy.production ? 'production' : 'other',
      expectedRows: 1,
      canApply: Boolean(profile.writer?.user),
      triggers: [],
      cascades: [],
      count: 1,
      explain: null,
      // No rehearsal: Firestore has no rollback. The document now and as KUA will write it.
      dryRun: undoRecord ? { available: false, reason: 'undo_checked_on_apply' } : { available: true, affectedRows: 1, before: prepared.before, after: prepared.after },
      firestore: { fingerprint: undoRecord ? null : prepared.fingerprint, undoPossible: undoRecord ? false : prepared.undoPossible, cost: prepared?.cost || null },
      risk: (() => {
        const reasons = profile.policy.production ? ['production'] : [];
        return { level: reasons.length ? 'high' : (!undoRecord && prepared.parsed.op === 'insert' ? 'low' : 'medium'), reasons };
      })(),
      ...(prepared?.notes?.length ? { notes: prepared.notes } : {}),
      requestedBy: actor,
      ...(revertOf ? { revertOf, sealed: true } : {}),
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + PLAN_TTL_MS).toISOString(),
    };
    if (plan.sealed) undo.save(plan.id, { kind: 'plan', sql: plan.sql, dryRun: plan.dryRun, firestore: undoRecord });
    put(plan);
    record(revertOf ? 'MySQL change undo requested' : 'MySQL change requested', plan, { engine: 'firestore', expectedRows: 1, risk: plan.risk.level, requestedBy: actor, ...(revertOf ? { revertOf } : {}) });
    return plan;
  }

  /** Runs an approved Firestore plan, or its undo, with the write profile: one preconditioned write. */
  async function applyFirestore(plan, profile, sql, approvedBy) {
    if (!plan.revertOf) requireLevel(profile.policy, 3);
    if (!plan.canApply || !profile.writer?.user) throw fail('no_writer', 'This Firestore connection has no write profile: choose one and ask for the change again');
    const client = createClient(profile);
    let parsed = null;
    let undoRecord = null;
    if (plan.revertOf) {
      undoRecord = sealedRecord(plan)?.firestore;
      if (!undoRecord) throw fail('not_found', 'The undo of this change is no longer kept');
    } else {
      // The rules of now: the statement is parsed again from the text the person approved.
      parsed = firestore.parseFirestoreStatement(sql);
      if (parsed.path !== plan.table.name) throw fail('invalid_query', 'This is not the change that was shown for approval: open it again');
    }
    Object.assign(plan, { status: 'applying', approvedBy, approvedAt: new Date(now()).toISOString() });
    put(plan);
    try {
      if (plan.revertOf) {
        await firestore.applyFirestoreUndo({ client, path: undoRecord.path, before: undoRecord.before, after: undoRecord.after, afterTime: undoRecord.afterTime });
        Object.assign(plan, { status: 'applied', affectedRows: 1 });
      } else {
        const { undo: kept } = await firestore.applyFirestoreChange({ client, parsed, fingerprint: plan.firestore.fingerprint });
        Object.assign(plan, { status: 'applied', affectedRows: 1, undo: keepFirestoreUndo(plan, parsed, kept) });
      }
    } catch (error) {
      if (error.kind === 'row_changed') Object.assign(plan, { status: 'aborted', affectedRows: null, error: plan.revertOf ? 'The document was written again since this change: nothing was undone, so those later writes are kept' : error.message });
      else Object.assign(plan, { status: 'failed', error: error.safe || error.kind === 'forbidden' ? error.message : 'Firestore refused the change' });
    }
    plan.finishedAt = new Date(now()).toISOString();
    put(plan);
    const action = { applied: 'MySQL change applied', aborted: 'MySQL change aborted', failed: 'MySQL change failed' }[plan.status];
    record(action, plan, {
      engine: 'firestore', requestedBy: plan.requestedBy, approvedBy, expectedRows: 1, affectedRows: plan.affectedRows ?? null,
      ...(plan.error ? { error: plan.error } : {}),
    }, plan.status === 'applied' ? 'info' : 'warning');
    return plan;
  }

  /** Seals the document before and after an applied Firestore change. */
  function keepFirestoreUndo(plan, parsed, kept) {
    if (!kept) return { available: false, reason: 'firestore_too_big' };
    try {
      undo.save(plan.id, { kind: 'firestore-undo', path: parsed.path, before: kept.before, after: kept.after, afterTime: kept.afterTime, createdAt: new Date(now()).toISOString() });
    } catch { return { available: false, reason: 'store_unavailable' }; }
    return { available: true, rows: 1 };
  }

  /** The undo of an applied Firestore change: a new plan with the sealed document, approved like any other. */
  async function revertFirestore(plan) {
    const kept = undo.load(plan.id);
    if (kept?.kind !== 'firestore-undo' || typeof kept.path !== 'string') throw fail('not_found', 'The undo of this change is no longer kept');
    const profile = await resolveProfile(plan.profileId);
    const created = await proposeFirestore({ profile, profileId: plan.profileId, sql: null, reason: `Undo of change ${plan.id}`, actor: 'ui', revertOf: plan.id, undoRecord: kept });
    plan.revertedBy = created.id;
    put(plan);
    return created;
  }

  /** Seals the edits that undo an applied PostgreSQL change (as the data viewer's undo). */
  function keepPostgresUndo(plan, prepared, inverse) {
    if (prepared.cascades?.length) return { available: false, reason: 'cascades' };
    if (!inverse?.length) return { available: false, reason: plan.affectedRows === 0 ? 'no_rows' : 'new_keys_unknown' };
    try {
      undo.save(plan.id, { kind: 'pg-edits', schema: prepared.table.schema, table: prepared.table.name, op: inverse[0].op, edits: inverse, createdAt: new Date(now()).toISOString() });
    } catch { return { available: false, reason: 'store_unavailable' }; }
    return { available: true, rows: inverse.length };
  }

  /** The undo of an applied PostgreSQL change: a new plan with the sealed edits, approved like any other. */
  async function revertPostgres(plan) {
    const kept = undo.load(plan.id);
    if (kept?.kind !== 'pg-edits' || !Array.isArray(kept.edits)) throw fail('not_found', 'The undo of this change is no longer kept');
    const profile = await resolveProfile(plan.profileId);
    const keyed = KEYED[plan.engine];
    const table = await keyed.currentTable(createClient(profile), kept.schema, kept.table);
    const created = await proposePostgres({
      profile: { ...profile, agentSchemas: null }, profileId: plan.profileId, reason: `Undo of change ${plan.id}`, actor: 'ui', revertOf: plan.id,
      undoEdits: { table, op: kept.op || kept.edits[0]?.op || 'update', edits: kept.edits, sql: keyed.undoStatements(table, kept.edits) },
    });
    plan.revertedBy = created.id;
    put(plan);
    return created;
  }

  /** Inspects, rehearses and stores a checked statement as a pending plan. */
  async function propose({ profile, profileId, parsed, reason, actor, revertOf = null, warnings = [], personal = false }) {
    const client = createClient(profile);
    const facts = await inspect(client, profile, parsed, { undo: Boolean(revertOf) });
    let rehearsal = { explain: null, fingerprint: null, dryRun: { available: false, reason: parsed.kind === 'ddl' ? 'ddl_commits' : 'no_writer' } };
    if (parsed.kind !== 'ddl' && profile.writer?.user) rehearsal = await rehearse(client, profile, parsed, facts);

    const expectedRows = parsed.kind === 'ddl' ? null : (rehearsal.dryRun.available ? rehearsal.dryRun.affectedRows : facts.count);
    const notes = parsed.kind === 'ddl' ? commitNotes(parsed, facts.impact) : [
      ...(facts.triggers?.length ? ['triggers_not_rehearsed'] : []),
      ...(facts.cascades?.length ? ['cascades_not_counted'] : []),
      ...(parsed.kind === 'insert' || parsed.kind === 'replace' ? ['inserts_not_fingerprinted'] : []),
    ];
    const created = now();
    const plan = {
      id: crypto.randomUUID(),
      profileId,
      status: 'pending',
      kind: parsed.kind,
      ...(parsed.ddl ? { ddl: parsed.ddl } : {}),
      table: parsed.table,
      sql: parsed.sql,
      reason: String(reason || '').slice(0, 1000),
      environment: profile.policy.production ? 'production' : 'other',
      expectedRows,
      // DDL (never rehearsed), or DML checked with the write user: the fingerprint of the rows it
      // touches, or for an INSERT the rows it adds in a rehearsal.
      canApply: Boolean(profile.writer?.user) && (parsed.kind === 'ddl' || Boolean(rehearsal.fingerprint) || rehearsal.dryRun.available),
      tableInfo: facts.info,
      ...(facts.impact ? { ddlImpact: facts.impact } : {}),
      ...(facts.setting ? { setting: facts.setting } : {}),
      triggers: facts.triggers || [],
      cascades: facts.cascades || [],
      count: facts.count ?? null,
      explain: rehearsal.explain,
      dryRun: rehearsal.dryRun.available ? rehearsal.dryRun : { ...rehearsal.dryRun, before: facts.before || null },
      fingerprint: rehearsal.fingerprint,
      risk: riskOf({ parsed, production: profile.policy.production, expectedRows, dryRun: rehearsal.dryRun, triggers: facts.triggers, cascades: facts.cascades, impact: facts.impact }),
      ...(notes.length ? { notes } : {}),
      requestedBy: actor,
      ...(revertOf ? { revertOf, sealed: true } : {}),
      ...(warnings.length ? { warnings } : {}),
      createdAt: new Date(created).toISOString(),
      expiresAt: new Date(created + PLAN_TTL_MS).toISOString(),
    };
    if (warnings.includes('changed_since')) {
      plan.risk = { level: 'high', reasons: [...new Set([...plan.risk.reasons, 'changed_since'])] };
    }
    if (plan.sealed) undo.save(plan.id, { kind: 'plan', sql: plan.sql, dryRun: plan.dryRun });
    if (personal) undo.save(plan.id, { kind: 'personal', sql: plan.sql });
    put(plan);
    record(revertOf ? 'MySQL change undo requested' : 'MySQL change requested', plan, { expectedRows, risk: plan.risk.level, requestedBy: actor, ...(revertOf ? { revertOf } : {}) });
    return plan;
  }

  /**
   * Proposes the undo of an applied change, from the statement KUA sealed when it applied it. It is
   * a new plan: rehearsed, fingerprinted and approved in the desktop app like any other.
   */
  async function revert(id) {
    const plan = get(id);
    if (plan.status !== 'applied' || !plan.undo?.available) throw fail('invalid_query', 'KUA kept no undo for this change');
    const earlier = plan.revertedBy ? store.get(plan.revertedBy) : null;
    if (earlier && ['pending', 'applying', 'applied'].includes(expire(earlier).status)) return reveal(earlier);
    if (isKeyed(plan.engine)) return revertPostgres(plan);
    if (plan.engine === 'redis') return revertRedis(plan);
    if (plan.engine === 'mongo') return revertMongo(plan);
    if (plan.engine === 'dynamodb') return revertDynamo(plan);
    if (plan.engine === 'firestore') return revertFirestore(plan);
    const kept = undo.load(plan.id);
    if (kept?.kind !== 'inverse' || typeof kept.sql !== 'string') throw fail('not_found', 'The undo of this change is no longer kept');
    const profile = await resolveProfile(plan.profileId);
    const parsed = parseWriteStatement(kept.sql, { generated: true });
    // Rows written again since the change: the undo overwrites those later edits. Compared by
    // digest only; no value is shown.
    const warnings = [];
    try {
      if (await changedSince(profile, kept)) warnings.push('changed_since');
    } catch { warnings.push('changed_since_unknown'); }
    // The person asks for it: the limits KUA puts on agents (schemas) do not apply.
    const created = await propose({ profile: { ...profile, agentSchemas: null }, profileId: plan.profileId, parsed, reason: `Undo of change ${plan.id}`, actor: 'ui', revertOf: plan.id, warnings });
    plan.revertedBy = created.id;
    put(plan);
    return created;
  }

  function get(id) {
    const plan = store.get(String(id || ''));
    if (!plan) throw fail('not_found', `No MySQL change "${id}"`);
    return expire(plan);
  }

  const list = ({ status } = {}) => store.list().map(expire)
    .filter(plan => !status || plan.status === status)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  // A connection that no longer exists cannot approve anything (#556): its pending plans are cancelled.
  function cancel(plan, reason) {
    Object.assign(plan, { status: 'cancelled', cancelledAt: new Date(now()).toISOString(), cancelReason: reason });
    put(plan);
    record('MySQL change cancelled', plan, { reason }, 'warning');
    return plan;
  }

  /** When a connection is deleted: cancels its pending plans and drops the sealed undo of all its plans. */
  function forgetConnection(profileId) {
    let cancelled = 0;
    for (const plan of store.list().map(expire)) {
      if (plan.profileId !== profileId) continue;
      if (plan.status === 'pending') { cancel(plan, 'connection_deleted'); cancelled += 1; }
      try { undo.remove?.(plan.id); } catch { /* best effort: undo files also expire after 30 days */ }
    }
    return { cancelled };
  }

  /** Pending plans of connections that are gone (deleted before #556): cancelled, never shown as pending. */
  function cancelOrphans(existingIds) {
    const existing = new Set(existingIds);
    let cancelled = 0;
    for (const plan of store.list().map(expire)) {
      if (plan.status === 'pending' && !existing.has(plan.profileId)) { cancel(plan, 'connection_deleted'); cancelled += 1; }
    }
    return cancelled;
  }

  function reject(id, { by = 'ui' } = {}) {
    const plan = get(id);
    if (plan.status !== 'pending') return plan;
    Object.assign(plan, { status: 'rejected', rejectedAt: new Date(now()).toISOString(), rejectedBy: by });
    put(plan);
    record('MySQL change rejected', plan, { rejectedBy: by });
    return plan;
  }

  /**
   * Runs an approved plan. Only the KUA desktop app calls it, after a person confirmed it, with
   * the hash of the SQL it showed them (sqlHash).
   */
  async function apply(id, { approvedBy = 'desktop', sqlHash = '' } = {}) {
    const plan = get(id);
    if (FINAL.has(plan.status) || plan.status === 'applying') return plan;
    const sql = sqlOf(plan);
    if (!sql) throw fail('not_found', 'The statement of this change is no longer kept');
    if (sqlHash !== sha256(sql)) throw fail('invalid_query', 'This is not the change that was shown for approval: open it again');
    let profile;
    try {
      profile = await resolveProfile(plan.profileId);
    } catch (error) {
      if (error.kind !== 'not_found') throw error;
      cancel(plan, 'connection_deleted');
      throw fail('not_found', 'The connection of this change was deleted: the change was cancelled');
    }
    if (isKeyed(plan.engine)) return applyPostgres(plan, profile, sql, approvedBy);
    if (plan.engine === 'redis') return applyRedis(plan, profile, sql, approvedBy);
    if (plan.engine === 'mongo') return applyMongo(plan, profile, sql, approvedBy);
    if (plan.engine === 'dynamodb') return applyDynamo(plan, profile, sql, approvedBy);
    if (plan.engine === 'firestore') return applyFirestore(plan, profile, sql, approvedBy);
    // The rules of now, not of when it was proposed: the statement and its schemas again. An undo
    // is asked by the person, not an agent: the agent level and schemas do not apply to it.
    const parsed = parseWriteStatement(sql, { generated: Boolean(plan.revertOf) });
    if (!plan.revertOf && !isPersonal(plan, sql)) {
      requireLevel(profile.policy, 3);
      checkSchemas(profile, parsed);
    }
    if (plan.kind === 'ddl' && profile.policy.production && !profile.allowDdl) throw fail('policy', 'This production connection does not accept DDL');
    if (!plan.canApply) throw fail('no_writer', 'This change was not rehearsed with the write user: ask for it again now that the connection has one');
    Object.assign(plan, { status: 'applying', approvedBy, approvedAt: new Date(now()).toISOString() });
    put(plan);
    const abort = (message, affectedRows = null) => ({ status: 'aborted', affectedRows, error: message });
    try {
      const outcome = await createClient(profile).writeSession(async (query, server) => {
        const binlog = async () => {
          for (const statement of server.engine === 'mariadb' ? ['SHOW MASTER STATUS'] : ['SHOW BINARY LOG STATUS', 'SHOW MASTER STATUS']) {
            try {
              const [row] = await query(statement);
              if (row?.File) return { file: row.File, position: Number(row.Position) };
            } catch { /* needs a privilege, or another version: optional */ }
          }
          return null;
        };
        if (parsed.setting) {
          const { variable } = parsed.setting;
          if (!sameValue(await readSetting(query, variable), plan.setting?.before)) return abort(`${variable} changed since this was requested. Nothing was changed: ask for it again`);
          await query(sql);
          return { status: 'applied', affectedRows: 0, undo: keepSettingUndo(plan, await readSetting(query, variable)) };
        }
        if (plan.kind === 'ddl') {
          const result = await query(sql);
          if (maintenanceFailed(result)) throw fail('failed', `MySQL could not finish the ${plan.ddl.toUpperCase()}. Its message is not shown because it can carry row values: see the server's error log`);
          return { status: 'applied', affectedRows: Number(result?.affectedRows ?? 0), binlog: await binlog() };
        }
        await query('START TRANSACTION');
        const columns = plan.fingerprint?.columns;
        const locked = plan.fingerprint ? await lockRows(query, parsed, columns) : null;
        if (plan.fingerprint && digest(locked) !== plan.fingerprint.before) {
          await query('ROLLBACK');
          return abort('The rows this change touches changed since it was rehearsed. Nothing was changed: ask for it again');
        }
        // The rows as they are, every column, for the undo (inverse.js): read in this transaction.
        let undoColumns = null;
        let original = null;
        if (locked && locked.length <= MAX_UNDO_ROWS) {
          undoColumns = (await query(`SELECT COLUMN_NAME AS name, EXTRA AS extra FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`, [parsed.table.schema, parsed.table.name]))
            .map(column => ({ name: column.name, generated: /\b(VIRTUAL|STORED) GENERATED\b/i.test(column.extra || '') }));
          original = await lockRows(query, parsed, undoColumns.map(column => column.name));
        }
        const result = await query(sql);
        const affectedRows = Number(result?.affectedRows ?? 0);
        if (plan.expectedRows !== null && affectedRows > plan.expectedRows) {
          await query('ROLLBACK');
          return abort(`It would change ${affectedRows} rows; the approved preview found ${plan.expectedRows}. Nothing was changed: preview it again`, affectedRows);
        }
        if (plan.fingerprint?.after) {
          const changed = await rowsAfter(query, parsed, columns, plan.tableInfo.primaryKey, locked);
          if (!changed || digest(changed) !== plan.fingerprint.after) {
            await query('ROLLBACK');
            return abort('The change gave other values than in its rehearsal. Nothing was changed: ask for it again', affectedRows);
          }
        }
        const originalAfter = original && parsed.kind === 'update' ? await rowsAfter(query, parsed, undoColumns.map(column => column.name), plan.tableInfo.primaryKey, original) : null;
        await query('COMMIT');
        return { status: 'applied', affectedRows, binlog: await binlog(), undo: keepUndo(plan, parsed, { locked, undoColumns, original, originalAfter }) };
      }, { timeoutMs: APPLY_TIMEOUT_MS });
      Object.assign(plan, outcome, { finishedAt: new Date(now()).toISOString() });
    } catch (error) {
      const shown = safeError(error);
      // KUA stopped waiting, but MySQL may still be running it: DDL then commits on its own.
      const unknown = error.kind === 'timeout' && plan.kind === 'ddl';
      Object.assign(plan, {
        status: unknown ? 'unknown' : 'failed',
        error: unknown ? 'KUA stopped waiting for MySQL, which may still be running the change. Check the table before doing anything else' : shown.message,
        ...(error.mysqlCode ? { mysqlCode: error.mysqlCode } : {}),
        finishedAt: new Date(now()).toISOString(),
      });
    }
    put(plan);
    const action = { applied: 'MySQL change applied', aborted: 'MySQL change aborted', failed: 'MySQL change failed', unknown: 'MySQL change failed' }[plan.status];
    record(action, plan, {
      requestedBy: plan.requestedBy, approvedBy, expectedRows: plan.expectedRows, affectedRows: plan.affectedRows ?? null,
      ...(plan.binlog ? { binlog: plan.binlog } : {}), ...(plan.error ? { error: plan.error } : {}),
    }, plan.status === 'applied' ? 'info' : 'warning');
    return plan;
  }

  /** True when the rows of an applied change are no longer as that change left them. */
  async function changedSince(profile, kept) {
    if (kept.setting) return createClient(profile).session(async query => !sameValue(await readSetting(query, kept.setting.variable), kept.setting.after));
    const columns = kept.columns;
    // The record went through JSON: binary key values come back as { type: 'Buffer', data }.
    const revive = value => (value && typeof value === 'object' && value.type === 'Buffer' && Array.isArray(value.data) ? Buffer.from(value.data) : value);
    const shaped = kept.keyRows.map(row => row.map(revive)).map(values => {
      const row = new Array(columns.length).fill(null);
      kept.primaryKey.forEach((name, index) => { row[columns.indexOf(name)] = values[index]; });
      return row;
    });
    const parsed = { table: kept.table };
    return createClient(profile).writeSession(async query => {
      const found = await rowsAfter(query, parsed, columns, kept.primaryKey, shaped);
      if (kept.kind === 'inverse' && kept.deleted) return Boolean(found?.length);
      return !found || digest(found) !== kept.afterDigest;
    }, { timeoutMs: 20000 });
  }

  /** The undo of SET PERSIST: the value the setting had. */
  function keepSettingUndo(plan, after) {
    const { variable, before } = plan.setting;
    const sql = `SET PERSIST ${variable} = ${before}`;
    try {
      parseWriteStatement(sql, { generated: true });
      undo.save(plan.id, { kind: 'inverse', sql, rows: 0, setting: { variable, before, after }, createdAt: new Date(now()).toISOString() });
    } catch { return { available: false, reason: 'store_unavailable' }; }
    return { available: true, rows: 0 };
  }

  /** Seals the statement that undoes an applied UPDATE or DELETE; says why there is none otherwise. */
  function keepUndo(plan, parsed, { locked, undoColumns, original, originalAfter }) {
    if (parsed.kind !== 'update' && parsed.kind !== 'delete') return { available: false, reason: 'not_supported' };
    // Rows changed through foreign keys are not kept: an undo would bring back only half.
    if (plan.cascades?.length) return { available: false, reason: 'cascades' };
    if (!original) return { available: false, reason: locked && locked.length > MAX_UNDO_ROWS ? 'too_many_rows' : 'not_supported' };
    const inverse = buildInverse({ kind: parsed.kind, table: parsed.table, columns: undoColumns, primaryKey: plan.tableInfo?.primaryKey || [], before: original, after: originalAfter });
    if (inverse.unavailable) return { available: false, reason: inverse.unavailable };
    try {
      parseWriteStatement(inverse.sql, { generated: true });
    } catch { return { available: false, reason: 'unsupported_values' }; }
    try {
      const primaryKey = plan.tableInfo?.primaryKey || [];
      const names = undoColumns.map(column => column.name);
      const positions = primaryKey.map(name => names.indexOf(name));
      if (!primaryKey.length || positions.some(position => position < 0)) return { available: false, reason: 'no_primary_key' };
      undo.save(plan.id, {
        kind: 'inverse', sql: inverse.sql, rows: inverse.rows, createdAt: new Date(now()).toISOString(),
        table: parsed.table, columns: names, primaryKey,
        keyRows: original.map(row => positions.map(position => row[position])),
        ...(parsed.kind === 'delete' ? { deleted: true } : { afterDigest: digest(originalAfter) }),
      });
    } catch { return { available: false, reason: 'store_unavailable' }; }
    return { available: true, rows: inverse.rows };
  }

  return { preview, requestSuggestion, get, list, reject, apply, revert, reveal, forgetConnection, cancelOrphans };
}

module.exports = { PLAN_TTL_MS, MAX_PENDING, MAX_ROWS_CHANGED, createFileStore, createMysqlChanges, memoryStore, sha256 };
