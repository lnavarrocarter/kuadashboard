'use strict';
/**
 * lib/mssql/readQuery.js
 * The statements the person's SQL editor (#560) and AI agents may run against SQL Server (#627).
 * One layer of several:
 *
 *   1. The user KUA signs in with: its grants are the hard boundary.
 *   2. The session (client.js): one transaction KUA always rolls back, with LOCK_TIMEOUT and
 *      XACT_ABORT, and SET ROWCOUNT so the server stops after the rows asked for.
 *   3. This module: a lexer that knows T-SQL strings (N'…'), [bracketed] and "quoted" names and
 *      nested comments; the statements allowed (SELECT, WITH … SELECT, EXPLAIN of those, and a few
 *      catalog procedures); and the words refused anywhere.
 *
 * SQL Server has no read-only transaction, so what writes or acts outside the transaction is
 * refused by name: DML and DDL, SELECT … INTO, EXEC of anything but the catalog procedures,
 * OPENROWSET/OPENQUERY/OPENDATASOURCE (other servers and files), xp_* procedures, WAITFOR, KILL,
 * SHUTDOWN, DBCC, BACKUP, RESTORE, USE, SET and DECLARE, GO (another batch), and lock hints that
 * hold rows (UPDLOCK, XLOCK, HOLDLOCK, TABLOCKX). A function the database's own users wrote runs
 * as written: SQL Server already refuses side effects inside a function.
 */

const MAX_SQL_CHARS = 20000;

// Catalog procedures that only read, run as EXEC <name> [arguments].
const READ_PROCEDURES = new Set(['sp_help', 'sp_helptext', 'sp_helpindex', 'sp_helpconstraint', 'sp_columns', 'sp_tables', 'sp_pkeys', 'sp_fkeys', 'sp_spaceused', 'sp_who', 'sp_who2', 'sp_databases', 'sp_stored_procedures', 'sp_server_info']);
const REFUSED_WORDS = new Set([
  'INSERT', 'UPDATE', 'DELETE', 'MERGE', 'INTO', 'TRUNCATE', 'DROP', 'ALTER', 'CREATE', 'GRANT', 'REVOKE', 'DENY',
  'EXEC', 'EXECUTE', 'BACKUP', 'RESTORE', 'SHUTDOWN', 'KILL', 'DBCC', 'BULK', 'OPENROWSET', 'OPENDATASOURCE', 'OPENQUERY',
  'WAITFOR', 'RECONFIGURE', 'USE', 'SET', 'DECLARE', 'GO', 'CHECKPOINT', 'COMMIT', 'ROLLBACK', 'SAVE', 'BEGIN', 'RAISERROR', 'THROW',
  'UPDLOCK', 'XLOCK', 'HOLDLOCK', 'TABLOCKX', 'PAGLOCK', 'SERIALIZABLE', 'REPEATABLEREAD', 'NEXT',
]);
// NEXT appears in OFFSET … FETCH NEXT; it is allowed there (see below). NEXT VALUE FOR advances a sequence.
const REFUSED_PREFIX = /^(xp_|sp_(?!help|columns|tables|pkeys|fkeys|spaceused|who|databases|stored_procedures|server_info)|fn_dblog|fn_dump_dblog)/i;

function refuse(message) {
  return Object.assign(new Error(message), { kind: 'invalid_query' });
}

const isSpace = code => code === 32 || (code >= 9 && code <= 13);
const isWordStart = ch => /[A-Za-z_@#]/.test(ch) || ch.charCodeAt(0) >= 0x80;
const isWordChar = ch => /[A-Za-z0-9_@#$]/.test(ch) || ch.charCodeAt(0) >= 0x80;
// SQL Server ends a word at characters this lexer would keep inside it (U+00A0, U+0085, U+2000…):
// "a<U+00A0>COMMIT" is two words there. Only letters, marks and digits are read outside quotes.
const PLAIN_WORD = /^[\p{L}\p{M}\p{N}_@#$]+$/u;
// 0x…, 12, 1.5, .5, 1e10. T-SQL needs no space after a number: "1COMMIT" is 1 and then COMMIT.
const NUMBER = /^(?:0[xX][0-9a-fA-F]*|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d*)?)/;

/** T-SQL tokens: words, strings, quoted identifiers ([…] and "…"), numbers and punctuation; comments are skipped. */
function tokenize(sql) {
  const tokens = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    const code = sql.charCodeAt(i);
    if (isSpace(code)) { i++; continue; }
    if (code < 32 || code === 127) throw refuse('The query has a control character');
    // A carriage return alone also ends the comment, as in SQL Server.
    if (ch === '-' && sql[i + 1] === '-') { while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++; continue; }
    // Block comments nest in T-SQL.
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
    if (ch === "'" || ((ch === 'N' || ch === 'n') && sql[i + 1] === "'")) {
      const start = i;
      i += ch === "'" ? 1 : 2;
      for (;;) {
        if (i >= sql.length) throw refuse('A string is not closed');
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
    if (ch === '[' || ch === '"') {
      const close = ch === '[' ? ']' : '"';
      const start = i;
      i++;
      for (;;) {
        if (i >= sql.length) throw refuse('A quoted name is not closed');
        if (sql[i] === close) {
          if (sql[i + 1] === close) { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      tokens.push({ type: 'identifier', start, end: i, value: sql.slice(start + 1, i - 1).split(close + close).join(close) });
      continue;
    }
    if (isWordStart(ch)) {
      const start = i;
      while (i < sql.length && isWordChar(sql[i])) i++;
      const value = sql.slice(start, i);
      if (!PLAIN_WORD.test(value)) throw refuse('The query has a special space or symbol outside quotes: write a plain space, or the name between brackets');
      tokens.push({ type: 'word', start, end: i, value, upper: value.toUpperCase() });
      continue;
    }
    if (/\d/.test(ch) || (ch === '.' && /\d/.test(sql[i + 1] || ''))) {
      const start = i;
      i += NUMBER.exec(sql.slice(i, i + 20000))[0].length;
      if (i < sql.length && isWordChar(sql[i])) throw refuse('Write a space after a number: SQL Server reads what follows it as another word');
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
 * Checks one statement. Returns { statement: 'select'|'exec'|'explain', sql, procedure? }; for
 * EXPLAIN, sql is the SELECT whose plan KUA shows (SET SHOWPLAN_TEXT).
 */
function parseMssqlRead(sql, { who = 'The SQL editor' } = {}) {
  if (typeof sql !== 'string' || !sql.trim()) throw refuse('"sql" is required');
  if (sql.length > MAX_SQL_CHARS) throw refuse(`The query is longer than ${MAX_SQL_CHARS} characters`);
  let tokens = tokenize(sql);
  while (tokens.length && isPunct(tokens[tokens.length - 1], ';')) tokens.pop();
  if (!tokens.length) throw refuse('"sql" is required');
  if (tokens.some(token => isPunct(token, ';'))) throw refuse('One statement at a time: remove the ";" between statements, or run the one under the cursor (Ctrl+Enter)');

  let explain = false;
  let from = 0;
  if (isWord(tokens[0], 'EXPLAIN')) { explain = true; from = 1; tokens = tokens.slice(1); }
  if (!tokens.length) throw refuse('EXPLAIN takes a SELECT');

  // EXEC sp_help 'dbo.orders': one catalog procedure, its arguments literal values or names.
  if (!explain && (isWord(tokens[0], 'EXEC') || isWord(tokens[0], 'EXECUTE'))) {
    const nameAt = tokens.findIndex((token, index) => index > 0 && (token.type === 'word' || token.type === 'identifier') && !isPunct(tokens[index + 1], '.'));
    const parts = tokens.slice(1, nameAt + 1).filter(token => token.type !== 'punct').map(token => (token.type === 'identifier' ? token.value : token.value));
    const procedure = String(parts[parts.length - 1] || '').toLowerCase();
    if (!READ_PROCEDURES.has(procedure) || (parts.length > 1 && !['sys', 'dbo', 'master'].includes(String(parts[0]).toLowerCase()))) {
      throw refuse(`${who} runs these catalog procedures only: ${[...READ_PROCEDURES].join(', ')}`);
    }
    for (const token of tokens.slice(nameAt + 1)) {
      if (token.type === 'word' && !/^@\w+$/.test(token.value) && !['NULL'].includes(token.upper)) throw refuse(`The arguments of ${procedure} are literal values: write names and text in quotes`);
      if (isPunct(token, '(')) throw refuse(`The arguments of ${procedure} are literal values`);
    }
    // @updateusage, by name or as the second argument, runs DBCC UPDATEUSAGE.
    if (procedure === 'sp_spaceused') {
      const args = tokens.slice(nameAt + 1);
      const second = args.findIndex(token => isPunct(token, ','));
      if (args.some(token => isWord(token, '@UPDATEUSAGE')) || (second >= 0 && !/^@/.test(args[second + 1]?.value || ''))) throw refuse('sp_spaceused with @updateusage changes the catalog: name the other arguments (@mode = …)');
    }
    return { statement: 'exec', sql: sql.slice(tokens[0].start, tokens[tokens.length - 1].end), procedure };
  }

  const opening = tokens.findIndex(token => !isPunct(token, '('));
  const first = tokens[opening];
  if (!first || first.type !== 'word' || !(first.upper === 'SELECT' || (first.upper === 'WITH' && opening === 0))) {
    throw refuse(`${who} reads: SELECT, WITH … SELECT, EXPLAIN SELECT and the catalog procedures (EXEC sp_help …); one INSERT, UPDATE or DELETE on one table opens a review before it is applied. Other statements (DDL, EXEC, SET…) run from another client`);
  }

  tokens.forEach((token, index) => {
    const name = token.type === 'identifier' || token.type === 'word' ? token.value : null;
    if (name === null) return;
    if (REFUSED_PREFIX.test(name)) throw refuse(`"${name}" is not allowed in ${who === 'The SQL editor' ? 'the SQL editor' : 'an agent read'}: it acts on the server, its files or other sessions`);
    if (token.type !== 'word') return;
    if (/^#/.test(token.value)) throw refuse('Temporary tables (#name) are not read here');
    if (/^@\w/.test(token.value) && !/^@@/.test(token.value)) throw refuse('Variables (@name) are not accepted: write the values in the query');
    if (token.upper === 'NEXT') {
      // OFFSET … FETCH NEXT n ROWS is a read; NEXT VALUE FOR advances a sequence.
      if (isWord(tokens[index - 1], 'FETCH')) return;
      throw refuse('"NEXT VALUE FOR" advances a sequence: not allowed when reading');
    }
    if (token.upper === 'SET' || token.upper === 'BEGIN') {
      throw refuse(`"${token.upper}" is not allowed: the SQL editor reads one statement. Write a column or table named like a keyword between brackets: [${token.value}]`);
    }
    if (REFUSED_WORDS.has(token.upper)) {
      throw refuse(`"${token.upper}" is not allowed: ${who === 'The SQL editor' ? 'the SQL editor only reads' : 'agent reads only read'}. Write a column or table named like a keyword between brackets: [${token.value}]`);
    }
  });

  const body = sql.slice(tokens[0].start, tokens[tokens.length - 1].end);
  return explain ? { statement: 'explain', sql: body, offset: from } : { statement: 'select', sql: body };
}

/** Names written right before a dot (schema.table, db.schema.table), as written. */
function qualifiersOf(sql) {
  const tokens = tokenize(sql);
  const names = [];
  tokens.forEach((token, index) => {
    if (!isPunct(tokens[index + 1], '.')) return;
    if (token.type === 'word' || token.type === 'identifier') names.push({ name: token.value, index });
  });
  return names.map(({ name, index }) => {
    // db.schema.table: the first part is a database, the second a schema.
    const dotted = isPunct(tokens[index + 3], '.') && (tokens[index + 2]?.type === 'word' || tokens[index + 2]?.type === 'identifier');
    return { name, database: dotted };
  });
}

// Words that end a FROM list, and table functions that take a table's name as an argument.
const AFTER_FROM = new Set(['SELECT', 'WHERE', 'GROUP', 'HAVING', 'ORDER']);
const NAMES_A_TABLE = /^(CONTAINSTABLE|FREETEXTTABLE|CHANGETABLE|SEMANTIC\w*TABLE|PREDICT)$/;

/**
 * What an agent's read names without a schema: { tables, omitted, tableFunction }. tables are the
 * one-part names in a FROM list or a JOIN (tables, views, synonyms, functions, and CTEs too, which
 * the caller tells apart by asking the server); omitted is true for db..table and .table, where
 * SQL Server fills in the schema; tableFunction a function that names a table in its arguments.
 */
function unqualifiedOf(sql) {
  const tokens = tokenize(sql);
  const tables = new Set();
  let omitted = false;
  let tableFunction = null;
  // One entry per open parenthesis: whether a FROM list is being read there.
  const levels = [{ from: false }];
  let expects = false; // the next name is a table
  tokens.forEach((token, index) => {
    const level = levels[levels.length - 1];
    const previous = tokens[index - 1];
    if (isPunct(token, '.')) {
      // After FROM a dot means the schema was left out (FROM .t); after another dot too (db..t).
      if (expects || !(previous?.type === 'word' || previous?.type === 'identifier' || isPunct(previous, ')'))) omitted = true;
      expects = false;
      return;
    }
    if (isPunct(token, '(')) { levels.push({ from: expects }); return; } // FROM (a JOIN b …)
    if (isPunct(token, ')')) { if (levels.length > 1) levels.pop(); expects = false; return; }
    if (isPunct(token, ',')) { expects = level.from; return; }
    if (token.type === 'word' && !isPunct(previous, '.')) {
      if (NAMES_A_TABLE.test(token.upper)) tableFunction = token.upper;
      if (['FROM', 'JOIN', 'APPLY'].includes(token.upper)) { level.from = true; expects = true; return; }
      if (AFTER_FROM.has(token.upper) && !isWord(previous, 'WITHIN')) { level.from = false; expects = false; return; }
    }
    if (expects && (token.type === 'word' || token.type === 'identifier') && !isPunct(tokens[index + 1], '.')) tables.add(token.value);
    expects = false;
  });
  return { tables: [...tables], omitted, tableFunction };
}

/**
 * Runs a checked statement in a session: SELECTs stop after max rows (SET ROWCOUNT), EXPLAIN
 * answers the plan as text lines. Returns { result, plan? } for lib/databases/console.js.
 */
async function runMssqlRead(query, parsed, max, options = {}) {
  // The settings go back only after a success: an error aborts the transaction (XACT_ABORT ON), and
  // the session's connection closes with it, so a reset there would only hide the server's error.
  if (parsed.statement === 'explain') {
    await query('SET SHOWPLAN_TEXT ON');
    const plan = await query(parsed.sql, [], { withFields: true, rowsAsArray: true, lastResult: true });
    await query('SET SHOWPLAN_TEXT OFF');
    return { result: plan, plan: true };
  }
  await query(`SET ROWCOUNT ${Number(max) + 1}`);
  const result = await query(parsed.sql, [], { withFields: true, rowsAsArray: true, ...options });
  await query('SET ROWCOUNT 0');
  return { result };
}

module.exports = { MAX_SQL_CHARS, READ_PROCEDURES, parseMssqlRead, qualifiersOf, runMssqlRead, tokenize, unqualifiedOf };
