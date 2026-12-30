'use strict';
/**
 * lib/databases/documentValues.js
 * What the person's document viewer shares between DynamoDB and Firestore: how a filter typed in a
 * text box becomes a value, and the columns of a page of documents.
 *
 *   literalOf('5') → 5          literalOf('"5"') → '5'         literalOf('open') → 'open'
 *   literalOf('{"$timestamp": "2026-12-01T00:00:00Z"}') → that object
 */

const MAX_COLUMNS = 200;
const MAX_FILTERS = 10;
const MAX_VALUE = 4096;

const refuse = (message, kind = 'invalid_query') => Object.assign(new Error(message), { kind, safe: true });

/** JSON when the text is JSON, the text itself otherwise. */
function literalOf(text) {
  const trimmed = text.trim();
  try { return JSON.parse(trimmed); } catch { return text; }
}

/** The filters of a request as [{ field, op, value }], with value the text the person typed. */
function filtersOf(filters, ops, valueless) {
  if (filters === undefined || filters === null) return [];
  if (!Array.isArray(filters)) throw refuse('filters is a list', 'invalid_request');
  if (filters.length > MAX_FILTERS) throw refuse(`At most ${MAX_FILTERS} filters`, 'invalid_request');
  return filters.map(filter => {
    const { field, op, value } = filter || {};
    if (typeof field !== 'string' || !field.trim() || field.length > 1500) throw refuse('A filter names a field', 'invalid_request');
    if (!ops.includes(op)) throw refuse(`${String(op).slice(0, 20)} is not a filter of this engine`, 'invalid_request');
    if (valueless.includes(op)) return { field, op };
    if (typeof value !== 'string' || value.length > MAX_VALUE) throw refuse(`A filter value is text of at most ${MAX_VALUE} characters`, 'invalid_request');
    return { field, op, value };
  });
}

function rowsLimit(value, { standard = 50, max = 500 } = {}) {
  if (value === undefined || value === null) return standard;
  const limit = Number(value);
  if (!Number.isInteger(limit) || limit < 1) throw refuse('limit is a whole number from 1', 'invalid_request');
  return Math.min(limit, max);
}

function typeOf(value) {
  if (value === null || value === undefined) return 'null';
  if (Array.isArray(value)) return 'list';
  if (typeof value === 'object') {
    const [first, ...others] = Object.keys(value);
    return first?.startsWith('$') && !others.length ? first.slice(1) : 'map';
  }
  return typeof value === 'string' ? 'text' : typeof value;
}

/** The union of the documents' top-level fields, the keys first, each with the types seen. */
function columnsOf(documents, keys = []) {
  const types = new Map(keys.map(name => [name, new Set()]));
  let truncated = false;
  for (const { fields } of documents) {
    for (const [name, value] of Object.entries(fields)) {
      if (!types.has(name)) {
        if (types.size >= MAX_COLUMNS) { truncated = true; continue; }
        types.set(name, new Set());
      }
      if (value !== null) types.get(name).add(typeOf(value));
    }
  }
  return { columns: [...types].map(([name, seen]) => ({ name, type: [...seen].join(' | ') || null, key: keys.includes(name) })), truncated };
}

module.exports = { columnsOf, filtersOf, literalOf, refuse, rowsLimit };
