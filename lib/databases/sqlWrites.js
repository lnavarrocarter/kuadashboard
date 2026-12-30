'use strict';
/**
 * lib/databases/sqlWrites.js
 * Writes from the person's SQL editor (#560): one INSERT, UPDATE or DELETE on one table with a
 * primary or unique key, in MySQL, MariaDB, PostgreSQL and SQLite files that allow changes (#549),
 * through the same review as the data viewer (#557). SQLite reads the statement as PostgreSQL
 * does (double-quoted names, RETURNING for an insert's keys) and locks the file, not rows. SQL
 * Server (#627) reads [bracketed] names, locks rows with WITH (UPDLOCK, HOLDLOCK) and gives an
 * insert's keys with OUTPUT INSERTED.
 *
 *   parseWriteStatement(engine, sql)  → { op, schema, table, alias, where, columns, sql }
 *   runSqlWrite(writeSession, engine, { parsed, table, mode: 'preview' | 'apply', expect })
 *
 * KUA runs the person's statement as written, as the connection's write user, inside a
 * transaction. Before it, KUA locks and reads whole every row the statement will touch
 * (SELECT * … WHERE <the same condition> FOR UPDATE), so it can show them and undo them. The
 * statement must then touch exactly those rows; otherwise nothing is applied. The preview rolls
 * back; apply commits only when the row count is the one the preview showed. The undo is a list of
 * viewer edits (lib/databases/edits.js), so it applies with the viewer's checks.
 *
 * Only what can be undone exactly is accepted: no joins, no ORDER BY/LIMIT, no upserts, no
 * change to a key column. An INSERT whose new keys KUA cannot tell (MySQL without the key in the
 * values) is applied without undo, and the preview says so.
 */

const mysqlQuery = require('../mysql/readQuery');
const postgresQuery = require('../postgres/readQuery');
const mssqlQuery = require('../mssql/readQuery');
const { storedValue } = require('./edits');

const MAX_ROWS = 500;
const SAMPLE_ROWS = 50;
const SAMPLE_CHARS = 200;
const MAX_SQL_CHARS = 20000;

const refuse = message => Object.assign(new Error(message), { kind: 'invalid_query' });
const isWord = (token, word) => token?.type === 'word' && token.upper === word;
const isPunct = (token, value) => token?.type === 'punct' && token.value === value;

// Words refused anywhere in a write from the editor: other statements, files, locks, waits.
const MYSQL_REFUSED = new Set([
  'OUTFILE', 'DUMPFILE', 'CREATE', 'DROP', 'ALTER', 'TRUNCATE', 'GRANT', 'REVOKE', 'RENAME', 'CALL', 'HANDLER',
  'LOAD', 'LOCK', 'UNLOCK', 'PROCEDURE', 'KILL', 'SHUTDOWN', 'PREPARE', 'EXECUTE', 'DEALLOCATE', 'ANALYZE',
  'OPTIMIZE', 'REPAIR', 'FLUSH', 'PURGE', 'INSTALL', 'UNINSTALL', 'SLEEP', 'BENCHMARK', 'GET_LOCK', 'RELEASE_LOCK',
  'RELEASE_ALL_LOCKS', 'LOAD_FILE', 'MASTER_POS_WAIT', 'SOURCE_POS_WAIT', 'WAIT_FOR_EXECUTED_GTID_SET',
  'WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS', 'MASTER_GTID_WAIT', 'SYS_EXEC', 'SYS_EVAL', 'REPLACE', 'IGNORE',
  'DELAYED', 'LOW_PRIORITY', 'HIGH_PRIORITY', 'QUICK', 'PARTITION', 'DUPLICATE',
]);
// SQLite: other databases, settings and the file itself; INSERT OR … and upserts replace rows unseen.
const SQLITE_REFUSED = new Set(['ATTACH', 'DETACH', 'PRAGMA', 'VACUUM', 'REINDEX', 'ANALYZE', 'CREATE', 'DROP', 'ALTER', 'REPLACE', 'CONFLICT', 'RETURNING', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'TRANSACTION']);
const SQLITE_FUNCTIONS = /^(load_extension|readfile|writefile|edit|fts3_tokenizer|sqlite_dbpage|zipfile|fsdir|unhex_?file)$/i;
const POSTGRES_REFUSED = new Set(['MERGE', 'COPY', 'ONLY', 'CONFLICT', 'RETURNING', 'OVERRIDING', 'CURRENT', 'TRUNCATE', 'DROP', 'ALTER', 'CREATE', 'GRANT', 'REVOKE', 'LOCK', 'NOTIFY', 'LISTEN']);
// SQL Server (#627): other statements and servers, TOP (which rows), OUTPUT (the review shows the
// rows), table hints and MERGE, and anything outside the transaction.
const MSSQL_REFUSED = new Set(['MERGE', 'OUTPUT', 'TOP', 'WITH', 'OPENROWSET', 'OPENQUERY', 'OPENDATASOURCE', 'EXEC', 'EXECUTE', 'DROP', 'ALTER', 'CREATE', 'TRUNCATE',
  'GRANT', 'REVOKE', 'DENY', 'WAITFOR', 'KILL', 'SHUTDOWN', 'DBCC', 'BULK', 'DECLARE', 'GO', 'BEGIN', 'COMMIT', 'ROLLBACK', 'SAVE', 'USE', 'BACKUP', 'RESTORE', 'RECONFIGURE', 'OPTION']);
const MSSQL_FUNCTIONS = /^(xp_|sp_|fn_dblog|fn_dump_dblog)/i;
// Clauses that end the WHERE of a single-table write and would change which rows it touches.
const AFTER_WHERE = { mysql: new Set(['ORDER', 'LIMIT']), postgres: new Set([]), sqlite: new Set(['ORDER', 'LIMIT']), mssql: new Set(['ORDER', 'OPTION']) };
const POSTGRES_FUNCTIONS = /^(pg_(terminate|cancel)_backend|pg_reload_conf|pg_rotate_logfile|pg_(try_)?advisory_|pg_sleep|pg_read_|pg_ls_|pg_stat_file|pg_file_|pg_switch_wal|pg_create_|pg_drop_|pg_promote|pg_logical_|pg_replication_|pg_wal_replay_|pg_notify|pg_export_snapshot|pg_backup_|pg_start_backup|pg_stop_backup|dblink|lo_|set_config|setval|pg_log_backend_memory_contexts)/i;

const WRITE_STARTS = new Set(['INSERT', 'UPDATE', 'DELETE']);

const nameOf = (engine, token) => {
  if (!token) return null;
  if (token.type === 'identifier') return engine === 'postgres' || engine === 'sqlite' || engine === 'mssql' ? token.value : token.value.slice(1, -1).replace(/``/g, '`');
  if (token.type === 'word') return engine === 'postgres' ? token.value.toLowerCase() : token.value;
  return null;
};

/** The statement kind when the text starts like a write, without checking the rest. */
function writeKind(sql) {
  const match = /^\s*(?:--[^\n]*\n\s*)*(insert|update|delete)\b/i.exec(String(sql || ''));
  return match ? match[1].toLowerCase() : null;
}

/**
 * Checks one write from the editor and finds its table, alias, WHERE and the columns it sets.
 * Throws kind 'invalid_query' with a message the person can act on.
 */
function parseWriteStatement(engine, sql) {
  const sqlite = engine === 'sqlite';
  const mssql = engine === 'mssql';
  // SQLite's grammar is PostgreSQL's here: double-quoted names, DEFAULT VALUES, no SET form.
  // SQL Server's too, for what this parser reads (DEFAULT VALUES, VALUES lists), with its own tokens.
  const pg = engine === 'postgres' || sqlite || mssql;
  if (typeof sql !== 'string' || !sql.trim()) throw refuse('"sql" is required');
  if (sql.length > MAX_SQL_CHARS) throw refuse(`The statement is longer than ${MAX_SQL_CHARS} characters`);
  const tokens = (mssql ? mssqlQuery : pg ? postgresQuery : mysqlQuery).tokenize(sql);
  while (tokens.length && isPunct(tokens[tokens.length - 1], ';')) tokens.pop();
  if (!tokens.length) throw refuse('"sql" is required');
  if (tokens.some(token => isPunct(token, ';'))) throw refuse('One statement at a time: run the one under the cursor (Ctrl+Enter)');
  const first = tokens[0];
  if (first.type !== 'word' || !WRITE_STARTS.has(first.upper)) throw refuse('The SQL editor writes with one INSERT, UPDATE or DELETE');
  const op = first.upper.toLowerCase();

  // Depth of each token, to tell the statement's own clauses from those of a subquery.
  const depth = [];
  let level = 0;
  for (const token of tokens) {
    if (isPunct(token, ')')) level -= 1;
    depth.push(level);
    if (isPunct(token, '(')) level += 1;
  }
  if (level !== 0) throw refuse('A parenthesis is not closed');

  const refused = mssql ? MSSQL_REFUSED : sqlite ? SQLITE_REFUSED : pg ? POSTGRES_REFUSED : MYSQL_REFUSED;
  // INSERT OR REPLACE / UPDATE OR IGNORE …: the conflict clause decides what happens to other rows.
  if (sqlite && isWord(tokens[1], 'OR')) throw refuse(`${first.upper} OR … is not accepted: errors must stop the change, and KUA could not undo a replaced row`);
  tokens.forEach((token, index) => {
    const name = nameOf(engine, token);
    if (sqlite && name !== null && SQLITE_FUNCTIONS.test(name)) throw refuse(`"${name}" is not allowed in the SQL editor: it reads or writes files`);
    if (!sqlite && !mssql && pg && name !== null && POSTGRES_FUNCTIONS.test(name)) throw refuse(`"${name}" is not allowed in the SQL editor: it acts on the server or on other sessions`);
    if (mssql && name !== null && MSSQL_FUNCTIONS.test(name)) throw refuse(`"${name}" is not allowed in the SQL editor: it acts on the server or on other sessions`);
    if (mssql && token.type === 'word' && /^[@#]/.test(token.value) && !/^@@/.test(token.value)) throw refuse('Variables and temporary tables (@name, #name) are not accepted in a write: write the values');
    if (token.type !== 'word') return;
    // MySQL's and SQLite's REPLACE(str, from, to) string function is fine; the REPLACE statement is not.
    if (refused.has(token.upper) && !((!pg || sqlite) && token.upper === 'REPLACE' && index > 0 && isPunct(tokens[index + 1], '('))) {
      const hint = { TOP: 'TOP is not accepted: say which rows in the WHERE', OUTPUT: 'Leave OUTPUT out: the review shows the rows', WITH: 'Table hints and WITH … are not accepted: KUA locks the rows itself', DUPLICATE: 'Upserts (ON DUPLICATE KEY UPDATE) are not accepted: KUA could not undo them exactly', CONFLICT: 'Upserts (ON CONFLICT) are not accepted: KUA could not undo them exactly', RETURNING: 'Leave RETURNING out: the review shows the rows', REPLACE: 'REPLACE is not accepted: it deletes rows it does not show. Use INSERT or UPDATE', IGNORE: 'IGNORE is not accepted: errors must stop the change, not skip rows' }[token.upper];
      throw refuse(hint || `"${token.upper}" is not allowed in a write from the SQL editor`);
    }
    // The statement's own verb only; MySQL's INSERT(str, …) and REPLACE(…) string functions pass.
    if (index > 0 && WRITE_STARTS.has(token.upper) && !(!pg && token.upper === 'INSERT' && isPunct(tokens[index + 1], '('))) {
      throw refuse(`"${token.upper}" appears again: the SQL editor runs one write on one table`);
    }
    if (token.upper === 'INTO' && !(op === 'insert' && index === 1)) throw refuse('"INTO" is only accepted in INSERT INTO');
    if (isWord(token, 'FOR') && ['UPDATE', 'SHARE', 'NO', 'KEY'].includes(tokens[index + 1]?.upper)) throw refuse('Row locks are not accepted in a write: KUA locks the rows itself');
    if (token.upper === 'WITH' && index === 0) throw refuse('WITH … is not accepted: write the statement on one table');
  });

  // [schema.]table, then an optional alias.
  let at = 1;
  if (op === 'insert') {
    if (!isWord(tokens[1], 'INTO')) throw refuse('Write INSERT INTO table …');
    at = 2;
  } else if (op === 'delete') {
    if (!isWord(tokens[1], 'FROM')) throw refuse('Write DELETE FROM table WHERE …: one table, no joins');
    at = 2;
  }
  const readName = () => {
    const name = nameOf(engine, tokens[at]);
    if (name === null || (tokens[at].type === 'word' && ['SET', 'WHERE', 'VALUES', 'SELECT', 'AS'].includes(tokens[at].upper))) throw refuse('Name the table after the verb');
    at += 1;
    return name;
  };
  let schema = null;
  let table = readName();
  if (isPunct(tokens[at], '.')) { at += 1; schema = table; table = readName(); }
  if (isPunct(tokens[at], '.')) throw refuse('Name the table as schema.table: KUA writes in the connection\'s database only');
  let alias = null;
  const CLAUSES = new Set(['SET', 'WHERE', 'VALUES', 'VALUE', 'SELECT', 'DEFAULT', 'USING', 'FROM', 'ORDER', 'LIMIT', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'STRAIGHT_JOIN', 'CROSS', 'NATURAL']);
  if (op !== 'insert') {
    if (isWord(tokens[at], 'AS')) at += 1;
    if (tokens[at] && (tokens[at].type === 'identifier' || (tokens[at].type === 'word' && !CLAUSES.has(tokens[at].upper)))) { alias = nameOf(engine, tokens[at]); at += 1; }
  }
  if (isPunct(tokens[at], ',')) throw refuse('One table per write: KUA could not undo a write on several tables');

  const topWord = word => tokens.findIndex((token, index) => index >= at && depth[index] === 0 && isWord(token, word));
  for (const word of ['JOIN', 'STRAIGHT_JOIN', 'USING']) if (topWord(word) >= 0) throw refuse('One table per write, no joins or USING: KUA could not undo it exactly');
  const fromAt = topWord('FROM');
  if (op === 'update' && fromAt >= 0) throw refuse('UPDATE … FROM is not accepted: one table per write');
  // DELETE FROM t FROM t JOIN …: T-SQL's second FROM is a join.
  if (op === 'delete' && fromAt >= 0) throw refuse('DELETE … FROM … FROM is not accepted: one table per write');

  let where = '';
  const columns = [];
  if (op === 'update') {
    if (!isWord(tokens[at], 'SET')) throw refuse('Write UPDATE table SET column = value WHERE …: one table, no joins');
    // SET a = …, b = …: the columns written, at the statement's own level.
    const whereAt = topWord('WHERE');
    const setEnd = whereAt >= 0 ? whereAt : tokens.length;
    let expectColumn = true;
    for (let index = at + 1; index < setEnd; index += 1) {
      const token = tokens[index];
      if (depth[index] !== 0) continue;
      if (expectColumn) {
        if (isPunct(token, '(')) throw refuse('Write one column per assignment: SET a = 1, b = 2');
        let name = nameOf(engine, token);
        // alias.column or table.column
        if (isPunct(tokens[index + 1], '.')) { index += 2; name = nameOf(engine, tokens[index]); }
        if (name === null) throw refuse('A SET assignment names a column');
        columns.push(name);
        expectColumn = false;
      } else if (isPunct(token, ',')) expectColumn = true;
    }
    if (!columns.length) throw refuse('UPDATE needs SET column = value');
    if (whereAt >= 0) where = whereText(sql, tokens, whereAt, depth, engine);
  } else if (op === 'delete') {
    const whereAt = topWord('WHERE');
    if (whereAt >= 0) where = whereText(sql, tokens, whereAt, depth, engine);
    else if (at < tokens.length) throw refuse(`"${tokens[at].value || ''}" is not expected here: write DELETE FROM table WHERE …`);
  } else {
    // INSERT INTO t [(columns)] VALUES (…), (…) | SELECT … | DEFAULT VALUES (PostgreSQL)
    if (isPunct(tokens[at], '(')) {
      for (at += 1; at < tokens.length && !isPunct(tokens[at], ')'); at += 1) {
        if (isPunct(tokens[at], ',')) continue;
        const name = nameOf(engine, tokens[at]);
        if (name === null) throw refuse('The column list names columns');
        columns.push(name);
      }
      at += 1;
    }
    const next = tokens[at];
    if (!(isWord(next, 'VALUES') || (!pg && isWord(next, 'VALUE')) || isWord(next, 'SELECT') || (pg && isWord(next, 'DEFAULT')))) {
      throw refuse(pg ? 'Write INSERT INTO table (columns) VALUES (…) or … SELECT …' : 'Write INSERT INTO table (columns) VALUES (…) or … SELECT …; the SET form is not accepted');
    }
  }
  const body = sql.slice(0, tokens[tokens.length - 1].end);
  return { op, schema, table, alias, where, columns, sql: body, tokens, valuesAt: op === 'insert' ? at : -1 };
}

function whereText(sql, tokens, whereAt, depth, engine) {
  const after = AFTER_WHERE[engine] || AFTER_WHERE.mysql;
  const stop = tokens.findIndex((token, index) => index > whereAt && depth[index] === 0 && token.type === 'word' && after.has(token.upper));
  if (stop >= 0) throw refuse(`${tokens[stop].upper} is not accepted in a write from the SQL editor: say which rows in the WHERE`);
  if (whereAt + 1 >= tokens.length) throw refuse('WHERE needs a condition');
  return sql.slice(tokens[whereAt + 1].start, tokens[tokens.length - 1].end);
}

// ── Running it ────────────────────────────────────────────────────────────────
const DIALECTS = {
  // SQL Server (#627): the session's transaction is open; rows are locked with a table hint.
  mssql: { quote: name => `[${String(name).replace(/]/g, ']]')}]`, param: index => `@p${index}`, begin: null },
  mysql: { quote: name => `\`${String(name).replace(/`/g, '``')}\``, param: () => '?', begin: 'START TRANSACTION' },
  postgres: { quote: name => `"${String(name).replace(/"/g, '""')}"`, param: index => `$${index}`, begin: null },
  // SQLite (#549): BEGIN IMMEDIATE locks the file for writes; rows take no FOR UPDATE.
  sqlite: { quote: name => `"${String(name).replace(/"/g, '""')}"`, param: () => '?', begin: 'BEGIN IMMEDIATE', lock: '' },
};
const readOptions = engine => (engine === 'sqlite' || engine === 'mssql' ? {} : engine === 'postgres'
  ? { rawText: true }
  : { dateStrings: true, supportBigNumbers: true, bigNumberStrings: true, typeCast: (field, next) => (field.type === 'JSON' ? field.string('utf8') : next()) });

const isGenerated = column => /generated/i.test(String(column?.extra || ''));
const isAutoIncrement = column => /auto_increment/i.test(String(column?.extra || ''));

// A value as the review shows it: text cut to SAMPLE_CHARS, binary as its size.
function shown(value) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return `[binary, ${value.length} bytes]`;
  const text = typeof value === 'object' && !(value instanceof Date) ? JSON.stringify(value) : String(value instanceof Date ? value.toISOString() : value);
  return text.length > SAMPLE_CHARS ? `${text.slice(0, SAMPLE_CHARS)}…` : text;
}

// The literal keys of a MySQL INSERT … VALUES, when every key value is a plain number or string.
function literalKeys(parsed, table) {
  const { tokens, valuesAt, columns } = parsed;
  if (!isWord(tokens[valuesAt], 'VALUES') && !isWord(tokens[valuesAt], 'VALUE')) return null;
  const positions = table.primaryKey.map(name => columns.indexOf(name));
  if (positions.some(position => position < 0)) return null;
  const keys = [];
  let index = valuesAt + 1;
  while (index < tokens.length) {
    if (!isPunct(tokens[index], '(')) return null;
    const values = [];
    let current = [];
    let level = 0;
    for (index += 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (isPunct(token, '(')) level += 1;
      if (isPunct(token, ')') && level-- === 0) break;
      if (level === 0 && isPunct(token, ',')) { values.push(current); current = []; continue; }
      current.push(token);
    }
    values.push(current);
    index += 1;
    const key = {};
    for (const [n, position] of positions.entries()) {
      const parts = values[position];
      if (parts?.length !== 1) return null;
      const [token] = parts;
      if (token.type === 'word' && /^\d+$/.test(token.value)) key[table.primaryKey[n]] = token.value;
      else if (token.type === 'string' && /^'[^\\]*'$/.test(token.value)) key[table.primaryKey[n]] = token.value.slice(1, -1).replace(/''/g, "'");
      else return null;
    }
    keys.push(key);
    if (isPunct(tokens[index], ',')) index += 1;
    else break;
  }
  return index >= tokens.length ? keys : null;
}

/**
 * Runs the write in a transaction as the write user. mode 'preview' rolls back; 'apply' commits
 * when the statement touched exactly `expect` rows. Answers
 *   { op, rows, columns, before, after, undo, noWhere, inverse (apply only) }.
 */
/** A digest of whole rows (every column, as stored), so a later run can tell whether they changed. */
function rowsDigest(rows, names) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(JSON.stringify(rows.map(row => names.map(name => storedValue(row[name]))))).digest('hex');
}

/**
 * expectBefore / expectAfter: the digests of a rehearsal (an agent's change approved later, #546).
 * The rows it touches, or what it makes of them, must be the same, or nothing is applied.
 */
async function runSqlWrite(writeSession, engine, { parsed, table, schema = null, mode = 'preview', expect = null, expectBefore = null, expectAfter = null } = {}) {
  const pg = engine === 'postgres';
  const sqlite = engine === 'sqlite';
  const mssql = engine === 'mssql';
  // PostgreSQL, SQLite and SQL Server answer { rows, count } and give an insert's keys (RETURNING, OUTPUT).
  const returns = pg || sqlite || mssql;
  const dialect = DIALECTS[engine] || DIALECTS.mysql;
  if (!table.keyKind || !table.primaryKey?.length) throw Object.assign(new Error(`${table.schema}.${table.name} has no primary or unique key: KUA keeps it read-only`), { kind: 'invalid_request' });
  const keyColumns = new Set(table.primaryKey);
  if (parsed.op === 'update') {
    const known = new Set(table.columns.map(column => column.name));
    for (const name of parsed.columns) {
      if (!known.has(name)) throw Object.assign(new Error(`${table.name} has no column ${String(name).slice(0, 64)}`), { kind: 'invalid_request' });
      if (keyColumns.has(name)) throw Object.assign(new Error(`The statement changes the key column ${name}: KUA could not undo that exactly. Change the key in the data viewer as a delete and an insert`), { kind: 'invalid_request' });
    }
  }
  const target = `${dialect.quote(table.schema)}.${dialect.quote(table.name)}`;
  const aliasSql = parsed.alias ? ` AS ${dialect.quote(parsed.alias)}` : '';
  const generated = new Set(table.columns.filter(isGenerated).map(column => column.name));
  const names = table.columns.map(column => column.name);
  const options = readOptions(engine);
  // SQL Server's decimals and dates are read as text, so the undo puts back every digit.
  const exact = alias => require('../mssql/client').exactColumns(table.columns, alias);

  const keyOf = row => Object.fromEntries(table.primaryKey.map(name => [name, storedValue(row[name])]));
  const readByKeys = async (query, keys) => {
    const rows = [];
    for (let start = 0; start < keys.length; start += 100) {
      const chunk = keys.slice(start, start + 100);
      const params = [];
      const conditions = chunk.map(key => `(${table.primaryKey.map(name => { params.push(key[name] === null ? null : String(key[name])); return `${dialect.quote(name)} = ${dialect.param(params.length)}`; }).join(' AND ')})`);
      rows.push(...await query(`SELECT ${mssql ? exact() : '*'} FROM ${target} WHERE ${conditions.join(' OR ')}`, params, options));
    }
    return rows;
  };

  return writeSession(async query => {
    if (dialect.begin) await query(dialect.begin);
    // The statement's unqualified names resolve where the editor said, for this transaction.
    // SQL Server has no session default schema: unqualified names are the user's default schema.
    if (schema && !sqlite && !mssql) {
      if (pg) await query('SELECT set_config($1, $2, true)', ['search_path', `${dialect.quote(schema)}, public`]);
      else await query(`USE ${dialect.quote(schema)}`);
    }

    // The rows it will touch, locked and read whole.
    let before = [];
    if (parsed.op !== 'insert') {
      const condition = parsed.where ? ` WHERE ${parsed.where}` : '';
      before = mssql
        ? await query(`SELECT TOP (${MAX_ROWS + 1}) ${exact(parsed.alias)} FROM ${target}${aliasSql} WITH (UPDLOCK, HOLDLOCK)${condition}`, [], options)
        : await query(`SELECT ${parsed.alias ? `${dialect.quote(parsed.alias)}.*` : '*'} FROM ${target}${aliasSql}${condition} LIMIT ${MAX_ROWS + 1}${dialect.lock ?? ' FOR UPDATE'}`, [], options);
      if (before.length > MAX_ROWS) throw Object.assign(new Error(`The statement touches more than ${MAX_ROWS} rows: narrow the WHERE, or run it from another client`), { kind: 'invalid_request' });
    }
    if (expectBefore !== null && rowsDigest(before, names) !== expectBefore) {
      throw Object.assign(new Error('The rows this change touches changed since it was rehearsed. Nothing was changed: ask for it again'), { kind: 'row_changed' });
    }

    let statement = parsed.sql;
    if (mssql && parsed.op === 'insert') {
      // OUTPUT … INTO goes between the column list and VALUES, SELECT or DEFAULT VALUES.
      const at = parsed.tokens[parsed.valuesAt].start;
      statement = require('../mssql/client').insertWithKeys(parsed.sql.slice(0, at), parsed.sql.slice(at), table.primaryKey);
    } else if (returns && parsed.op === 'insert') statement += ` RETURNING ${table.primaryKey.map(dialect.quote).join(', ')}`;
    const result = await query(statement, [], returns ? { withCount: true, rawText: true } : {});
    const affected = returns ? result.count : Number(result?.affectedRows ?? 0);

    if (parsed.op !== 'insert' && affected !== before.length) {
      throw Object.assign(new Error(`The statement touched ${affected} rows but KUA locked ${before.length}: nothing was applied. A condition that changes between reads (RAND(), NOW()) cannot be reviewed`), { kind: 'row_changed' });
    }
    if (parsed.op === 'insert' && affected > MAX_ROWS) throw Object.assign(new Error(`The statement inserts more than ${MAX_ROWS} rows: run it from another client`), { kind: 'invalid_request' });
    if (mode === 'apply' && expect !== null && affected !== expect) {
      throw Object.assign(new Error(`The statement now touches ${affected} rows, not the ${expect} the review showed: nothing was applied. Review it again`), { kind: 'row_changed' });
    }

    // The rows as they are now, and the edits that undo the statement.
    let after = [];
    let inverse = [];
    let undo = true;
    if (parsed.op === 'update') {
      after = await readByKeys(query, before.map(keyOf));
      const byKey = new Map(after.map(row => [JSON.stringify(keyOf(row)), row]));
      for (const old of before) {
        const now = byKey.get(JSON.stringify(keyOf(old)));
        if (!now) { undo = false; continue; }
        const set = {};
        const original = {};
        for (const name of names) {
          if (keyColumns.has(name) || generated.has(name)) continue;
          original[name] = storedValue(now[name]);
          // On SQL Server only what changed is put back: other columns (an identity) may refuse a write.
          if (mssql && JSON.stringify(storedValue(old[name])) === JSON.stringify(original[name])) continue;
          set[name] = storedValue(old[name]);
        }
        if (Object.keys(set).length) inverse.push({ op: 'update', key: keyOf(old), set, original });
      }
    } else if (parsed.op === 'delete') {
      inverse = before.map(row => ({ op: 'insert', values: Object.fromEntries(Object.entries(row).filter(([name]) => !generated.has(name)).map(([name, value]) => [name, storedValue(value)])) }));
    } else {
      let keys = null;
      if (returns) keys = (result.rows || []).map(row => Object.fromEntries(table.primaryKey.map(name => [name, storedValue(row[name])])));
      else if (table.primaryKey.length === 1 && !parsed.columns.includes(table.primaryKey[0]) && isAutoIncrement(table.columns.find(column => column.name === table.primaryKey[0])) && affected === 1 && result?.insertId) {
        keys = [{ [table.primaryKey[0]]: String(result.insertId) }];
      } else keys = literalKeys(parsed, table);
      if (keys && keys.length === affected) {
        after = await readByKeys(query, keys);
        if (after.length !== affected) { undo = false; after = []; }
        inverse = after.map(row => ({ op: 'delete', key: keyOf(row), original: Object.fromEntries(Object.entries(row).filter(([name]) => !generated.has(name)).map(([name, value]) => [name, storedValue(value)])) }));
      } else undo = false;
    }
    if (!undo) inverse = [];
    const fingerprint = { before: rowsDigest(before, names), after: rowsDigest(after, names) };
    // New rows take new sequence values on every run: only an UPDATE's result is compared.
    if (expectAfter !== null && parsed.op === 'update' && fingerprint.after !== expectAfter) {
      throw Object.assign(new Error('The change gave other values than in its rehearsal. Nothing was changed: ask for it again'), { kind: 'row_changed' });
    }

    const answer = {
      op: parsed.op,
      rows: affected,
      columns: names,
      before: before.slice(0, SAMPLE_ROWS).map(row => names.map(name => shown(row[name]))),
      after: after.slice(0, SAMPLE_ROWS).map(row => names.map(name => shown(row[name]))),
      undo: undo && affected > 0,
      noWhere: parsed.op !== 'insert' && !parsed.where,
      fingerprint,
    };
    if (mode !== 'apply') return answer; // the session rolls back
    await query('COMMIT');
    return { ...answer, inverse };
  });
}

module.exports = { MAX_ROWS, parseWriteStatement, runSqlWrite, writeKind };
