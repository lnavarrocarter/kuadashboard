'use strict';
/**
 * lib/databases/rows.js
 * The rows of one table for the person's data viewer (#557): MySQL, MariaDB, PostgreSQL and SQLite (#549).
 *
 * KUA writes the SELECT itself: schema, table and column names must be ones the catalog listed
 * (the structure readers' answer for that schema) and are quoted for the engine; every value a
 * filter carries is a bound parameter. The statement runs in the read-only session of the engine's
 * client, with its time limit. Only the person reads rows this way (routes/mysql.js checks the
 * desktop app and refuses agents); agents stay held to their connection's level.
 */

const PAGE_SIZES = Object.freeze([50, 100, 200, 500]);
const DEFAULT_PAGE = 100;
const MAX_OFFSET = 1000000;
const MAX_FILTERS = 10;
const MAX_FILTER_CHARS = 1000;
const MAX_CELL_CHARS = 2000;
const MAX_BINARY_BYTES = 32;
const OPERATORS = Object.freeze(['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'isNull', 'notNull']);
const COMPARISON = { eq: '=', ne: '<>', lt: '<', lte: '<=', gt: '>', gte: '>=' };

const refuse = message => Object.assign(new Error(message), { kind: 'invalid_request' });

const DIALECTS = {
  mysql: {
    quote: name => `\`${String(name).replace(/`/g, '``')}\``,
    param: () => '?',
    // CAST to CHAR so a number or a date column can be searched as text too.
    text: column => `CAST(${column} AS CHAR)`,
    like: 'LIKE',
    queryOptions: { withFields: true, rowsAsArray: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true },
  },
  postgres: {
    quote: name => `"${String(name).replace(/"/g, '""')}"`,
    param: index => `$${index}`,
    text: column => `${column}::text`,
    like: 'ILIKE',
    queryOptions: { withFields: true, rowsAsArray: true, rawText: true },
  },
  // SQLite (#549): LIKE has no escape character unless the statement names one.
  sqlite: {
    quote: name => `"${String(name).replace(/"/g, '""')}"`,
    param: () => '?',
    text: column => `CAST(${column} AS TEXT)`,
    like: 'LIKE',
    escape: " ESCAPE '\\'",
    queryOptions: { withFields: true, rowsAsArray: true },
  },
};
// SQL Server (#627): pages with OFFSET … FETCH, which needs an ORDER BY.
DIALECTS.mssql = {
  quote: name => `[${String(name).replace(/]/g, ']]')}]`,
  param: index => `@p${index}`,
  text: column => `CAST(${column} AS nvarchar(max))`,
  like: 'LIKE',
  escape: " ESCAPE '\\'",
  queryOptions: { withFields: true, rowsAsArray: true },
  page: (limit, offset, ordered) => `${ordered ? '' : ' ORDER BY (SELECT NULL)'} OFFSET ${offset} ROWS FETCH NEXT ${limit} ROWS ONLY`,
};
const dialectOf = engine => DIALECTS[engine] || DIALECTS.mysql;

const escapeLike = value => String(value).replace(/[\\%_]/g, match => `\\${match}`);

/**
 * The SELECT for a page: { sql, params, limit, offset, columns, orderBy }.
 * table = { schema, name, columns: [{ name, type }], primaryKey: [names] } from the catalog.
 */
function buildRowsQuery(engine, table, request = {}) {
  const dialect = dialectOf(engine);
  const known = new Map((table.columns || []).map(column => [column.name, column]));
  if (!known.size) throw Object.assign(new Error(`Table ${table.schema}.${table.name} has no columns KUA can read`), { kind: 'not_found' });
  const limit = PAGE_SIZES.includes(Number(request.limit)) ? Number(request.limit) : DEFAULT_PAGE;
  const offset = Number.isInteger(Number(request.offset)) && Number(request.offset) > 0 ? Number(request.offset) : 0;
  if (offset > MAX_OFFSET) throw refuse(`The viewer pages up to row ${MAX_OFFSET}; add a filter to reach further rows`);

  const column = name => {
    if (!known.has(name)) throw refuse(`Unknown column ${String(name).slice(0, 64)}`);
    return dialect.quote(name);
  };
  const params = [];
  const bind = value => { params.push(value); return dialect.param(params.length); };

  const filters = Array.isArray(request.filters) ? request.filters : [];
  if (filters.length > MAX_FILTERS) throw refuse(`At most ${MAX_FILTERS} filters`);
  const where = filters.map(filter => {
    const op = String(filter?.op || '');
    if (!OPERATORS.includes(op)) throw refuse(`Unknown filter ${op.slice(0, 20)}`);
    const target = column(filter.column);
    if (op === 'isNull') return `${target} IS NULL`;
    if (op === 'notNull') return `${target} IS NOT NULL`;
    if (filter.value === undefined || filter.value === null || typeof filter.value === 'object') throw refuse(`The ${op} filter needs a value`);
    const value = String(filter.value);
    if (value.length > MAX_FILTER_CHARS) throw refuse(`A filter value has at most ${MAX_FILTER_CHARS} characters`);
    if (op === 'contains') return `${dialect.text(target)} ${dialect.like} ${bind(`%${escapeLike(value)}%`)}${dialect.escape || ''}`;
    if (op === 'startsWith') return `${dialect.text(target)} ${dialect.like} ${bind(`${escapeLike(value)}%`)}${dialect.escape || ''}`;
    return `${target} ${COMPARISON[op]} ${bind(value)}`;
  });

  // The chosen column first, then the primary key, so pages do not repeat or skip rows.
  const order = [];
  if (request.sort?.column) order.push({ name: request.sort.column, dir: request.sort.dir === 'desc' ? 'desc' : 'asc' });
  for (const name of table.primaryKey || []) if (!order.some(item => item.name === name)) order.push({ name, dir: 'asc' });
  const orderBy = order.map(item => `${column(item.name)} ${item.dir.toUpperCase()}`);

  const names = [...known.keys()];
  const sql = `SELECT ${names.map(name => dialect.quote(name)).join(', ')} FROM ${dialect.quote(table.schema)}.${dialect.quote(table.name)}`
    + (where.length ? ` WHERE ${where.join(' AND ')}` : '')
    + (orderBy.length ? ` ORDER BY ${orderBy.join(', ')}` : '')
    // One row more than the page tells whether there is a next page, without a COUNT(*).
    + (dialect.page ? dialect.page(limit + 1, offset, orderBy.length > 0) : ` LIMIT ${limit + 1} OFFSET ${offset}`);
  return { sql, params, limit, offset, columns: names, orderBy: order, options: dialect.queryOptions };
}

/** A cell as JSON: dates as ISO text, big numbers as text, binary as short hex, long text cut. */
function cell(value) {
  if (value === null || value === undefined) return { value: null };
  if (Buffer.isBuffer(value)) {
    const hex = value.subarray(0, MAX_BINARY_BYTES).toString('hex');
    return { value: `0x${hex}${value.length > MAX_BINARY_BYTES ? '…' : ''}`, binary: value.length };
  }
  if (typeof value === 'bigint') return { value: value.toString() };
  if (value instanceof Date) return { value: Number.isNaN(value.getTime()) ? String(value) : value.toISOString() };
  if (typeof value === 'object') value = JSON.stringify(value);
  if (typeof value === 'string' && value.length > MAX_CELL_CHARS) return { value: value.slice(0, MAX_CELL_CHARS), length: value.length };
  return { value };
}

/** Reads one page: { schema, table, columns, primaryKey, rows, truncatedCells, offset, limit, hasMore }. */
async function readRows(session, engine, table, request = {}) {
  const query = buildRowsQuery(engine, table, request);
  return session(async run => {
    const result = await run(query.sql, query.params, query.options);
    const rows = [];
    const truncatedCells = [];
    const binaryCells = [];
    for (const [rowIndex, raw] of (result.rows || []).slice(0, query.limit).entries()) {
      const values = Array.isArray(raw) ? raw : query.columns.map(name => raw[name]);
      rows.push(values.map((value, columnIndex) => {
        const shown = cell(value);
        if (shown.length) truncatedCells.push([rowIndex, columnIndex, shown.length]);
        if (shown.binary) binaryCells.push([rowIndex, columnIndex, shown.binary]);
        return shown.value;
      }));
    }
    const info = new Map((table.columns || []).map(column => [column.name, column]));
    return {
      schema: table.schema,
      table: table.name,
      columns: query.columns.map(name => ({
        name,
        type: info.get(name)?.type || null,
        primary: (table.primaryKey || []).includes(name),
        nullable: info.get(name)?.nullable !== false,
        ...(/generated/i.test(String(info.get(name)?.extra || '')) ? { generated: true } : {}),
        ...(/auto_increment|autoincrement|rowid|identity|serial/i.test(String(info.get(name)?.extra || '')) ? { auto: true } : {}),
      })),
      primaryKey: table.primaryKey || [],
      rows,
      truncatedCells,
      binaryCells,
      offset: query.offset,
      limit: query.limit,
      hasMore: (result.rows || []).length > query.limit,
      orderBy: query.orderBy,
    };
  });
}

const MAX_FULL_CHARS = 1024 * 1024;

/**
 * The whole value of one cell, named by the row's key, so a long text can be read and edited:
 * { value, length } up to 1 MB of text, or { binary: bytes } for binary values (shown, not edited).
 */
async function readCell(session, engine, table, { key, column } = {}) {
  const dialect = dialectOf(engine);
  if (!table.primaryKey?.length) throw refuse('A table without a key has no way to name one row');
  if (!table.columns.some(item => item.name === column)) throw refuse(`Unknown column ${String(column).slice(0, 64)}`);
  if (!key || typeof key !== 'object' || table.primaryKey.some(name => key[name] === undefined || key[name] === null || typeof key[name] === 'object')) {
    throw refuse(`Name the row by its key (${table.primaryKey.join(', ')})`);
  }
  const params = table.primaryKey.map(name => String(key[name]));
  const where = table.primaryKey.map((name, index) => `${dialect.quote(name)} = ${dialect.param(index + 1)}`).join(' AND ');
  const sql = `SELECT ${dialect.quote(column)} FROM ${dialect.quote(table.schema)}.${dialect.quote(table.name)} WHERE ${where}`;
  return session(async run => {
    const result = await run(sql, params, dialect.queryOptions);
    const rows = result.rows || [];
    if (rows.length !== 1) throw Object.assign(new Error('The row is no longer there: reload the table'), { kind: 'not_found' });
    let value = Array.isArray(rows[0]) ? rows[0][0] : rows[0][column];
    if (Buffer.isBuffer(value)) return { binary: value.length };
    if (value !== null && typeof value === 'object') value = JSON.stringify(value);
    if (value === null || value === undefined) return { value: null };
    value = String(value);
    if (value.length > MAX_FULL_CHARS) throw refuse(`The value has ${value.length} characters; KUA opens values up to 1 MB`);
    return { value, length: value.length };
  });
}

/** The table's columns and key from a structure reader's schema answer (readSchema). */
function tableFromSchema(described, tableName) {
  const columns = (described?.columns?.items || []).filter(column => column.table === tableName)
    .sort((a, b) => (a.position || 0) - (b.position || 0))
    .map(column => ({ name: column.name, type: column.type, ...(column.nullable === false ? { nullable: false } : {}), ...(column.extra ? { extra: column.extra } : {}) }));
  if (!columns.length) throw Object.assign(new Error(`Table ${described?.schema}.${String(tableName).slice(0, 64)} was not found`), { kind: 'not_found' });
  const indexes = (described?.indexes?.items || []).filter(index => index.table === tableName);
  const primary = indexes.find(index => index.primary);
  // Without a primary key, a unique index on columns that are all plain names orders the pages.
  const unique = indexes.find(index => index.unique && (index.columns || []).every(name => columns.some(column => column.name === name)));
  return { schema: described.schema, name: tableName, columns, primaryKey: (primary || unique)?.columns || [], keyKind: primary ? 'primary' : unique ? 'unique' : null };
}

module.exports = { DEFAULT_PAGE, MAX_CELL_CHARS, MAX_OFFSET, OPERATORS, PAGE_SIZES, buildRowsQuery, cell, readCell, readRows, tableFromSchema };
