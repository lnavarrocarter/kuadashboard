'use strict';
/**
 * lib/postgres/readQuery.js
 * The statements the person's SQL editor (#560) may run against a PostgreSQL connection. Like
 * lib/mysql/readQuery.js, one layer of several:
 *
 *   1. The user KUA signs in with: its grants are the hard boundary.
 *   2. The session: BEGIN READ ONLY, statement, lock and idle time limits (client.js), and the
 *      extended protocol, which runs one statement per call.
 *   3. This module: a lexer that knows PostgreSQL strings (E'' escapes, $tag$ quoting), quoted
 *      identifiers and nested comments; the statements allowed (SELECT, WITH, TABLE, VALUES, SHOW,
 *      EXPLAIN of those); and the words refused anywhere.
 *
 * READ ONLY stops writes to tables, but not every function with an effect: pg_terminate_backend
 * ends another session, pg_sleep holds one, pg_advisory_lock takes a lock, pg_read_file reads the
 * server's files, dblink opens another connection that is not read-only. Those are refused by name
 * (also schema-qualified or quoted). A function the database's own users wrote runs as written;
 * the transaction still refuses its writes.
 */

const MAX_SQL_CHARS = 20000;

const READ_STARTS = new Set(['SELECT', 'WITH', 'TABLE', 'VALUES', 'SHOW', 'EXPLAIN']);
const EXPLAINABLE = new Set(['SELECT', 'WITH', 'TABLE', 'VALUES']);

// Only one statement runs and it must start by reading, so other statements (COPY, DO, CALL, LOCK,
// COMMIT…) cannot appear. What can still write inside a read: a data-modifying WITH, SELECT INTO
// and FOR UPDATE.
const REFUSED_WORDS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'INTO']);
// Functions READ ONLY does not stop, refused as names wherever they appear.
const REFUSED_FUNCTIONS = /^(pg_(terminate|cancel)_backend|pg_reload_conf|pg_rotate_logfile|pg_(try_)?advisory_|pg_sleep|pg_read_|pg_ls_|pg_stat_file|pg_file_|pg_switch_wal|pg_create_|pg_drop_|pg_promote|pg_logical_|pg_replication_|pg_wal_replay_|pg_notify|pg_export_snapshot|pg_import_system_collations|pg_log_backend_memory_contexts|pg_backup_|pg_start_backup|pg_stop_backup|dblink|lo_|set_config|nextval|setval|txid_current|pg_current_xact_id)/i;

function refuse(message) {
  return Object.assign(new Error(message), { kind: 'invalid_query' });
}

const isSpace = code => code === 32 || (code >= 9 && code <= 13);
const isWordStart = ch => /[A-Za-z_]/.test(ch) || ch.charCodeAt(0) >= 0x80;
const isWordChar = ch => /[A-Za-z0-9_$]/.test(ch) || ch.charCodeAt(0) >= 0x80;

/** PostgreSQL tokens: words, strings, quoted identifiers, numbers and punctuation; comments are skipped. */
function tokenize(sql) {
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const code = sql.charCodeAt(i);
    if (isSpace(code)) { i++; continue; }
    if (code < 32 || code === 127) throw refuse('The query has a control character');
    if (ch === '-' && sql[i + 1] === '-') {
      while (i < sql.length && sql[i] !== '\n') i++;
      continue;
    }
    // Block comments nest in PostgreSQL.
    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 0;
      while (i < sql.length) {
        if (sql[i] === '/' && sql[i + 1] === '*') { depth++; i += 2; continue; }
        if (sql[i] === '*' && sql[i + 1] === '/') { depth--; i += 2; if (!depth) break; continue; }
        i++;
      }
      if (depth) throw refuse('A comment is not closed');
      continue;
    }
    // U&"…" names can spell any name with escapes: refused, so a refused name cannot hide.
    if ((ch === 'U' || ch === 'u') && sql[i + 1] === '&' && sql[i + 2] === '"') throw refuse('Unicode-escaped names (U&"…") are not accepted: write the name plainly');
    // E'…' reads backslash escapes; B'', X'', N'' and U&'' are strings too.
    const prefixed = /^(?:[EeBbXxNn]|[Uu]&)'/.exec(sql.slice(i, i + 3));
    if (ch === "'" || prefixed) {
      const start = i;
      const escapes = prefixed && /^[Ee]/.test(prefixed[0]);
      i += prefixed ? prefixed[0].length : 1;
      for (;;) {
        if (i >= sql.length) throw refuse('A string is not closed');
        if (escapes && sql[i] === '\\') { i += 2; continue; }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      tokens.push({ type: 'string', start, end: i });
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      for (;;) {
        if (i >= sql.length) throw refuse('A quoted name is not closed');
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      tokens.push({ type: 'identifier', start, end: i, value: sql.slice(start + 1, i - 1).replace(/""/g, '"') });
      continue;
    }
    // $tag$ … $tag$ quoting; $1 is a parameter.
    if (ch === '$') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (tag) {
        const close = sql.indexOf(tag[0], i + tag[0].length);
        if (close < 0) throw refuse('A $-quoted string is not closed');
        tokens.push({ type: 'string', start: i, end: close + tag[0].length });
        i = close + tag[0].length;
        continue;
      }
      if (/\d/.test(sql[i + 1] || '')) throw refuse('Parameters ($1) are not accepted: write the values in the query');
    }
    if (isWordStart(ch)) {
      const start = i;
      while (i < sql.length && isWordChar(sql[i])) i++;
      const value = sql.slice(start, i);
      tokens.push({ type: 'word', start, end: i, value, upper: value.toUpperCase() });
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(sql[i + 1] || ''))) {
      const start = i;
      while (i < sql.length && /[0-9A-Za-z_.]/.test(sql[i])) {
        if ((sql[i] === 'e' || sql[i] === 'E') && /[+-]/.test(sql[i + 1] || '')) i++;
        i++;
      }
      tokens.push({ type: 'number', start, end: i });
      continue;
    }
    tokens.push({ type: 'punct', start: i, end: i + 1, value: ch });
    i++;
  }
  return tokens;
}

const isWord = (token, word) => token?.type === 'word' && token.upper === word;
const isPunct = (token, value) => token?.type === 'punct' && token.value === value;

/**
 * Checks one statement for the person's SQL editor. Returns { statement, sql, cursor }: cursor
 * says whether the statement can be read through a cursor (SELECT, WITH, TABLE, VALUES), so the
 * server stops after the rows KUA asked for.
 */
function parsePostgresRead(sql) {
  if (typeof sql !== 'string' || !sql.trim()) throw refuse('"sql" is required');
  if (sql.length > MAX_SQL_CHARS) throw refuse(`The query is longer than ${MAX_SQL_CHARS} characters`);
  const tokens = tokenize(sql);
  while (tokens.length && isPunct(tokens[tokens.length - 1], ';')) tokens.pop();
  if (!tokens.length) throw refuse('"sql" is required');
  if (tokens.some(token => isPunct(token, ';'))) throw refuse('One statement at a time: remove the ";" between statements, or run the one under the cursor (Ctrl+Enter)');

  const opening = tokens.findIndex(token => !isPunct(token, '('));
  const first = tokens[opening];
  if (!first || first.type !== 'word' || !(opening > 0 ? EXPLAINABLE : READ_STARTS).has(first.upper)) {
    throw refuse('The SQL editor reads: SELECT, WITH, TABLE, VALUES, SHOW and EXPLAIN; one INSERT, UPDATE or DELETE on one table opens a review before it is applied. Other statements (DDL, COPY, CALL…) run from another client');
  }
  if (first.upper === 'EXPLAIN') {
    // EXPLAIN [ANALYZE] [VERBOSE] [(options)] then a statement that reads.
    let at = opening + 1;
    if (isPunct(tokens[at], '(')) {
      let depth = 0;
      for (; at < tokens.length; at++) {
        if (isPunct(tokens[at], '(')) depth++;
        if (isPunct(tokens[at], ')') && --depth === 0) { at++; break; }
      }
    }
    while (tokens[at]?.type === 'word' && ['ANALYZE', 'ANALYSE', 'VERBOSE'].includes(tokens[at].upper)) at++;
    while (isPunct(tokens[at], '(')) at++;
    if (!tokens[at] || tokens[at].type !== 'word' || !EXPLAINABLE.has(tokens[at].upper)) throw refuse('EXPLAIN takes a SELECT, WITH, TABLE or VALUES here');
  }

  tokens.forEach((token, index) => {
    const name = token.type === 'identifier' ? token.value : token.type === 'word' ? token.value : null;
    if (name === null) return;
    if (REFUSED_FUNCTIONS.test(name)) throw refuse(`"${name}" is not allowed in the SQL editor: it acts on the server or on other sessions, which a read-only transaction does not stop`);
    if (token.type !== 'word') return;
    if (REFUSED_WORDS.has(token.upper)) {
      throw refuse(`"${token.upper}" is not allowed: the SQL editor only reads. Write a column or table named like a keyword between double quotes`);
    }
    if (isWord(token, 'FOR') && ['SHARE', 'NO', 'KEY'].includes(tokens[index + 1]?.upper)) throw refuse('Row locks (FOR SHARE, FOR KEY SHARE) are not allowed in the SQL editor');
  });

  const body = sql.slice(0, tokens[tokens.length - 1].end);
  const statement = { SELECT: 'select', WITH: 'select', TABLE: 'select', VALUES: 'select', SHOW: 'show', EXPLAIN: 'explain' }[first.upper];
  return { statement, sql: body, cursor: statement === 'select' };
}

module.exports = { MAX_SQL_CHARS, parsePostgresRead, tokenize };
