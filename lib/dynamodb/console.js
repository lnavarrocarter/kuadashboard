'use strict';
/**
 * lib/dynamodb/console.js
 * The person's PartiQL editor on DynamoDB (#625): one SELECT per run, with what it costs. Agents
 * never run statements here: they read items through /dynamodb/items, held to the connection's
 * level and masked.
 *
 *   parsePartiql(text)                          → { statement, table, index, where } or throws invalid_query
 *   planOf(parsed, table)                       → { operation: 'query' | 'scan', key, reason }
 *   runDynamoConsole(session, body, { now })    → { statement, operation, columns, rows, documents, cost, … }
 *
 * DynamoDB bills ExecuteStatement like Query and Scan. Before it runs, KUA reads the table's key
 * with DescribeTable (free) and checks the WHERE: a SELECT without an equality or IN on the
 * partition key at the top level scans the table, and runs only when the person confirms
 * (confirmScan). Each run reports the read units DynamoDB consumed (ReturnConsumedCapacity TOTAL)
 * and, on demand, their price (costOf in lib/dynamodb/items.js).
 *
 * Pages: ExecuteStatement is asked for exactly the rows still wanted (Limit counts the items it
 * evaluates), for at most MAX_PAGES calls, so a filtered scan stops early instead of reading the
 * whole table; the NextToken it answers is the cursor of the next page, which loses no item.
 */

const { unmarshall } = require('@aws-sdk/util-dynamodb');
const { costOf } = require('./items');

const MAX_STATEMENT = 8192;
const MAX_ROWS = 500;
const DEFAULT_ROWS = 100;
const MAX_PAGES = 10;
const MAX_BYTES = 1024 * 1024;
const MAX_CELL = 64 * 1024;
const MAX_TOKEN = 8192;

const invalid = message => Object.assign(new Error(message), { kind: 'invalid_query', safe: true });

// ── Tokens ────────────────────────────────────────────────────────────────────

/** PartiQL tokens: 'strings', "identifiers", numbers, words, punctuation; comments dropped. */
function lex(text) {
  const tokens = [];
  let index = 0;
  while (index < text.length) {
    const char = text[index];
    if (/\s/.test(char)) { index += 1; continue; }
    if (text.startsWith('--', index)) { const end = text.indexOf('\n', index); index = end < 0 ? text.length : end; continue; }
    if (text.startsWith('/*', index)) {
      const end = text.indexOf('*/', index + 2);
      if (end < 0) throw invalid('A comment is not closed');
      index = end + 2;
      continue;
    }
    if (char === "'" || char === '"') {
      let end = index + 1;
      let value = '';
      for (;;) {
        if (end >= text.length) throw invalid(char === "'" ? 'A string is not closed' : 'A quoted name is not closed');
        if (text[end] === char && text[end + 1] === char) { value += char; end += 2; continue; }
        if (text[end] === char) break;
        value += text[end];
        end += 1;
      }
      tokens.push({ type: char === "'" ? 'string' : 'ident', value, start: index, end: end + 1 });
      index = end + 1;
      continue;
    }
    // A number; a minus sign is part of it only where a value starts (not after a name or a value).
    const previous = tokens[tokens.length - 1];
    const valueStarts = !previous || (previous.type === 'op' && previous.value !== ')' && previous.value !== ']') || (previous.type === 'word' && ['AND', 'OR', 'NOT', 'IN', 'BETWEEN', 'WHERE', 'SELECT'].includes(previous.upper));
    const number = /^-?\d+(\.\d+)?([eE][-+]?\d+)?/.exec(text.slice(index));
    if (number && (/\d/.test(char) || (char === '-' && valueStarts))) {
      tokens.push({ type: 'number', value: number[0], start: index, end: index + number[0].length });
      index += number[0].length;
      continue;
    }
    const word = /^[A-Za-z_][\w$]*/.exec(text.slice(index));
    if (word) { tokens.push({ type: 'word', value: word[0], upper: word[0].toUpperCase(), start: index, end: index + word[0].length }); index += word[0].length; continue; }
    const op = /^(<>|!=|<=|>=|\|\||[=<>(),.;[\]{}:?*+\-/%])/.exec(text.slice(index));
    if (op) { tokens.push({ type: 'op', value: op[0], start: index, end: index + op[0].length }); index += op[0].length; continue; }
    throw invalid(`Unexpected character ${JSON.stringify(char)}`);
  }
  return tokens;
}

const isWord = (token, word) => token?.type === 'word' && token.upper === word;
const nameOf = token => (token?.type === 'ident' || token?.type === 'word' ? token.value : null);

/** One read statement: SELECT … FROM table[.index] [WHERE …] [ORDER BY …]. */
function parsePartiql(text) {
  if (typeof text !== 'string' || !text.trim()) throw invalid('Write a statement');
  if (text.length > MAX_STATEMENT) throw invalid('The statement is too long');
  const tokens = lex(text);
  while (tokens.length && tokens[tokens.length - 1].value === ';' && tokens[tokens.length - 1].type === 'op') tokens.pop();
  if (!tokens.length) throw invalid('Write a statement');
  if (tokens.some(token => token.type === 'op' && token.value === ';')) throw invalid('One statement per run: Run all runs each one in turn');
  const first = tokens[0];
  if (['INSERT', 'UPDATE', 'DELETE', 'UPSERT', 'REPLACE', 'REMOVE', 'SET', 'CREATE', 'DROP', 'EXISTS'].includes(first.upper)) {
    throw invalid(`The PartiQL editor only reads: ${first.upper} changes data. Change items from the item viewer`);
  }
  if (!isWord(first, 'SELECT')) throw invalid('The PartiQL editor runs SELECT');
  if (tokens.some(token => token.type === 'op' && token.value === '?')) throw invalid('Write the values in the statement: the editor sends no parameters');

  // FROM at the top level (not inside a nested expression).
  let depth = 0;
  let from = -1;
  for (let at = 1; at < tokens.length; at += 1) {
    const token = tokens[at];
    if (token.type === 'op' && ['(', '[', '{'].includes(token.value)) depth += 1;
    else if (token.type === 'op' && [')', ']', '}'].includes(token.value)) depth -= 1;
    else if (depth === 0 && isWord(token, 'FROM')) { from = at; break; }
  }
  if (from < 2) throw invalid('Name the table: SELECT … FROM "table"');
  const tableName = nameOf(tokens[from + 1]);
  if (!tableName) throw invalid('Name the table: SELECT … FROM "table"');
  let next = from + 2;
  let index = null;
  if (tokens[next]?.type === 'op' && tokens[next].value === '.') {
    index = nameOf(tokens[next + 1]);
    if (!index) throw invalid('Name the index: FROM "table"."index"');
    next += 2;
  }
  if (tokens[next] && !isWord(tokens[next], 'WHERE') && !isWord(tokens[next], 'ORDER')) throw invalid('After the table comes WHERE or ORDER BY');
  let where = [];
  if (isWord(tokens[next], 'WHERE')) {
    const end = tokens.findIndex((token, at) => at > next && isWord(token, 'ORDER') && isWord(tokens[at + 1], 'BY'));
    where = tokens.slice(next + 1, end < 0 ? tokens.length : end);
    if (!where.length) throw invalid('WHERE needs a condition');
  }
  return { statement: text.trim().replace(/;\s*$/, ''), table: tableName, index, where };
}

// ── Query or Scan ─────────────────────────────────────────────────────────────

/** The WHERE split at its top-level AND; null when it has a top-level OR (or NOT around it all). */
function conjuncts(where) {
  const parts = [];
  let depth = 0;
  let current = [];
  for (let at = 0; at < where.length; at += 1) {
    const token = where[at];
    if (token.type === 'op' && ['(', '[', '{'].includes(token.value)) depth += 1;
    if (token.type === 'op' && [')', ']', '}'].includes(token.value)) depth -= 1;
    if (depth === 0 && isWord(token, 'OR')) return null;
    // BETWEEN a AND b: that AND belongs to BETWEEN.
    const between = current.some(item => isWord(item, 'BETWEEN')) && !current.some((item, n) => n > current.findIndex(other => isWord(other, 'BETWEEN')) && isWord(item, 'AND'));
    if (depth === 0 && isWord(token, 'AND') && !between) { parts.push(current); current = []; continue; }
    current.push(token);
  }
  parts.push(current);
  // A condition wrapped whole in parentheses: look inside.
  return parts.flatMap(part => {
    if (part.length > 2 && part[0].value === '(' && part[part.length - 1].value === ')') {
      let level = 0;
      const closesAtEnd = part.every((token, n) => {
        if (token.value === '(' && token.type === 'op') level += 1;
        if (token.value === ')' && token.type === 'op') level -= 1;
        return level > 0 || n === part.length - 1;
      });
      if (closesAtEnd) return conjuncts(part.slice(1, -1)) || [part];
    }
    return [part];
  });
}

const isLiteral = token => token && ['string', 'number'].includes(token.type);

/** Whether one condition fixes the attribute: name = literal, literal = name, name IN [...]. */
function fixes(part, name) {
  if (part.length === 3 && part[1].type === 'op' && part[1].value === '=') {
    return (nameOf(part[0]) === name && part[0].type !== 'string' && isLiteral(part[2])) || (nameOf(part[2]) === name && part[2].type !== 'string' && isLiteral(part[0]));
  }
  if (part.length >= 4 && nameOf(part[0]) === name && isWord(part[1], 'IN') && ['[', '('].includes(part[2].value)) {
    const inner = part.slice(3, -1);
    return inner.length > 0 && inner.every((token, n) => (n % 2 === 0 ? isLiteral(token) : token.value === ','));
  }
  return false;
}

/**
 * Query when the top-level WHERE fixes the partition key of the table (or of the index read)
 * with = or IN; otherwise Scan. `table` is the table as lib/dynamodb/reads.js tableOf shapes it.
 */
function planOf(parsed, table) {
  let keys = { partition: table.partition, sort: table.sort };
  if (parsed.index) {
    const index = [...(table.globalIndexes || []), ...(table.localIndexes || [])].find(item => item.name === parsed.index);
    if (!index) throw Object.assign(new Error(`${table.name} has no index ${parsed.index}`), { kind: 'not_found', safe: true });
    keys = { partition: index.partition, sort: index.sort };
  }
  const key = keys.partition?.name || null;
  if (!key) return { operation: 'scan', key: null, sort: keys.sort?.name || null, reason: 'no_key' };
  if (!parsed.where.length) return { operation: 'scan', key, sort: keys.sort?.name || null, reason: 'no_where' };
  const parts = conjuncts(parsed.where);
  if (!parts) return { operation: 'scan', key, sort: keys.sort?.name || null, reason: 'or' };
  return parts.some(part => fixes(part, key))
    ? { operation: 'query', key, sort: keys.sort?.name || null, reason: null }
    : { operation: 'scan', key, sort: keys.sort?.name || null, reason: 'no_key_condition' };
}

// ── Rows ──────────────────────────────────────────────────────────────────────

/** One unmarshalled value as plain JSON: numbers kept as text when JavaScript would round them, binary as base64. */
function plain(value, depth = 0) {
  if (value instanceof Uint8Array) return { $binary: Buffer.from(value).toString('base64') };
  if (value instanceof Set) return [...value].map(item => plain(item, depth + 1));
  if (value && typeof value === 'object' && typeof value.value === 'string' && Object.keys(value).length === 1) {
    const number = Number(value.value);
    return Number.isSafeInteger(number) || (!Number.isInteger(number) && String(number) === value.value) ? number : value.value;
  }
  if (depth > 32) return '[nested too deeply]';
  if (Array.isArray(value)) return value.map(item => plain(item, depth + 1));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([name, inner]) => [name, plain(inner, depth + 1)]));
  return value;
}

const cellOf = value => {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'object' ? JSON.stringify(value) : value;
  return typeof text === 'string' && text.length > MAX_CELL ? `${text.slice(0, MAX_CELL)}…` : text;
};

/** Documents as a table: the keys first, then every other top-level attribute in the order seen. */
function tableOfItems(documents, keyNames) {
  const names = [];
  for (const name of keyNames) if (name && !names.includes(name) && documents.some(doc => name in doc)) names.push(name);
  for (const doc of documents) for (const name of Object.keys(doc)) if (!names.includes(name)) names.push(name);
  return { columns: names.map(name => ({ name })), rows: documents.map(doc => names.map(name => cellOf(doc[name]))) };
}

// ── Running ───────────────────────────────────────────────────────────────────

/**
 * Runs one SELECT. body: { sql, limit, confirmScan, cursor }. A scan the person has not confirmed
 * answers { confirm: 'scan', … } without reading any item.
 */
async function runDynamoConsole(session, { sql, limit, confirmScan, cursor } = {}, { now = Date.now } = {}) {
  const parsed = parsePartiql(sql);
  const rows = Math.min(MAX_ROWS, Math.max(1, Number.isInteger(Number(limit)) ? Number(limit) : DEFAULT_ROWS));
  if (cursor !== undefined && cursor !== null && (typeof cursor !== 'string' || !cursor || cursor.length > MAX_TOKEN)) {
    throw Object.assign(new Error('"cursor" is the token a previous page answered'), { kind: 'invalid_request' });
  }

  return session(async (call, server) => {
    // Free: the table's key, indexes, size and billing mode.
    const { tableOf } = require('./reads');
    const described = await call('DescribeTable', { TableName: parsed.table });
    const table = tableOf(described.Table || {});
    const plan = planOf(parsed, table);
    const billing = table.capacity.mode === 'on-demand' ? 'PAY_PER_REQUEST' : 'PROVISIONED';
    const base = {
      statement: 'SELECT',
      table: table.name,
      ...(parsed.index ? { index: parsed.index } : {}),
      operation: plan.operation,
      partitionKey: plan.key,
      ...(plan.sort ? { sortKey: plan.sort } : {}),
    };
    if (plan.operation === 'scan' && confirmScan !== true && !cursor) {
      // Eventually consistent reads cost half a unit per 4 KB read: the most a full scan could cost.
      const units = table.sizeBytes ? Math.ceil(table.sizeBytes / 4096) / 2 : null;
      return {
        ...base,
        confirm: 'scan',
        reason: plan.reason,
        tableItems: table.items,
        tableBytes: table.sizeBytes,
        estimate: units === null ? null : costOf({ CapacityUnits: units }, { local: server.local, billing }),
        columns: [], rows: [], rowCount: 0, truncated: false, limit: rows, elapsedMs: 0,
      };
    }

    const started = now();
    const documents = [];
    let units = 0;
    let token = cursor || undefined;
    let pages = 0;
    let bytes = 2;
    let cutBytes = false;
    do {
      const answer = await call('ExecuteStatement', {
        Statement: parsed.statement,
        Limit: rows - documents.length,
        ReturnConsumedCapacity: 'TOTAL',
        ...(token ? { NextToken: token } : {}),
      });
      pages += 1;
      units += Number(answer.ConsumedCapacity?.CapacityUnits ?? 0);
      for (const item of answer.Items || []) {
        const doc = plain(unmarshall(item, { wrapNumbers: true }));
        const size = Buffer.byteLength(JSON.stringify(doc)) + 1;
        if (bytes + size > MAX_BYTES && documents.length) { cutBytes = true; break; }
        bytes += size;
        documents.push(doc);
      }
      token = answer.NextToken || undefined;
    } while (token && !cutBytes && documents.length < rows && pages < MAX_PAGES);
    const elapsedMs = now() - started;

    const { columns, rows: cells } = tableOfItems(documents, [plan.key, plan.sort, table.partition?.name, table.sort?.name]);
    return {
      ...base,
      columns,
      rows: cells,
      documents,
      rowCount: documents.length,
      // A page cut for its size drops the rest of DynamoDB's page: no cursor to go on from there.
      truncated: cutBytes ? 'bytes' : token ? 'rows' : false,
      cursor: token && !cutBytes ? token : null,
      more: Boolean(token) || cutBytes,
      pages,
      limit: rows,
      elapsedMs,
      cost: costOf({ CapacityUnits: units }, { local: server.local, billing }),
    };
  });
}

module.exports = { MAX_PAGES, MAX_ROWS, conjuncts, lex, parsePartiql, plain, planOf, runDynamoConsole };
