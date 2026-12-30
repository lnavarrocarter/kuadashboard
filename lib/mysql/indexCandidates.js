'use strict';
/**
 * lib/mysql/indexCandidates.js
 * An index for a normalized statement that scans its table (#541, stage 3). Deliberately narrow:
 * one table, a WHERE of plain comparisons joined by AND, and columns that exist and can be
 * indexed. Equality columns first, then one range column. A join, OR, subquery or function gets
 * no suggestion rather than a guess. Statement texts come from performance_schema: every
 * literal is already a "?".
 */

const MAX_EQUALITY = 3;
const NAME = '(?:`(?:[^`]|``)+`|[A-Za-z_$][\\w$]*)';
const TABLE = `(${NAME})(?:\\s*\\.\\s*(${NAME}))?`;
const FORMS = [
  new RegExp(`^SELECT\\s.*?\\sFROM\\s+${TABLE}(?:\\s+(?:AS\\s+)?(?!WHERE\\b)${NAME})?\\s+WHERE\\s+(.+)$`, 'is'),
  new RegExp(`^DELETE\\s+FROM\\s+${TABLE}\\s+WHERE\\s+(.+)$`, 'is'),
  new RegExp(`^UPDATE\\s+${TABLE}\\s+SET\\s+.*?\\sWHERE\\s+(.+)$`, 'is'),
];
const CONDITION = new RegExp(`^(?:${NAME}\\s*\\.\\s*){0,2}(${NAME})\\s*(=|<=|>=|<|>|IN\\s*\\(|BETWEEN\\b)\\s*(.*)$`, 'is');
// What the right side of a comparison may be: only placeholders, never a column or a function.
const PLACEHOLDERS = /^[?\s.,()+\-/*]*$/;
const NOT_INDEXABLE = /^(?:tiny|medium|long)?(?:text|blob)$|^json$|^geometry$|^vector$/i;

const bare = name => (name.startsWith('`') ? name.slice(1, -1).replace(/``/g, '`') : name);
const quote = name => `\`${String(name).replace(/`/g, '``')}\``;

/** { schema, table, equality: [names], range: name|null } of a statement, or null. */
function readConditions(text, defaultSchema) {
  const sql = String(text || '').trim();
  if (/\b(?:JOIN|UNION|OR|XOR|EXISTS|NOT)\b|\(\s*SELECT\b|\|\||\.\.\.$/i.test(sql.replace(/`(?:[^`]|``)*`/g, '``').replace(/\(\s*\.\.\.\s*\)/g, '()'))) return null;
  for (const form of FORMS) {
    const match = form.exec(sql);
    if (!match) continue;
    const [, first, second, rest] = match;
    const schema = second ? bare(first) : defaultSchema;
    if (!schema) return null;
    const where = rest.split(/\s+(?:GROUP\s+BY|ORDER\s+BY|HAVING|LIMIT|FOR\s+UPDATE|FOR\s+SHARE|LOCK\s+IN)\b/i)[0].replace(/\bBETWEEN\s+\?\s+AND\s+\?/gi, 'BETWEEN ?');
    const equality = [];
    let range = null;
    for (const piece of where.split(/\s+AND\s+/i)) {
      const condition = CONDITION.exec(piece.replace(/^[\s(]+/, '').trim());
      if (!condition || !PLACEHOLDERS.test(condition[3])) continue;
      const column = bare(condition[1]);
      if (condition[2] === '=' || /^IN/i.test(condition[2])) { if (!equality.includes(column)) equality.push(column); } else range ||= column;
    }
    if (!equality.length && !range) return null;
    return { schema, table: bare(second || first), equality, range };
  }
  return null;
}

/** The table a statement reads or writes first, for ANALYZE TABLE. */
function firstTable(text, defaultSchema) {
  const match = new RegExp(`(?:\\bFROM|^UPDATE|\\bINTO)\\s+${TABLE}`, 'i').exec(String(text || ''));
  if (!match) return null;
  const schema = match[2] ? bare(match[1]) : defaultSchema;
  return schema ? { schema, table: bare(match[2] || match[1]) } : null;
}

/**
 * CREATE INDEX statements for digests that scan.
 * @param digests  [{ schema, text }]
 * @param columns  [{ schemaName, tableName, columnName, dataType }] of their tables
 * @param indexes  groupIndexes(...)
 */
function suggestIndexes(digests, { columns = [], indexes = [] }) {
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const statements = [];
  for (const digest of digests) {
    const found = readConditions(digest.text, digest.schema);
    if (!found) continue;
    const own = columns.filter(column => same(column.schemaName, found.schema) && same(column.tableName, found.table));
    const usable = name => own.find(column => same(column.columnName, name) && !NOT_INDEXABLE.test(column.dataType))?.columnName;
    const keys = found.equality.map(usable).filter(Boolean).slice(0, MAX_EQUALITY);
    const range = found.range && usable(found.range);
    if (range && !keys.includes(range)) keys.push(range);
    if (!keys.length) continue;
    const table = indexes.filter(index => same(index.schema, found.schema) && same(index.table, found.table));
    // An index that already starts with these columns exists: the scan has another cause.
    if (table.some(index => keys.every((key, at) => index.columns[at] && same(index.columns[at], key)))) continue;
    const base = `idx_${keys.join('_')}`.replace(/[^\w$]/g, '_').slice(0, 58);
    let name = base;
    for (let copy = 2; table.some(index => same(index.name, name)); copy++) name = `${base}_${copy}`;
    const { schemaName, tableName } = own[0];
    const sql = `CREATE INDEX ${quote(name)} ON ${quote(schemaName)}.${quote(tableName)} (${keys.map(quote).join(', ')}) ALGORITHM=INPLACE LOCK=NONE`;
    if (!statements.includes(sql)) statements.push(sql);
  }
  return statements;
}

module.exports = { firstTable, readConditions, suggestIndexes };
