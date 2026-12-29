/**
 * The Firestore editor's text (#626): chained reads in the style of the SDKs,
 *   collection("orders").where("status", "==", "open").orderBy("created", "desc").limit(50)
 * The text is JavaScript-like, so statements split and format as MongoDB's do (mongoText); this
 * module adds the highlighting of Firestore's methods and the completion context.
 */
import * as mongoText from './mongoText'

export const ROOTS = ['collection', 'collectionGroup', 'doc']
export const METHODS = ['where', 'orderBy', 'limit', 'select', 'count', 'get', 'doc', 'collection']
export const OPERATORS = ['==', '!=', '<', '<=', '>', '>=', 'in', 'not-in', 'array-contains', 'array-contains-any']
const METHOD_SET = new Set([...ROOTS, ...METHODS])
const LITERALS = new Set(['true', 'false', 'null', 'db'])

// A new line that starts a read starts a new statement, as with MongoDB's db.
const STARTERS = ['db', 'collection', 'collectionGroup', 'doc']
export const splitStatements = text => mongoText.splitStatements(text, STARTERS)
export const statementAt = (text, position) => mongoText.statementAt(text, position, STARTERS)
/** Each read formatted as MongoDB's are; a long chain puts each call on its own line. */
export function formatFirestore(text) {
  return splitStatements(text).map(statement => {
    const flat = mongoText.formatMongo(statement.text)
    if (flat.includes('\n') || flat.length <= 60) return flat
    let out = ''
    let depth = 0
    for (const token of mongoText.lex(flat)) {
      if (token.type === 'punct' && '([{'.includes(token.text)) depth++
      else if (token.type === 'punct' && ')]}'.includes(token.text)) depth = Math.max(0, depth - 1)
      out += token.type === 'punct' && token.text === '.' && depth === 0 && /\)$/.test(out) ? '\n  .' : token.text
    }
    return out
  }).join('\n\n')
}

const escapeHtml = value => String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** HTML for the highlight layer under the textarea. */
export function highlight(text) {
  const tokens = mongoText.lex(text)
  return tokens.map((token, index) => {
    const body = escapeHtml(token.text)
    if (token.type === 'string') return OPERATORS.includes(token.text.slice(1, -1)) ? `<span class="sx-kw">${body}</span>` : `<span class="sx-str">${body}</span>`
    if (token.type === 'number') return `<span class="sx-num">${body}</span>`
    if (token.type === 'comment') return `<span class="sx-com">${body}</span>`
    if (token.type === 'word' && (LITERALS.has(token.text) || (METHOD_SET.has(token.text) && (tokens[index + 1]?.text === '(' || tokens[index - 1]?.text === '.')))) return `<span class="sx-kw">${body}</span>`
    return body
  }).join('') + '\n'
}

/**
 * Where the cursor is, for completion:
 *   'root'        at the start of a read: collection, collectionGroup, doc
 *   'method'      after "…).": where, orderBy, limit…
 *   'collection'  inside the quotes of collection("…") or collectionGroup("…")
 *   'field'       inside the field quotes of where("…"), orderBy("…") or select("…", "…")
 *   'operator'    inside the operator quotes of where("field", "…")
 *   null          anywhere else (a value)
 * collection is the last collection the read names before the cursor (its id, not its path).
 */
export function completionContext(text, position) {
  const statement = statementAt(text, position)
  const from = statement && position >= statement.start ? statement.start : 0
  const before = text.slice(from, position).replace(/\/\/[^\n]*\n|\/\*[\s\S]*?\*\//g, ' ')
  const named = [...before.matchAll(/(?:collection|collectionGroup)\(\s*["']([^"']+)["']\s*\)/g)].map(match => match[1].split('/').pop())
  const collection = named.length ? named[named.length - 1] : null
  const tests = [
    ['collection', /(?:collection|collectionGroup)\(\s*["']([^"']*)$/],
    ['operator', /where\(\s*["'][^"']*["']\s*,\s*["']([^"'\s]*)$/],
    ['field', /(?:where|orderBy)\(\s*["']([^"']*)$/],
    ['field', /select\((?:\s*["'][^"']*["']\s*,)*\s*["']([^"']*)$/],
    ['method', /\)\s*\.\s*([\w$]*)$/],
    ['root', /^\s*(?:db\s*\.\s*)?([\w$]*)$/],
  ]
  for (const [where, pattern] of tests) {
    const match = pattern.exec(before)
    if (match) return { where, prefix: match[1], start: position - match[1].length, collection }
  }
  return { where: null, prefix: '', start: position, collection }
}

/** What completing a method inserts: the call opened, or closed when it takes nothing. */
export function methodText(name) {
  return ['count', 'get'].includes(name) ? `${name}()` : `${name}("`
}

/** A starting read of a collection, as the workspace's table menu opens it. */
export function collectionQuery(name) {
  return `collection("${String(name).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}")\n  .limit(20)`
}

/** The most a read could cost before it runs: one read per document, a count one per 1,000 entries. */
export function estimateOf(statementText, rows) {
  const body = String(statementText || '')
  if (/\.\s*count\s*\(\s*\)/.test(body)) return { kind: 'count' }
  if (/^\s*(?:db\s*\.\s*)?doc\s*\(/.test(body) && !/\.\s*collection\s*\(/.test(body)) return { kind: 'reads', reads: 1 }
  const chained = /\.\s*limit\s*\(\s*(\d+)\s*\)/.exec(body)
  return { kind: 'reads', reads: Math.max(1, Math.min(rows, chained ? Number(chained[1]) : rows)) }
}
