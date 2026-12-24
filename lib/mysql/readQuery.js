'use strict';
/**
 * lib/mysql/readQuery.js
 * The statements an AI agent may run against a MySQL connection (#533), and how their answer
 * is limited and masked. This is one layer of several, never the only one:
 *
 *   1. The MySQL user KUA signs in with: its grants are the hard boundary.
 *   2. The session: START TRANSACTION READ ONLY and a statement time limit (client.js), one
 *      statement per call (the driver refuses several), and an sql_mode that this lexer reads
 *      the same way as the server (no NO_BACKSLASH_ESCAPES, no ANSI_QUOTES).
 *   3. This module: a lexer that knows MySQL strings, identifiers and comments, a list of the
 *      statements allowed (SELECT, WITH … SELECT, SHOW, DESCRIBE, EXPLAIN), words refused
 *      anywhere (files, locks, waits, writes, sequences), a row limit the server applies and a
 *      byte limit, and masked columns by name.
 *
 * Masking by column name is not perfect: an expression or an alias can carry a sensitive value
 * under another name. The level-2 warning in KUA says so, and what an agent reads is sent to its
 * model provider.
 */

const DEFAULT_ROWS = 100;
const MAX_ROWS = 500;
const MAX_BYTES = 256 * 1024;
const MAX_VALUE_CHARS = 2000;
const MAX_SQL_CHARS = 20000;

const READ_STARTS = new Set(['SELECT', 'WITH', 'SHOW', 'DESCRIBE', 'DESC', 'EXPLAIN']);
const EXPLAIN_STARTS = new Set(['SELECT', 'WITH']);

// Refused wherever they appear as a word: they write, lock, wait, read files or run code.
const REFUSED_WORDS = new Set([
  'INTO', 'OUTFILE', 'DUMPFILE', 'UPDATE', 'DELETE', 'CREATE', 'DROP', 'ALTER', 'TRUNCATE', 'GRANT',
  'REVOKE', 'RENAME', 'CALL', 'HANDLER', 'LOAD', 'LOCK', 'UNLOCK', 'PROCEDURE', 'KILL', 'SHUTDOWN',
  'PREPARE', 'EXECUTE', 'DEALLOCATE', 'ANALYZE', 'OPTIMIZE', 'REPAIR', 'FLUSH', 'PURGE', 'INSTALL', 'UNINSTALL',
  'SLEEP', 'BENCHMARK', 'GET_LOCK', 'RELEASE_LOCK', 'RELEASE_ALL_LOCKS', 'LOAD_FILE',
  'MASTER_POS_WAIT', 'SOURCE_POS_WAIT', 'WAIT_FOR_EXECUTED_GTID_SET', 'WAIT_UNTIL_SQL_THREAD_AFTER_GTIDS',
  'MASTER_GTID_WAIT', 'NEXTVAL', 'SETVAL', 'SYS_EXEC', 'SYS_EVAL',
]);
// The statement text of other sessions carries their values (#533 security review): refused to
// agents, whose answers go to a model provider; the person already sees them in Health.
const AGENT_ONLY_WORDS = new Set(['PROCESSLIST', 'INNODB_TRX', 'PROFILE', 'PROFILES']);
// Schemas agents never read rows from: other sessions' statements, users and their hashes.
const SYSTEM_SCHEMAS = new Set(['performance_schema', 'sys', 'mysql']);
// Statements as words, string functions when a parenthesis follows: INSERT(str, …), REPLACE(str, …).
const REFUSED_UNLESS_CALL = new Set(['INSERT', 'REPLACE']);
// Word pairs refused: FOR SHARE locks rows, NEXT VALUE FOR moves a sequence, FOR CONNECTION
// explains another session.
const REFUSED_PAIRS = [['FOR', 'SHARE'], ['NEXT', 'VALUE'], ['FOR', 'CONNECTION'], ['SHOW', 'ENGINE'], ['SHOW', 'EXPLAIN']];

// Names, and parts of names, of columns masked at level 2.
const SENSITIVE_PARTS = new Set(['rut', 'dni', 'ssn', 'nif', 'nie', 'cuit', 'cuil', 'curp', 'rfc', 'pwd', 'pin', 'otp', 'cvv', 'cvc', 'pan', 'iban', 'tel', 'phone', 'salt', 'dob']);
const SENSITIVE_FRAGMENTS = [
  'mail', 'correo', 'password', 'passwd', 'contrasena', 'contraseña', 'secret', 'token', 'apikey', 'accesskey',
  'privatekey', 'hash', 'passport', 'pasaporte', 'card', 'tarjeta', 'telefono', 'teléfono', 'celular', 'mobile',
  'address', 'direccion', 'dirección', 'birth', 'nacimiento', 'salary', 'sueldo', 'credential', 'session',
];

function refuse(message) {
  return Object.assign(new Error(message), { kind: 'invalid_query' });
}

const isSpace = code => code === 32 || (code >= 9 && code <= 13);
const isWordChar = ch => /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) >= 0x80;

/**
 * MySQL tokens: words, quoted strings, backquoted identifiers and punctuation, with their offsets.
 * Line comments (`-- `, `#`) are skipped; block comments are refused, since `/*! … *\/` and
 * `/*+ … *\/` run as code on the server.
 */
function tokenize(sql) {
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const code = sql.charCodeAt(i);
    if (isSpace(code)) { i++; continue; }
    if (code < 32 || code === 127) throw refuse('The query has a control character');
    if (ch === '#' || (ch === '-' && sql[i + 1] === '-' && (i + 2 >= sql.length || isSpace(sql.charCodeAt(i + 2)) || sql.charCodeAt(i + 2) < 32))) {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && sql[i + 1] === '*') throw refuse('Block comments (/* … */) are not accepted: MySQL runs /*! … */ and /*+ … */ as code. Use -- comments or none');
    if (ch === "'" || ch === '"' || ch === '`') {
      const start = i;
      i++;
      for (;;) {
        if (i >= sql.length) throw refuse(ch === '`' ? 'An identifier is not closed' : 'A string is not closed');
        if (sql[i] === '\\' && ch !== '`') { i += 2; continue; }
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      tokens.push({ type: ch === '`' ? 'identifier' : 'string', start, end: i, value: sql.slice(start, i) });
      continue;
    }
    if (isWordChar(ch)) {
      const start = i;
      while (i < sql.length && isWordChar(sql[i])) i++;
      const value = sql.slice(start, i);
      // MySQL ends a number where its digits (and exponent) end: in `1.0FOR` or `1e1INTO` the
      // letters after it are a separate word, so they are checked as one.
      // Splitting an identifier like 1abc too only ever refuses more, never less.
      const number = /^\d+(?:[eE][+-]?\d+)?/.exec(value)?.[0];
      if (number && number.length < value.length && /^[A-Za-z_$]/.test(value.slice(number.length))) {
        tokens.push({ type: 'word', start, end: start + number.length, value: number, upper: number.toUpperCase() });
        const rest = value.slice(number.length);
        tokens.push({ type: 'word', start: start + number.length, end: i, value: rest, upper: rest.toUpperCase() });
        continue;
      }
      tokens.push({ type: 'word', start, end: i, value, upper: value.toUpperCase() });
      continue;
    }
    tokens.push({ type: 'punct', start: i, end: i + 1, value: ch });
    i++;
  }
  return tokens;
}

const isWord = (token, word) => token?.type === 'word' && token.upper === word;

function refusedWord(word, person = false) {
  return refuse(person
    ? `"${word}" is not allowed: the SQL editor only reads (SELECT, SHOW, DESCRIBE, EXPLAIN), one statement at a time, without files, locks or waits. Change rows with one INSERT, UPDATE or DELETE on its own, which opens a review, or write a column or table named like a keyword between backquotes`
    : `"${word}" is not allowed: agents only read (SELECT, SHOW, DESCRIBE, EXPLAIN), one statement at a time, without files, locks, waits or writes. Write a column or table named like a keyword between backquotes`);
}

/**
 * Checks one statement an agent wants to run.
 *   mode 'read':    SELECT, WITH … SELECT, SHOW, DESCRIBE or EXPLAIN (level 2)
 *   mode 'explain': the SELECT to explain (level 1); KUA writes the EXPLAIN itself
 * Returns { statement, sql, limit }: SELECTs get a LIMIT of at most limit + 1 rows, so the server
 * stops reading and the caller can tell the answer was cut.
 * person: the person's SQL editor (#560), who may read the system schemas and other sessions'
 * statements, as the Health view already shows them; every other rule is the same.
 */
function parseReadStatement(sql, { mode = 'read', limit = DEFAULT_ROWS, person = false } = {}) {
  if (typeof sql !== 'string' || !sql.trim()) throw refuse('"sql" is required');
  if (sql.length > MAX_SQL_CHARS) throw refuse(`The query is longer than ${MAX_SQL_CHARS} characters`);
  const rowLimit = Math.min(MAX_ROWS, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : DEFAULT_ROWS));
  const tokens = tokenize(sql);
  while (tokens.length && tokens[tokens.length - 1].value === ';' && tokens[tokens.length - 1].type === 'punct') tokens.pop();
  if (!tokens.length) throw refuse('"sql" is required');
  if (tokens.some(token => token.type === 'punct' && token.value === ';')) throw refuse(person ? 'One statement at a time: remove the ";" between statements, or run the one under the cursor (Ctrl+Enter)' : 'One statement per call: remove the ";" between statements');

  // (SELECT …) UNION (SELECT …) opens with parentheses; only a SELECT may follow them.
  const opening = tokens.findIndex(token => !(token.type === 'punct' && token.value === '('));
  const first = tokens[opening] || tokens[0];
  const starts = opening > 0 ? EXPLAIN_STARTS : (mode === 'explain' ? EXPLAIN_STARTS : READ_STARTS);
  if (first.type !== 'word' || !starts.has(first.upper)) {
    throw refuse(mode === 'explain'
      ? 'explain_query takes a SELECT (or WITH … SELECT); KUA adds EXPLAIN itself'
      : person ? 'The SQL editor reads: SELECT, WITH … SELECT, SHOW, DESCRIBE and EXPLAIN; one INSERT, UPDATE or DELETE on one table opens a review before it is applied. Other statements (DDL, CALL, LOAD…) run from another client' : 'Only SELECT, WITH … SELECT, SHOW, DESCRIBE and EXPLAIN are allowed');
  }

  const qualifiers = new Set();
  tokens.forEach((token, index) => {
    const next = tokens[index + 1];
    const name = token.type === 'identifier' ? token.value.slice(1, -1).replace(/``/g, '`') : token.value;
    // A schema qualifier: shop.orders, `shop`.`orders`.
    // A number like 1.5 is a word, a dot and a word; a backquoted name (`2026_hr`) is always a name.
    const qualifier = token.type === 'identifier' || (token.type === 'word' && !/^\d+(?:[eE][+-]?\d+)?$/.test(name));
    if (qualifier && next?.type === 'punct' && next.value === '.') {
      const schema = name.toLowerCase();
      if (SYSTEM_SCHEMAS.has(schema) && !person) throw refuse(`Schema ${schema} is not read by agents: it holds other sessions' statements or users. Use database_health for the server's state`);
      qualifiers.add(schema);
    }
    // MySQL resolves `SLEEP`(1) to the built-in SLEEP: a quoted name before ( is checked too.
    if (token.type === 'identifier' && next?.type === 'punct' && next.value === '(' && REFUSED_WORDS.has(name.toUpperCase())) throw refusedWord(name.toUpperCase(), person);
    if (token.type !== 'word') return;
    if (REFUSED_WORDS.has(token.upper) || (!person && AGENT_ONLY_WORDS.has(token.upper))) throw refusedWord(token.upper, person);
    if (REFUSED_UNLESS_CALL.has(token.upper) && !(next?.type === 'punct' && next.value === '(')) throw refusedWord(token.upper, person);
    for (const [a, b] of REFUSED_PAIRS) if (token.upper === a && isWord(next, b)) throw refusedWord(`${a} ${b}`, person);
  });

  const end = tokens[tokens.length - 1].end;
  const body = sql.slice(0, end);
  const statement = { SELECT: 'select', WITH: 'select', SHOW: 'show', DESCRIBE: 'describe', DESC: 'describe', EXPLAIN: 'explain' }[first.upper];
  const schemas = [...qualifiers];
  if (mode === 'explain' || statement !== 'select') return { statement: mode === 'explain' ? 'explain' : statement, sql: body, limit: rowLimit, schemas };
  return { statement, sql: withRowLimit(sql, tokens, rowLimit), limit: rowLimit, schemas };
}

/** The SELECT with a top-level LIMIT of at most limit + 1 rows. */
function withRowLimit(sql, tokens, limit) {
  const cap = limit + 1;
  const end = tokens[tokens.length - 1].end;
  let depth = 0;
  let at = -1;
  tokens.forEach((token, index) => {
    if (token.type === 'punct' && token.value === '(') depth++;
    else if (token.type === 'punct' && token.value === ')') depth--;
    else if (depth === 0 && isWord(token, 'LIMIT')) at = index;
  });
  if (at < 0) return `${sql.slice(0, end)}\nLIMIT ${cap}`;
  const rest = tokens.slice(at + 1);
  const number = token => token?.type === 'word' && /^\d+$/.test(token.value);
  let count;
  if (rest.length === 1 && number(rest[0])) count = rest[0];
  else if (rest.length === 3 && number(rest[0]) && rest[1].value === ',' && number(rest[2])) count = rest[2];
  else if (rest.length === 3 && number(rest[0]) && isWord(rest[1], 'OFFSET') && number(rest[2])) count = rest[0];
  else throw refuse('End the query with LIMIT n, LIMIT offset, n or LIMIT n OFFSET m, or leave LIMIT out');
  if (Number(count.value) <= limit) return sql.slice(0, end);
  return `${sql.slice(0, count.start)}${cap}${sql.slice(count.end, end)}`;
}

/** The session's sql_mode without the modes that change how quotes and backslashes are read. */
function lexerSafeSqlMode(mode) {
  return String(mode || '').split(',').map(item => item.trim())
    .filter(item => item && item !== 'NO_BACKSLASH_ESCAPES' && item !== 'ANSI_QUOTES').join(',');
}

function nameParts(name) {
  return String(name || '').replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split(/[^a-z0-9ñáéíóú]+/).filter(Boolean);
}

/** Whether a column name looks sensitive; `extra` are more name fragments from the connection. */
function isSensitiveColumn(name, extra = []) {
  const parts = nameParts(name);
  if (parts.some(part => SENSITIVE_PARTS.has(part))) return true;
  const joined = parts.join('');
  return [...SENSITIVE_FRAGMENTS, ...extra].some(fragment => fragment && joined.includes(fragment));
}

/** MYSQL_MASK_COLUMNS: comma-separated name fragments to mask besides the built-in ones. */
function maskFragments(value) {
  return String(value || '').split(',').map(item => item.trim().toLowerCase().replace(/[^a-z0-9ñáéíóú]/g, '')).filter(Boolean);
}

function cellValue(value) {
  if (value === null || value === undefined) return null;
  if (Buffer.isBuffer(value)) return `[binary, ${value.length} bytes]`;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'object') value = value instanceof Date ? value.toISOString() : JSON.stringify(value);
  if (typeof value === 'string' && value.length > MAX_VALUE_CHARS) return `${value.slice(0, MAX_VALUE_CHARS)}… [${value.length} characters]`;
  return value;
}

/**
 * The answer an agent gets: columns, rows as arrays, masked sensitive columns, at most `limit`
 * rows and about MAX_BYTES of JSON. `fields` are mysql2 column definitions.
 */
function shapeResult({ rows = [], fields = [] }, { limit = DEFAULT_ROWS, mask = true, extraMask = [], allowedSchemas = null, person = false } = {}) {
  if (!Array.isArray(rows)) throw refuse('The statement returned no rows to read');
  const columns = (fields || []).map(field => {
    const names = [field.name, field.orgName].filter(Boolean);
    return {
      name: field.name,
      ...(field.orgTable ? { table: field.orgTable } : {}),
      ...(field.db ? { schema: field.db } : {}),
      masked: mask && names.some(name => isSensitiveColumn(name, extraMask)),
    };
  });
  const system = columns.find(column => column.schema && SYSTEM_SCHEMAS.has(column.schema.toLowerCase()));
  if (system && !person) throw refuse(`Schema ${system.schema} is not read by agents`);
  if (allowedSchemas) {
    const outside = [...new Set(columns.map(column => column.schema).filter(schema => schema && !allowedSchemas.includes(schema.toLowerCase())))];
    if (outside.length) throw Object.assign(new Error(`The query reads schema ${outside.join(', ')}, outside the schemas this connection lets agents read (${allowedSchemas.join(', ')})`), { kind: 'schema_not_allowed' });
  }
  const out = [];
  let bytes = 0;
  let truncated = rows.length > limit ? 'rows' : false;
  for (const row of rows.slice(0, limit)) {
    const values = (Array.isArray(row) ? row : columns.map(column => row[column.name]))
      .map((value, index) => (columns[index]?.masked && value !== null && value !== undefined ? '[masked]' : cellValue(value)));
    bytes += JSON.stringify(values).length + 1;
    if (bytes > MAX_BYTES) { truncated = 'bytes'; break; }
    out.push(values);
  }
  return {
    columns,
    rows: out,
    rowCount: out.length,
    truncated,
    masked: columns.filter(column => column.masked).map(column => column.name),
  };
}

/** MYSQL_AGENT_SCHEMAS: the schemas agents may read rows from; empty means any the user can read. */
function agentSchemas(value) {
  const list = String(value || '').split(',').map(item => item.trim().toLowerCase()).filter(Boolean);
  return list.length ? list : null;
}

module.exports = {
  DEFAULT_ROWS, MAX_BYTES, MAX_ROWS, MAX_SQL_CHARS, MAX_VALUE_CHARS,
  agentSchemas, isSensitiveColumn, lexerSafeSqlMode, maskFragments, parseReadStatement, shapeResult, tokenize,
};
