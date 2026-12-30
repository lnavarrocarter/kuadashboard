'use strict';
/**
 * lib/mysql/writeStatement.js
 * The writes an AI agent may propose for a MySQL connection (#534), checked before KUA previews
 * them. A person approves every one in the KUA desktop app; nothing here runs a statement.
 *
 *   DML  UPDATE and DELETE of one table, INSERT and REPLACE (VALUES, SET or SELECT)
 *   DDL  CREATE TABLE, CREATE [UNIQUE] INDEX, ALTER TABLE, DROP INDEX
 *   Maintenance (#541)  ANALYZE TABLE and OPTIMIZE TABLE of one table, and SET PERSIST of the
 *        settings in serverSettings.js. They commit like DDL and follow its rules.
 *
 * Refused: several statements, block comments, every other statement (DROP TABLE, TRUNCATE,
 * GRANT, CREATE USER, LOAD DATA…), multi-table UPDATE and DELETE, files, waits and locks, and the
 * system schemas. Every table is written with its schema: the session selects none.
 *
 * What a person approves must be what runs, so a DML statement may not depend on when or how it
 * runs: no time or random functions, no variables (@x, @@x), no session functions, no sequences
 * and no stored functions. A statement is short enough to read whole, and has no invisible or
 * direction-changing characters. DDL that drops or moves a whole table or partition, copies rows
 * (CREATE TABLE … SELECT) or points a table elsewhere (ENGINE other than InnoDB, CONNECTION,
 * DATA DIRECTORY) is for a person to run.
 *
 * `mirror` holds SELECTs (LIMIT 0) that read what the statement reads; KUA runs them with the
 * read user, so a change never reads what the read user cannot.
 */

const { tokenize } = require('./readQuery');
const { parseSetPersist } = require('./serverSettings');

const MAX_SQL_CHARS = 4000;
const MAX_GENERATED_CHARS = 4 * 1024 * 1024;
// Zero-width, direction and other format characters: they hide or reorder what a person reads.
const HIDDEN_CHARS = /[\u00AD\u061C\u115F\u1160\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB]/;
const SYSTEM_SCHEMAS = new Set(['performance_schema', 'sys', 'mysql', 'information_schema']);
const REFUSED_WORDS = new Set([
  'OUTFILE', 'DUMPFILE', 'LOAD', 'LOAD_FILE', 'SLEEP', 'BENCHMARK', 'GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS',
  'MASTER_POS_WAIT', 'SOURCE_POS_WAIT', 'MASTER_GTID_WAIT', 'WAIT_FOR_EXECUTED_GTID_SET', 'WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS',
  'SYS_EXEC', 'SYS_EVAL', 'GRANT', 'REVOKE', 'PROCESSLIST', 'LOCK', 'UNLOCK', 'HANDLER', 'CALL', 'PREPARE', 'EXECUTE',
  'TRUNCATE', 'KILL', 'SHUTDOWN', 'FLUSH', 'PURGE', 'INSTALL', 'UNINSTALL', 'RETURNING',
  'NEXTVAL', 'SETVAL', 'LASTVAL',
]);
const REFUSED_PAIRS = [['NEXT', 'VALUE'], ['PREVIOUS', 'VALUE']];
// Their value depends on when, where or by whom the statement runs.
const UNSTABLE_WORDS = new Set([
  'NOW', 'CURRENT_TIMESTAMP', 'CURRENT_DATE', 'CURRENT_TIME', 'CURDATE', 'CURTIME', 'SYSDATE', 'LOCALTIME', 'LOCALTIMESTAMP',
  'UTC_TIMESTAMP', 'UTC_DATE', 'UTC_TIME', 'UNIX_TIMESTAMP', 'RAND', 'UUID', 'UUID_SHORT', 'SYS_GUID', 'RANDOM_BYTES',
  'CONNECTION_ID', 'USER', 'CURRENT_USER', 'SESSION_USER', 'SYSTEM_USER', 'CURRENT_ROLE', 'DATABASE', 'SCHEMA', 'VERSION',
  'LAST_INSERT_ID', 'ROW_COUNT', 'FOUND_ROWS', 'ICU_VERSION', 'STATEMENT_DIGEST', 'STATEMENT_DIGEST_TEXT',
]);
// DDL a person runs: it drops, moves or copies data, or points the table outside the server.
const DDL_REFUSED = new Set(['DISCARD', 'IMPORT', 'EXCHANGE', 'RENAME', 'PARTITION', 'PARTITIONING', 'CONNECTION', 'DIRECTORY', 'TABLESPACE', 'SELECT', 'SERVER']);
const LOCK_OPTIONS = new Set(['NONE', 'SHARED', 'EXCLUSIVE', 'DEFAULT']);
const DML_MODIFIERS = new Set(['LOW_PRIORITY', 'DELAYED', 'HIGH_PRIORITY', 'QUICK', 'IGNORE']);

function refuse(message) {
  return Object.assign(new Error(message), { kind: 'invalid_query' });
}

const isPunct = (token, value) => token?.type === 'punct' && token.value === value;
const isWord = (token, word) => token?.type === 'word' && token.upper === word;
const nameOf = token => (token.type === 'identifier' ? token.value.slice(1, -1).replace(/``/g, '`') : token.value);

/** schema.table at tokens[at]; refuses a table without its schema. */
function tableAt(tokens, at, what) {
  const a = tokens[at];
  const dot = tokens[at + 1];
  const b = tokens[at + 2];
  if (!a || !(a.type === 'word' || a.type === 'identifier')) throw refuse(`Name the ${what} after ${tokens[at - 1]?.value || 'the statement'}`);
  if (!isPunct(dot, '.') || !b || !(b.type === 'word' || b.type === 'identifier')) {
    throw refuse(`Write the ${what} with its schema (shop.orders): KUA selects no schema`);
  }
  return { schema: nameOf(a), name: nameOf(b), end: at + 3 };
}

/** The index of the first top-level token (depth 0) at or after `from` that matches. */
function topLevel(tokens, from, test) {
  let depth = 0;
  for (let index = from; index < tokens.length; index++) {
    const token = tokens[index];
    if (isPunct(token, '(')) depth++;
    else if (isPunct(token, ')')) depth--;
    else if (depth === 0 && test(token, index)) return index;
  }
  return -1;
}

const sliceOf = (sql, tokens, from, to) => (from >= to ? '' : sql.slice(tokens[from].start, tokens[to - 1].end));

/** Top-level pieces of tokens[from, to) split at commas, as [start, end) index pairs. */
function splitTop(tokens, from, to) {
  const pieces = [];
  let depth = 0;
  let start = from;
  for (let index = from; index < to; index++) {
    if (isPunct(tokens[index], '(')) depth++;
    else if (isPunct(tokens[index], ')')) depth--;
    else if (depth === 0 && isPunct(tokens[index], ',')) { pieces.push([start, index]); start = index + 1; }
  }
  if (start < to) pieces.push([start, to]);
  return pieces;
}

/** The index of the ")" that closes the "(" at `open`. */
function closing(tokens, open) {
  let depth = 0;
  for (let index = open; index < tokens.length; index++) {
    if (isPunct(tokens[index], '(')) depth++;
    else if (isPunct(tokens[index], ')') && --depth === 0) return index;
  }
  throw refuse('A parenthesis is not closed');
}

/** The values of `a = x, b = y` in tokens[from, to): the text after each top-level "=". */
function assignedValues(sql, tokens, from, to) {
  return splitTop(tokens, from, to).map(([start, end]) => {
    const equals = topLevel(tokens.slice(0, end), start, token => isPunct(token, '='));
    if (equals < 0 || equals >= end) throw refuse('Write each change as column = value');
    // `:=` is tokenized as ":" "="; it is an assignment to a variable, refused with them.
    return valueText(sql, tokens, equals + 1, end);
  });
}

/** Source text of tokens[from, to), with DEFAULT read as NULL so it can stand in a SELECT. */
function valueText(sql, tokens, from, to) {
  let text = '';
  let at = tokens[from].start;
  for (let index = from; index < to; index++) {
    const token = tokens[index];
    if (isWord(token, 'DEFAULT') && !isPunct(tokens[index + 1], '(')) {
      text += `${sql.slice(at, token.start)}NULL`;
      at = token.end;
    }
  }
  return `(${text}${sql.slice(at, tokens[to - 1].end)})`;
}

/** WHERE, ORDER BY and LIMIT of a single-table UPDATE or DELETE, from `from` on. */
function clauses(sql, tokens, from) {
  const where = topLevel(tokens, from, token => isWord(token, 'WHERE'));
  const order = topLevel(tokens, from, (token, index) => isWord(token, 'ORDER') && isWord(tokens[index + 1], 'BY'));
  const limit = topLevel(tokens, from, token => isWord(token, 'LIMIT'));
  const ends = [order, limit, tokens.length].filter(index => index >= 0);
  const whereEnd = Math.min(...ends.filter(index => index > where));
  let rowLimit = null;
  if (limit >= 0) {
    const count = tokens[limit + 1];
    if (!count || !/^\d+$/.test(count.value) || limit + 2 !== tokens.length) throw refuse('End the statement with LIMIT n, or leave LIMIT out');
    rowLimit = Number(count.value);
  }
  return {
    where: where >= 0 ? sliceOf(sql, tokens, where + 1, whereEnd) : '',
    orderBy: order >= 0 ? sliceOf(sql, tokens, order + 2, limit >= 0 ? limit : tokens.length) : '',
    limit: rowLimit,
  };
}

/**
 * Checks one write and says what it is:
 *   { kind: 'update'|'delete'|'insert'|'replace'|'ddl', ddl?: 'create table'|…, table: { schema, name },
 *     where, orderBy, limit, sql, schemas }
 */
function parseWriteStatement(sql, { generated = false } = {}) {
  if (typeof sql !== 'string' || !sql.trim()) throw refuse('"sql" is required');
  // `generated`: a statement KUA wrote itself (the undo of a change, inverse.js). Its values are the
  // table's own data, which may be long or hold any character; every other rule applies.
  if (!generated && sql.length > MAX_SQL_CHARS) throw refuse(`The statement is longer than ${MAX_SQL_CHARS} characters: a person reads all of it before approving. Split it into smaller changes`);
  if (generated && sql.length > MAX_GENERATED_CHARS) throw refuse('The undo statement is too long');
  if (!generated && HIDDEN_CHARS.test(sql)) throw refuse('The statement has invisible or direction-changing characters: write it in plain text');
  const tokens = tokenize(sql);
  while (tokens.length && isPunct(tokens[tokens.length - 1], ';')) tokens.pop();
  if (!tokens.length) throw refuse('"sql" is required');
  if (tokens.some(token => isPunct(token, ';'))) throw refuse('One statement per change: remove the ";" between statements');

  const isDdl = isWord(tokens[0], 'CREATE') || isWord(tokens[0], 'ALTER') || isWord(tokens[0], 'DROP');
  const schemas = new Set();
  tokens.forEach((token, index) => {
    const next = tokens[index + 1];
    const name = token.type === 'identifier' ? nameOf(token) : token.value;
    // A number like 1.5 is a word, a dot and a word; a backquoted name is always a name.
    const qualifier = token.type === 'identifier' || (token.type === 'word' && !/^\d+(?:[eE][+-]?\d+)?$/.test(name));
    if (qualifier && isPunct(next, '.')) {
      const schema = name.toLowerCase();
      if (SYSTEM_SCHEMAS.has(schema)) throw refuse(`KUA does not change schema ${schema}`);
      schemas.add(schema);
    }
    const upper = token.type === 'word' ? token.upper : (token.type === 'identifier' && isPunct(next, '(') ? name.toUpperCase() : null);
    // LOCK=NONE of online DDL is an option, not LOCK TABLES or LOCK IN SHARE MODE.
    if (upper === 'LOCK' && isDdl && token.type === 'word' && LOCK_OPTIONS.has((isPunct(next, '=') ? tokens[index + 2] : next)?.upper)) return;
    if (upper && REFUSED_WORDS.has(upper)) throw refuse(`"${upper}" is not allowed in a change KUA runs`);
    if (token.type === 'word' && REFUSED_PAIRS.some(([a, b]) => token.upper === a && isWord(next, b))) throw refuse(`"${token.upper} ${next.upper}" is not allowed in a change KUA runs: sequences change even when the change is rolled back`);
  });

  const end = tokens[tokens.length - 1].end;
  const body = sql.slice(0, end);
  const first = tokens[0];
  let at = 1;
  const skipModifiers = () => { while (tokens[at]?.type === 'word' && DML_MODIFIERS.has(tokens[at].upper)) at++; };
  const base = { sql: body, schemas: [...schemas] };

  if (isWord(first, 'UPDATE')) {
    skipModifiers();
    const table = tableAt(tokens, at, 'table');
    if (!isWord(tokens[table.end], 'SET')) throw refuse('Change one table per UPDATE: UPDATE schema.table SET … WHERE …');
    const parts = clauses(sql, tokens, table.end);
    checkStable(tokens, table.end - 1);
    const setEnd = [topLevel(tokens, table.end, token => isWord(token, 'WHERE')), topLevel(tokens, table.end, (token, index) => isWord(token, 'ORDER') && isWord(tokens[index + 1], 'BY')), topLevel(tokens, table.end, token => isWord(token, 'LIMIT')), tokens.length].filter(index => index >= 0);
    const values = assignedValues(sql, tokens, table.end + 1, Math.min(...setEnd));
    const target = sliceOf(sql, tokens, at, table.end);
    const mirror = [`SELECT ${values.join(', ')} FROM ${target}${parts.where ? ` WHERE ${parts.where}` : ''} LIMIT 0`];
    return { ...base, kind: 'update', table: { schema: table.schema, name: table.name }, ...parts, mirror };
  }
  if (isWord(first, 'DELETE')) {
    skipModifiers();
    if (!isWord(tokens[at], 'FROM')) throw refuse('Delete from one table: DELETE FROM schema.table WHERE …');
    const table = tableAt(tokens, at + 1, 'table');
    const after = tokens[table.end];
    if (after && !isWord(after, 'WHERE') && !isWord(after, 'ORDER') && !isWord(after, 'LIMIT')) {
      throw refuse('Delete from one table: DELETE FROM schema.table WHERE … (no USING, joins or aliases)');
    }
    const parts = clauses(sql, tokens, table.end);
    checkStable(tokens, table.end - 1);
    const mirror = parts.where ? [`SELECT 1 FROM ${sliceOf(sql, tokens, at + 1, table.end)} WHERE ${parts.where} LIMIT 0`] : [];
    return { ...base, kind: 'delete', table: { schema: table.schema, name: table.name }, ...parts, mirror };
  }
  if (isWord(first, 'INSERT') || isWord(first, 'REPLACE')) {
    skipModifiers();
    if (isWord(tokens[at], 'INTO')) at++;
    const table = tableAt(tokens, at, 'table');
    const rest = tokens[table.end];
    if (!(isPunct(rest, '(') || isWord(rest, 'VALUES') || isWord(rest, 'VALUE') || isWord(rest, 'SET') || isWord(rest, 'SELECT') || isWord(rest, 'WITH'))) {
      throw refuse('Insert into one table: INSERT INTO schema.table (columns) VALUES (…) or SELECT …');
    }
    checkStable(tokens, table.end - 1);
    return { ...base, kind: first.upper.toLowerCase(), table: { schema: table.schema, name: table.name }, where: '', orderBy: '', limit: null, mirror: insertMirror(sql, tokens, table, sliceOf(sql, tokens, at, table.end)) };
  }
  if (isWord(first, 'ANALYZE') || isWord(first, 'OPTIMIZE')) {
    if (!isWord(tokens[1], 'TABLE')) throw refuse(`Write ${first.upper} TABLE schema.table`);
    const table = tableAt(tokens, 2, 'table');
    if (table.end !== tokens.length) throw refuse(`One table per ${first.upper} TABLE, without options`);
    return { ...base, kind: 'ddl', ddl: `${first.upper.toLowerCase()} table`, table: { schema: table.schema, name: table.name } };
  }
  if (isWord(first, 'SET')) {
    const setting = parseSetPersist(body.trim(), { undo: generated });
    // A setting belongs to the server, not to a table: this name is what requests and logs show.
    return { ...base, kind: 'ddl', ddl: 'set persist', setting, table: { schema: 'server', name: setting.variable } };
  }
  if (isDdl) checkDdl(tokens);
  if (isWord(first, 'CREATE')) {
    if (isWord(tokens[1], 'TABLE')) {
      at = 2;
      if (isWord(tokens[at], 'IF')) at += 3;
      const table = tableAt(tokens, at, 'table');
      return { ...base, kind: 'ddl', ddl: 'create table', table: { schema: table.schema, name: table.name } };
    }
    at = isWord(tokens[1], 'UNIQUE') ? 2 : 1;
    if (isWord(tokens[at], 'INDEX')) {
      const on = topLevel(tokens, at, token => isWord(token, 'ON'));
      if (on < 0) throw refuse('CREATE INDEX name ON schema.table (columns)');
      const table = tableAt(tokens, on + 1, 'table');
      return { ...base, kind: 'ddl', ddl: 'create index', table: { schema: table.schema, name: table.name } };
    }
  }
  if (isWord(first, 'ALTER') && isWord(tokens[1], 'TABLE')) {
    const table = tableAt(tokens, 2, 'table');
    return { ...base, kind: 'ddl', ddl: 'alter table', table: { schema: table.schema, name: table.name } };
  }
  if (isWord(first, 'DROP') && isWord(tokens[1], 'INDEX')) {
    const on = topLevel(tokens, 2, token => isWord(token, 'ON'));
    if (on < 0) throw refuse('DROP INDEX name ON schema.table');
    const table = tableAt(tokens, on + 1, 'table');
    return { ...base, kind: 'ddl', ddl: 'drop index', table: { schema: table.schema, name: table.name } };
  }
  throw refuse('KUA runs UPDATE, DELETE, INSERT and REPLACE of one table, and CREATE TABLE, CREATE INDEX, ALTER TABLE, DROP INDEX, ANALYZE TABLE, OPTIMIZE TABLE and SET PERSIST. Other statements (DROP TABLE, TRUNCATE, GRANT…) are for a person to run');
}

/**
 * DML must give the same result when a person approves it as in its rehearsal: nothing that
 * depends on the time, the session, chance, a sequence or a stored function. `target` is the
 * index of the changed table's name, which an INSERT may follow with its column list.
 */
function checkStable(tokens, target) {
  tokens.forEach((token, index) => {
    if (isPunct(token, '@')) throw refuse('Variables (@name, @@name) are not allowed in a change: write the value itself');
    const upper = token.type === 'word' ? token.upper : null;
    if (upper && UNSTABLE_WORDS.has(upper) && !isPunct(tokens[index - 1], '.')) {
      throw refuse(`"${upper}" is not allowed in a change: it can give another value when it is applied than in its rehearsal. Write the value itself (a time as '2026-12-23 10:00:00'); a column with that name goes between backquotes`);
    }
    // schema.function(…): a stored function can do anything, also outside the transaction.
    if (index !== target && isPunct(tokens[index - 1], '.') && isPunct(tokens[index + 1], '(') && (token.type === 'word' || token.type === 'identifier')) {
      throw refuse('Stored functions are not run in a change: write the value itself');
    }
  });
}

function checkDdl(tokens) {
  tokens.forEach((token, index) => {
    if (token.type !== 'word') return;
    if (DDL_REFUSED.has(token.upper)) throw refuse(`"${token.upper}" in DDL is for a person to run: it drops, moves or copies data, or points the table outside this server`);
    if (token.upper === 'ENGINE') {
      const value = isPunct(tokens[index + 1], '=') ? tokens[index + 2] : tokens[index + 1];
      const name = value ? (value.type === 'identifier' || value.type === 'string' ? value.value.slice(1, -1) : value.value) : '';
      if (name.toUpperCase() !== 'INNODB') throw refuse('KUA creates and changes only InnoDB tables: other engines cannot roll back, or keep the rows elsewhere');
    }
  });
}

/** What an INSERT or REPLACE reads, as SELECTs for the read user. */
function insertMirror(sql, tokens, table, target) {
  if (!tokens.some(token => isWord(token, 'SELECT'))) return [];
  const update = topLevel(tokens, table.end, (token, index) => isWord(token, 'ON') && isWord(tokens[index + 1], 'DUPLICATE'));
  const end = update >= 0 ? update : tokens.length;
  const mirror = [];
  let at = table.end;
  if (isPunct(tokens[at], '(') && !isWord(tokens[at + 1], 'SELECT') && !isWord(tokens[at + 1], 'WITH')) at = closing(tokens, at) + 1;
  if (isWord(tokens[at], 'VALUES') || isWord(tokens[at], 'VALUE')) {
    const values = splitTop(tokens, at + 1, end).flatMap(([start, stop]) => {
      if (!isPunct(tokens[start], '(') || closing(tokens, start) !== stop - 1) throw refuse('Write each row as (value, value, …)');
      return splitTop(tokens, start + 1, stop - 1).map(([from, to]) => valueText(sql, tokens, from, to));
    });
    mirror.push(`SELECT ${values.join(', ')} FROM ${target} LIMIT 0`);
  } else if (isWord(tokens[at], 'SET')) {
    mirror.push(`SELECT ${assignedValues(sql, tokens, at + 1, end).join(', ')} FROM ${target} LIMIT 0`);
  } else {
    mirror.push(`SELECT 1 FROM (${sliceOf(sql, tokens, at, end)}) AS kua_source LIMIT 0`);
  }
  if (update >= 0) {
    if (!isWord(tokens[update + 2], 'KEY') || !isWord(tokens[update + 3], 'UPDATE')) throw refuse('ON DUPLICATE KEY UPDATE column = value, …');
    mirror.push(`SELECT ${assignedValues(sql, tokens, update + 4, tokens.length).join(', ')} FROM ${target} LIMIT 0`);
  }
  return mirror;
}

module.exports = { MAX_SQL_CHARS, parseWriteStatement };
