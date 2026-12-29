// mongosh text for the person's query editor on MongoDB (#623): statements, highlighting,
// formatting and what to complete. A light lexer that knows strings, regular expressions and
// comments; lib/mongo/console.js parses each statement on the server and decides what runs.

export const COLLECTION_METHODS = ['find', 'findOne', 'aggregate', 'countDocuments', 'estimatedDocumentCount', 'distinct']
export const CURSOR_METHODS = ['sort', 'limit', 'skip', 'projection', 'hint', 'collation', 'explain', 'count', 'toArray']
export const DB_METHODS = ['getCollection', 'getCollectionNames', 'stats']
export const CONSTRUCTORS = ['ObjectId', 'ISODate', 'NumberLong', 'NumberInt', 'NumberDecimal', 'UUID', 'Timestamp', 'BinData', 'MinKey', 'MaxKey']
export const OPERATORS = [
  // Query
  '$eq', '$ne', '$gt', '$gte', '$lt', '$lte', '$in', '$nin', '$and', '$or', '$nor', '$not', '$exists', '$type', '$regex', '$options',
  '$elemMatch', '$size', '$all', '$expr', '$text', '$search', '$mod', '$near', '$geoWithin',
  // Stages
  '$match', '$project', '$addFields', '$set', '$unset', '$sort', '$limit', '$skip', '$group', '$count', '$unwind', '$sortByCount',
  '$bucket', '$bucketAuto', '$sample', '$replaceRoot', '$replaceWith', '$facet', '$lookup', '$graphLookup', '$unionWith',
  '$setWindowFields', '$densify', '$fill', '$geoNear', '$collStats', '$indexStats',
  // Accumulators and expressions
  '$sum', '$avg', '$min', '$max', '$first', '$last', '$push', '$addToSet', '$cond', '$ifNull', '$concat', '$toLower', '$toUpper',
  '$dateToString', '$year', '$month', '$dayOfMonth', '$size', '$arrayElemAt', '$filter', '$map', '$toString', '$toObjectId',
]
const KEYWORD_SET = new Set(['db', 'use', 'show', 'new', 'true', 'false', 'null'])
const METHOD_SET = new Set([...COLLECTION_METHODS, ...CURSOR_METHODS, ...DB_METHODS])
const CONSTRUCTOR_SET = new Set([...CONSTRUCTORS, 'Date', 'RegExp'])

export const SNIPPETS = [
  { label: 'find', detail: 'db.collection.find({}).limit(100)', body: 'db.${collection}.find({  })\n  .limit(100)' },
  { label: 'findw', detail: 'find with filter, projection and sort', body: 'db.${collection}.find(\n  { ${field}: \'\' },\n  { _id: 1, ${field}: 1 }\n).sort({ _id: -1 }).limit(50)' },
  { label: 'agg', detail: 'aggregate: group and count', body: 'db.${collection}.aggregate([\n  { $match: {} },\n  { $group: { _id: \'$${field}\', n: { $sum: 1 } } },\n  { $sort: { n: -1 } },\n  { $limit: 50 }\n])' },
  { label: 'lookup', detail: 'aggregate with $lookup', body: 'db.${collection}.aggregate([\n  { $lookup: { from: \'${other}\', localField: \'${field}\', foreignField: \'_id\', as: \'joined\' } },\n  { $limit: 20 }\n])' },
  { label: 'count', detail: 'countDocuments', body: 'db.${collection}.countDocuments({  })' },
  { label: 'distinct', detail: 'distinct values of a field', body: 'db.${collection}.distinct(\'${field}\')' },
]

const escapeHtml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
// After these a "/" opens a regular expression.
const BEFORE_VALUE = new Set(['(', '[', '{', ',', ':'])

/** Lexes mongosh text into tokens: word, string, regex, number, comment, punct, space. */
export function lex(text) {
  const tokens = []
  let i = 0
  const push = (type, start) => tokens.push({ type, start, end: i, text: text.slice(start, i) })
  const lastSolid = () => { for (let k = tokens.length - 1; k >= 0; k--) if (tokens[k].type !== 'space' && tokens[k].type !== 'comment') return tokens[k]; return null }
  while (i < text.length) {
    const start = i
    const ch = text[i]
    if (/\s/.test(ch)) { while (i < text.length && /\s/.test(text[i])) i++; push('space', start); continue }
    if (ch === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; push('comment', start); continue }
    if (ch === '/' && text[i + 1] === '*') { const end = text.indexOf('*/', i + 2); i = end < 0 ? text.length : end + 2; push('comment', start); continue }
    if (ch === '"' || ch === "'" || ch === '`') {
      i++
      while (i < text.length && text[i] !== ch && text[i] !== '\n') i += text[i] === '\\' ? 2 : 1
      if (text[i] === ch) i++
      push('string', start)
      continue
    }
    const before = lastSolid()
    if (ch === '/' && (!before || (before.type === 'punct' && BEFORE_VALUE.has(before.text)))) {
      i++
      let inClass = false
      while (i < text.length && text[i] !== '\n' && (text[i] !== '/' || inClass)) {
        if (text[i] === '\\') { i += 2; continue }
        if (text[i] === '[') inClass = true
        else if (text[i] === ']') inClass = false
        i++
      }
      if (text[i] === '/') { i++; while (/[a-z]/.test(text[i] || '')) i++ }
      push('regex', start)
      continue
    }
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(text[i + 1] || ''))) { while (i < text.length && /[0-9a-fA-FxX.eE_]/.test(text[i])) i++; push('number', start); continue }
    if (/[A-Za-z_$\u0080-\uffff]/.test(ch)) { while (i < text.length && /[\w$\u0080-\uffff]/.test(text[i])) i++; push('word', start); continue }
    i++
    push('punct', start)
  }
  return tokens
}

/**
 * The statements in the text: split at top-level semicolons, and where a new line starts with
 * db, use or show (as a person types them, one after another, without semicolons). Firestore's
 * editor (#626) passes its own first words.
 */
export function splitStatements(text, starters = ['db', 'use', 'show']) {
  const out = []
  let start = 0
  let depth = 0
  let sawNewline = false
  let previous = null
  // Comments on the lines just above a statement belong to it, not to the one before.
  let commentStart = null
  const add = end => {
    const piece = text.slice(start, end)
    const lead = piece.length - piece.trimStart().length
    if (lex(piece).some(token => token.type !== 'space' && token.type !== 'comment')) out.push({ start: start + lead, end: start + piece.trimEnd().length, text: piece.trim().replace(/;\s*$/, '') })
  }
  for (const token of lex(text)) {
    if (token.type === 'space') { if (token.text.includes('\n')) sawNewline = true; continue }
    if (token.type === 'comment') {
      if (sawNewline && commentStart === null && depth === 0) commentStart = token.start
      if (token.text.startsWith('//')) sawNewline = true
      continue
    }
    if (token.type === 'punct' && '([{'.includes(token.text)) depth++
    else if (token.type === 'punct' && ')]}'.includes(token.text)) depth = Math.max(0, depth - 1)
    else if (token.type === 'punct' && token.text === ';' && depth === 0) { add(token.start); start = token.end; previous = null; sawNewline = false; continue }
    else if (token.type === 'word' && depth === 0 && sawNewline && previous && previous.text !== '.' && starters.includes(token.text)) {
      const at = commentStart ?? token.start
      add(at)
      start = at
    }
    previous = token
    sawNewline = false
    commentStart = null
  }
  add(text.length)
  return out
}

/** The statement under the cursor; past the end of one (on blank lines after it) the one before. */
export function statementAt(text, position, starters) {
  const statements = splitStatements(text, starters)
  if (!statements.length) return null
  const inside = statements.find(item => position >= item.start && position <= item.end)
  if (inside) return inside
  const before = statements.filter(item => item.end <= position)
  return before[before.length - 1] || statements[0]
}

/** HTML for the highlight layer under the textarea. */
export function highlight(text) {
  const tokens = lex(text)
  return tokens.map((token, index) => {
    const body = escapeHtml(token.text)
    if (token.type === 'string') return /^["']\$/.test(token.text) ? `<span class="sx-id">${body}</span>` : `<span class="sx-str">${body}</span>`
    if (token.type === 'regex') return `<span class="sx-str">${body}</span>`
    if (token.type === 'number') return `<span class="sx-num">${body}</span>`
    if (token.type === 'comment') return `<span class="sx-com">${body}</span>`
    if (token.type === 'word') {
      if (token.text.startsWith('$')) return `<span class="sx-id">${body}</span>`
      if (KEYWORD_SET.has(token.text) || CONSTRUCTOR_SET.has(token.text)) return `<span class="sx-kw">${body}</span>`
      if (tokens[index - 1]?.text === '.' && METHOD_SET.has(token.text)) return `<span class="sx-kw">${body}</span>`
    }
    return body
  }).join('') + '\n'
}

/**
 * Each statement indented by its brackets: an object or array that fits in 60 characters stays on
 * one line; longer ones put one entry per line. Strings, regular expressions and comments are
 * kept as they are.
 */
export function formatMongo(text) {
  const statements = splitStatements(text)
  return statements.map(statement => {
    const tokens = lex(statement.text).filter(token => token.type !== 'space')
    // The flat width of the bracket that opens at each index, to decide whether it stays inline.
    const closeOf = new Map()
    const stack = []
    tokens.forEach((token, index) => {
      if (token.type !== 'punct') return
      if ('([{'.includes(token.text)) stack.push(index)
      else if (')]}'.includes(token.text) && stack.length) closeOf.set(stack.pop(), index)
    })
    const flat = (from, to) => tokens.slice(from, to + 1).map(token => (token.type === 'punct' && (token.text === ',' || token.text === ':') ? `${token.text} ` : token.text)).join('')
      .replace(/\{(?=\S)/g, '{ ').replace(/(?<=\S)\}/g, ' }').replace(/\{ \}/g, '{}')
    let out = ''
    let indent = 0
    const newline = () => { out = `${out.trimEnd()}\n${'  '.repeat(indent)}` }
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]
      if (token.type === 'comment') { out += `${out && !out.endsWith(' ') && !out.endsWith('\n') ? ' ' : ''}${token.text}`; if (token.text.startsWith('//')) newline(); continue }
      if (token.type === 'punct' && (token.text === '{' || token.text === '[')) {
        const close = closeOf.get(index)
        const width = close === undefined ? Infinity : flat(index, close).length
        if (width <= 60 || close === index + 1) {
          out += flat(index, close)
          index = close
          continue
        }
        out += token.text
        indent++
        newline()
        continue
      }
      if (token.type === 'punct' && (token.text === '}' || token.text === ']')) {
        indent = Math.max(0, indent - 1)
        newline()
        out += token.text
        continue
      }
      if (token.type === 'punct' && token.text === ',') { out += ','; if (indent > 0) newline(); else out += ' '; continue }
      if (token.type === 'punct' && token.text === ':') { out += ': '; continue }
      // A chained call after a multi-line argument starts its own line.
      if (token.type === 'punct' && token.text === '.' && /[)\]]$/.test(out) && out.includes('\n') && indent === 0) { out = `${out}\n  .`; continue }
      out += token.text
    }
    return out.replace(/[ \t]+\n/g, '\n').trim()
  }).join('\n\n')
}

/**
 * What the word at the cursor completes: { prefix, start, where, collection }. where is
 *   'db'          right after "db.": collections and db methods
 *   'collection'  after "db.<collection>.": find, aggregate…
 *   'cursor'      after "…).": sort, limit, explain…
 *   'operator'    a word that starts with $
 *   'value'       anything else: fields of the collection, constructors and snippets
 * collection is the one the statement at the cursor reads, when it names one.
 */
export function completionContext(text, position) {
  let start = position
  while (start > 0 && /[\w$\u0080-\uffff]/.test(text[start - 1])) start--
  // A quoted operator or field: "$gro… completes inside the quotes.
  const prefix = text.slice(start, position)
  const before = text.slice(0, start)
  const statement = statementAt(text, position)
  const body = String(statement?.text || '').replace(/^(\s*(\/\/[^\n]*|\/\*[\s\S]*?\*\/))*\s*/, '')
  const named = /^db\s*(?:\.\s*getCollection\(\s*["']([^"']+)["']\s*\)|\[\s*["']([^"']+)["']\s*\]|\.\s*([\w$]+))/.exec(body)
  const collection = named ? (named[1] || named[2] || (DB_METHODS.includes(named[3]) ? null : named[3])) : null
  let where = 'value'
  if (prefix.startsWith('$')) where = 'operator'
  else if (/(^|[^\w$.])db\s*\.\s*$/.test(before)) where = 'db'
  else if (/(^|[^\w$.])db\s*(\.\s*[\w$]+|\[\s*["'][^"']+["']\s*\]|\.\s*getCollection\(\s*["'][^"']+["']\s*\))\s*\.\s*$/.test(before)) where = 'collection'
  else if (/\)\s*\.\s*$/.test(before)) where = 'cursor'
  return { prefix, start, where, collection }
}

/** The snippet's text with the collection, another collection and a field in its placeholders. */
/** A name as the inside of a single-quoted string: backslashes first, then quotes. */
export const quoteSingle = value => `'${String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`

export function expandSnippet(snippet, { collection = 'collection', other = 'other', field = 'field' } = {}) {
  const name = /^[A-Za-z_$][\w$]*$/.test(collection) ? collection : `getCollection(${quoteSingle(collection)})`
  return snippet.body.replace(/\$\{collection\}/g, name).replace(/\$\{other\}/g, other).replace(/\$\{field\}/g, field)
}

/** db.<name> when the name is an identifier, db.getCollection('…') otherwise. */
export function collectionRef(name) {
  return /^[A-Za-z_$][\w$]*$/.test(name) && !DB_METHODS.includes(name) ? `db.${name}` : `db.getCollection(${quoteSingle(name)})`
}
