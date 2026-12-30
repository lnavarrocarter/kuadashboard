'use strict';
/**
 * lib/mysql/ddlImpact.js
 * How a DDL statement will run on the server (#539): INSTANT (metadata only), INPLACE (no table
 * copy; with or without a rebuild) or COPY (the table is copied and writes wait), and the lock.
 *
 * MySQL has no dry run for ALTER TABLE, so this is an estimate from the online DDL tables of the
 * MySQL 8.0/8.4 and MariaDB manuals, the server version and the columns as they are now. When the
 * statement names ALGORITHM or LOCK, the server refuses it instead of doing something slower or
 * more blocking, and the impact is `enforced`.
 *
 *   { algorithm: 'instant'|'inplace'|'copy'|'unknown', rebuild, lock: 'none'|'shared'|'exclusive',
 *     enforced: { algorithm?, lock? } | null, operations: [{ text, algorithm, rebuild, lock }] }
 */

const { tokenize } = require('./readQuery');

const ORDER = ['instant', 'inplace', 'copy', 'unknown'];
const LOCKS = ['none', 'shared', 'exclusive'];
const worst = (list, values) => values.reduce((a, b) => (list.indexOf(b) > list.indexOf(a) ? b : a), list[0]);

const isWord = (token, ...words) => token?.type === 'word' && words.includes(token.upper);
const isPunct = (token, value) => token?.type === 'punct' && token.value === value;
const nameOf = token => (token?.type === 'identifier' ? token.value.slice(1, -1).replace(/``/g, '`') : token?.value);

/** "8.4.3" or "11.4.2-MariaDB" → [major, minor, patch]. */
function versionOf(version) {
  return String(version || '').split(/[.-]/).slice(0, 3).map(part => Number.parseInt(part, 10) || 0);
}
const atLeast = (version, wanted) => {
  for (let index = 0; index < 3; index++) {
    if (version[index] !== wanted[index]) return version[index] > wanted[index];
  }
  return true;
};

function splitTop(tokens, from) {
  const pieces = [];
  let depth = 0;
  let start = from;
  for (let index = from; index < tokens.length; index++) {
    if (isPunct(tokens[index], '(')) depth++;
    else if (isPunct(tokens[index], ')')) depth--;
    else if (depth === 0 && isPunct(tokens[index], ',')) { pieces.push(tokens.slice(start, index)); start = index + 1; }
  }
  if (start < tokens.length) pieces.push(tokens.slice(start));
  return pieces;
}

/** The type written in a column definition, lower case without spaces: varchar(80), int unsigned. */
function typeText(sql, tokens) {
  const stop = tokens.findIndex((token, index) => index > 0 && isWord(token, 'NOT', 'NULL', 'DEFAULT', 'COMMENT', 'AFTER', 'FIRST', 'AUTO_INCREMENT', 'PRIMARY', 'UNIQUE', 'KEY', 'GENERATED', 'AS', 'COLLATE', 'CHARACTER', 'CHARSET', 'CHECK', 'REFERENCES', 'VISIBLE', 'INVISIBLE', 'ON'));
  const end = stop < 0 ? tokens.length : stop;
  return end ? typeKey(sql.slice(tokens[0].start, tokens[end - 1].end)) : '';
}

/** A type to compare: no spaces, lower case outside quotes ('a' and 'A' stay different ENUM values). */
function typeKey(text) {
  return String(text || '').split(/('(?:[^'\\]|\\.|'')*')/).map((part, index) => (index % 2 ? part : part.replace(/\s+/g, '').toLowerCase())).join('');
}

function op(algorithm, { rebuild = false, lock = 'none' } = {}) {
  return { algorithm, rebuild, lock };
}

/**
 * @param sql      a statement parseWriteStatement accepted as DDL
 * @param server   { engine: 'mysql'|'mariadb', version }
 * @param tableEngine  the table's storage engine, for ANALYZE and OPTIMIZE
 * @param columns  the table's columns now: [{ name, type (COLUMN_TYPE), nullable, octets }]
 */
function ddlImpact(sql, { server = {}, columns = [], tableEngine = 'InnoDB' } = {}) {
  const tokens = tokenize(sql).filter(token => !isPunct(token, ';'));
  const version = versionOf(server.version);
  const mariadb = server.engine === 'mariadb';
  const column = name => columns.find(item => String(item.name).toLowerCase() === String(name).toLowerCase());
  const enforced = {};
  const operations = [];
  const add = (piece, impact) => operations.push({ text: sql.slice(piece[0].start, piece[piece.length - 1].end).slice(0, 200), ...impact });

  const first = tokens[0];
  const innodb = String(tableEngine).toLowerCase() === 'innodb';
  if (isWord(first, 'ANALYZE')) return summary([{ text: 'ANALYZE TABLE', ...op('inplace', { lock: innodb ? 'none' : 'shared' }) }], null);
  // InnoDB rebuilds the table online (a FULLTEXT index makes it a copy); others lock it meanwhile.
  if (isWord(first, 'OPTIMIZE')) return summary([{ text: 'OPTIMIZE TABLE', ...(innodb ? op('inplace', { rebuild: true }) : op('copy', { rebuild: true, lock: 'exclusive' })) }], null);
  if (isWord(first, 'CREATE') && isWord(tokens[1], 'TABLE')) return summary([{ text: 'CREATE TABLE', ...op('instant') }], null);
  if (isWord(first, 'CREATE')) {
    const special = isWord(tokens[1], 'FULLTEXT', 'SPATIAL');
    const options = tokens.slice(tokens.findIndex(token => isWord(token, 'ON')));
    readOptions(options, enforced);
    return summary([{ text: 'CREATE INDEX', ...op('inplace', { lock: special ? 'shared' : 'none' }) }], enforced);
  }
  if (isWord(first, 'DROP') && isWord(tokens[1], 'INDEX')) {
    readOptions(tokens, enforced);
    return summary([{ text: 'DROP INDEX', ...op('inplace') }], enforced);
  }
  if (!isWord(first, 'ALTER') || !isWord(tokens[1], 'TABLE')) return summary([], null);

  // ALTER TABLE schema.table <operation>, <operation>, …
  const start = isPunct(tokens[3], '.') ? 5 : 3;
  const pieces = splitTop(tokens, start);
  const addsPrimary = pieces.some(piece => isWord(piece[0], 'ADD') && piece.some((token, index) => isWord(token, 'PRIMARY') && isWord(piece[index + 1], 'KEY')));
  for (const piece of pieces) {
    const [a, b, c] = piece;
    if (isWord(a, 'ALGORITHM', 'LOCK')) { readOptions(piece, enforced); continue; }
    if (isWord(a, 'ADD')) {
      const rest = isWord(b, 'CONSTRAINT') ? piece.slice(isWord(c, 'FOREIGN', 'CHECK', 'PRIMARY', 'UNIQUE') ? 2 : 3) : piece.slice(1);
      const head = rest[0];
      if (isWord(head, 'PRIMARY')) add(piece, op('inplace', { rebuild: true }));
      else if (isWord(head, 'FOREIGN')) add(piece, op('copy', { lock: 'shared' })); // INPLACE needs foreign_key_checks off.
      else if (isWord(head, 'CHECK')) add(piece, op('copy', { lock: 'shared' }));
      else if (isWord(head, 'FULLTEXT', 'SPATIAL')) add(piece, op('inplace', { rebuild: true, lock: 'shared' }));
      else if (isWord(head, 'INDEX', 'KEY', 'UNIQUE')) add(piece, op('inplace'));
      else if (isWord(head, 'PARTITION')) add(piece, op('unknown'));
      else {
        // ADD [COLUMN] definition, or ADD COLUMN (a, b).
        const definition = isWord(head, 'COLUMN') ? rest.slice(1) : rest;
        const generatedStored = definition.some(token => isWord(token, 'STORED', 'PERSISTENT'));
        const autoIncrement = definition.some(token => isWord(token, 'AUTO_INCREMENT'));
        const positioned = definition.some(token => isWord(token, 'FIRST', 'AFTER'));
        const indexed = definition.some(token => isWord(token, 'UNIQUE', 'PRIMARY', 'KEY', 'REFERENCES'));
        if (generatedStored || autoIncrement) add(piece, op('copy', { lock: 'shared' }));
        else if (indexed) add(piece, op('inplace', { rebuild: true }));
        else if (mariadb ? atLeast(version, [10, 3, 2]) && (!positioned || atLeast(version, [10, 4, 0])) : atLeast(version, positioned ? [8, 0, 29] : [8, 0, 12])) add(piece, op('instant'));
        else add(piece, op('inplace', { rebuild: true }));
      }
      continue;
    }
    if (isWord(a, 'DROP')) {
      if (isWord(b, 'PRIMARY')) add(piece, addsPrimary ? op('inplace', { rebuild: true }) : op('copy', { lock: 'shared' }));
      else if (isWord(b, 'INDEX', 'KEY', 'FOREIGN', 'CONSTRAINT', 'CHECK')) add(piece, op('inplace'));
      else if (mariadb ? atLeast(version, [10, 4, 0]) : atLeast(version, [8, 0, 29])) add(piece, op('instant'));
      else add(piece, op('inplace', { rebuild: true }));
      continue;
    }
    if (isWord(a, 'ALTER')) {
      // ALTER [COLUMN] c SET/DROP DEFAULT, SET VISIBLE/INVISIBLE; ALTER INDEX i VISIBLE/INVISIBLE.
      const tail = piece.slice(isWord(b, 'COLUMN', 'INDEX') ? 3 : 2);
      if (isWord(tail[0], 'SET', 'DROP', 'VISIBLE', 'INVISIBLE')) add(piece, op('instant'));
      else add(piece, op('unknown'));
      continue;
    }
    if (isWord(a, 'MODIFY', 'CHANGE')) {
      const nameAt = isWord(b, 'COLUMN') ? 2 : 1;
      const oldName = nameOf(piece[nameAt]);
      const definition = piece.slice(nameAt + (isWord(a, 'CHANGE') ? 2 : 1));
      add(piece, modifyImpact(sql, column(oldName), definition));
      continue;
    }
    if (isWord(a, 'AUTO_INCREMENT', 'COMMENT', 'STATS_PERSISTENT', 'STATS_AUTO_RECALC', 'STATS_SAMPLE_PAGES')) { add(piece, op('inplace')); continue; }
    if (isWord(a, 'ENGINE', 'FORCE', 'ROW_FORMAT', 'KEY_BLOCK_SIZE')) { add(piece, op('inplace', { rebuild: true })); continue; }
    if (isWord(a, 'CHARACTER', 'CHARSET', 'DEFAULT', 'COLLATE')) { add(piece, op('inplace')); continue; }
    if (isWord(a, 'CONVERT', 'ORDER')) { add(piece, op('copy', { lock: 'shared' })); continue; }
    add(piece, op('unknown'));
  }
  return summary(operations, enforced);
}

/** MODIFY/CHANGE: same type is a metadata change; a longer VARCHAR keeps its length bytes. */
function modifyImpact(sql, current, definition) {
  if (!current) return op('unknown');
  // A character set, collation, AUTO_INCREMENT or stored expression copies the table; a key builds an
  // index; a new position rebuilds it. Only a bare type, NULL/NOT NULL, DEFAULT or COMMENT is lighter.
  if (definition.some(token => isWord(token, 'CHARACTER', 'CHARSET', 'COLLATE', 'AUTO_INCREMENT', 'STORED', 'PERSISTENT', 'VIRTUAL', 'GENERATED', 'AS', 'REFERENCES', 'CHECK'))) return op('copy', { lock: 'shared' });
  if (definition.some(token => isWord(token, 'UNIQUE', 'PRIMARY', 'KEY'))) return op('inplace', { rebuild: true });
  if (definition.some(token => isWord(token, 'FIRST', 'AFTER'))) return op('inplace', { rebuild: true });
  const wanted = typeText(sql, definition);
  const now = typeKey(current.type);
  const nullable = !definition.some((token, index) => isWord(token, 'NOT') && isWord(definition[index + 1], 'NULL'));
  if (wanted === now) return nullable === Boolean(current.nullable) ? op('instant') : op('inplace', { rebuild: true });
  const oldVarchar = /^varchar\((\d+)\)$/.exec(now);
  const newVarchar = /^varchar\((\d+)\)$/.exec(wanted);
  if (oldVarchar && newVarchar && Number(newVarchar[1]) >= Number(oldVarchar[1]) && current.octets) {
    const perChar = Number(current.octets) / Number(oldVarchar[1]);
    const lengthBytes = octets => (octets > 255 ? 2 : 1);
    if (lengthBytes(Number(current.octets)) === lengthBytes(Number(newVarchar[1]) * perChar)) return op('inplace', { rebuild: nullable !== Boolean(current.nullable) });
  }
  const oldEnum = /^(enum|set)\((.*)\)$/.exec(now);
  const newEnum = /^(enum|set)\((.*)\)$/.exec(wanted);
  if (oldEnum && newEnum && oldEnum[1] === newEnum[1] && newEnum[2].startsWith(`${oldEnum[2]},`)) return op('instant');
  return op('copy', { lock: 'shared' });
}

function readOptions(tokens, enforced) {
  tokens.forEach((token, index) => {
    if (!isWord(token, 'ALGORITHM', 'LOCK')) return;
    const value = isPunct(tokens[index + 1], '=') ? tokens[index + 2] : tokens[index + 1];
    if (value?.type === 'word') enforced[token.upper.toLowerCase()] = value.upper.toLowerCase();
  });
}

function summary(operations, enforced) {
  let algorithm = operations.length ? worst(ORDER, operations.map(item => item.algorithm)) : 'unknown';
  let lock = operations.length ? worst(LOCKS, operations.map(item => item.lock)) : 'exclusive';
  let rebuild = operations.some(item => item.rebuild);
  const named = enforced && Object.keys(enforced).length ? { ...enforced } : null;
  // What the statement names is what MySQL does, or it refuses the statement: never less than that.
  if (named?.algorithm && ORDER.includes(named.algorithm)) {
    if (named.algorithm === 'copy') rebuild = true;
    algorithm = named.algorithm;
  } else if (named?.algorithm && named.algorithm !== 'default') algorithm = 'unknown';
  const lockOf = { none: 'none', shared: 'shared', exclusive: 'exclusive' };
  if (named?.lock && lockOf[named.lock]) lock = lockOf[named.lock];
  if (algorithm === 'copy' && lock === 'none' && !named?.lock) lock = 'shared';
  return { algorithm, rebuild, lock, enforced: named, operations };
}

module.exports = { ddlImpact };
