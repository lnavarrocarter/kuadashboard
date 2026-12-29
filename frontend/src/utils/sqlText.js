// SQL text for the person's SQL editor (#560): statements, highlighting, formatting and what to
// complete. A light lexer that knows strings, quoted names, $tag$ quoting and comments of MySQL
// and PostgreSQL, and T-SQL's [bracketed] names and @variables (#627); the server-side checkers
// (lib/mysql/readQuery.js, lib/postgres/readQuery.js, lib/mssql/readQuery.js) decide what runs.

export const KEYWORDS = [
  'SELECT', 'FROM', 'WHERE', 'AND', 'OR', 'NOT', 'IN', 'IS', 'NULL', 'LIKE', 'ILIKE', 'BETWEEN', 'EXISTS',
  'JOIN', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'FULL', 'CROSS', 'ON', 'USING', 'AS', 'DISTINCT',
  'GROUP', 'BY', 'HAVING', 'ORDER', 'ASC', 'DESC', 'LIMIT', 'OFFSET', 'UNION', 'ALL', 'INTERSECT', 'EXCEPT',
  'WITH', 'RECURSIVE', 'CASE', 'WHEN', 'THEN', 'ELSE', 'END', 'CAST', 'COUNT', 'SUM', 'AVG', 'MIN', 'MAX',
  'COALESCE', 'NULLIF', 'NOW', 'INTERVAL', 'TRUE', 'FALSE', 'SHOW', 'DESCRIBE', 'EXPLAIN', 'ANALYZE',
  'TABLE', 'VALUES', 'OVER', 'PARTITION', 'WINDOW', 'FILTER', 'LATERAL', 'NULLS', 'FIRST', 'LAST',
  'INSERT', 'INTO', 'UPDATE', 'SET', 'DELETE',
  // T-SQL (#627).
  'TOP', 'FETCH', 'NEXT', 'ROWS', 'ONLY', 'EXEC', 'APPLY', 'PIVOT', 'UNPIVOT', 'NOLOCK',
]
const KEYWORD_SET = new Set(KEYWORDS)

// Clauses that start a new line when formatting.
const CLAUSES = ['SELECT', 'FROM', 'WHERE', 'GROUP BY', 'HAVING', 'ORDER BY', 'LIMIT', 'OFFSET', 'UNION ALL', 'UNION', 'LEFT JOIN', 'RIGHT JOIN', 'INNER JOIN', 'FULL JOIN', 'CROSS JOIN', 'JOIN', 'WITH', 'WINDOW']

// SQL Server (#627) has no LIMIT: its snippets read with TOP.
export const MSSQL_SNIPPETS = [
  { label: 'sel', detail: 'SELECT TOP 100 … FROM …', body: 'SELECT TOP 100 *\nFROM ${table}' },
  { label: 'selw', detail: 'SELECT … WHERE …', body: 'SELECT TOP 100 *\nFROM ${table}\nWHERE ${column} = ' },
  { label: 'cnt', detail: 'SELECT COUNT(*)', body: 'SELECT COUNT(*)\nFROM ${table}' },
  { label: 'grp', detail: 'GROUP BY with count', body: 'SELECT TOP 50 ${column}, COUNT(*) AS n\nFROM ${table}\nGROUP BY ${column}\nORDER BY n DESC' },
  { label: 'pag', detail: 'ORDER BY … OFFSET … FETCH', body: 'SELECT *\nFROM ${table}\nORDER BY ${column}\nOFFSET 0 ROWS FETCH NEXT 100 ROWS ONLY' },
  { label: 'exp', detail: 'EXPLAIN a SELECT (estimated plan)', body: 'EXPLAIN SELECT *\nFROM ${table}\nWHERE ${column} = ' },
  { label: 'help', detail: "EXEC sp_help 'table'", body: "EXEC sp_help '${table}'" },
  { label: 'ins', detail: 'INSERT INTO … VALUES (reviewed)', body: 'INSERT INTO ${table} (${column})\nVALUES ()' },
  { label: 'upd', detail: 'UPDATE … SET … WHERE (reviewed)', body: 'UPDATE ${table}\nSET ${column} = \nWHERE id = ' },
  { label: 'del', detail: 'DELETE FROM … WHERE (reviewed)', body: 'DELETE FROM ${table}\nWHERE id = ' },
]

export const SNIPPETS = [
  { label: 'sel', detail: 'SELECT … FROM … LIMIT 100', body: 'SELECT *\nFROM ${table}\nLIMIT 100' },
  { label: 'selw', detail: 'SELECT … WHERE …', body: 'SELECT *\nFROM ${table}\nWHERE ${column} = \nLIMIT 100' },
  { label: 'cnt', detail: 'SELECT count(*)', body: 'SELECT count(*)\nFROM ${table}' },
  { label: 'grp', detail: 'GROUP BY with count', body: 'SELECT ${column}, count(*) AS n\nFROM ${table}\nGROUP BY ${column}\nORDER BY n DESC\nLIMIT 50' },
  { label: 'joi', detail: 'JOIN two tables', body: 'SELECT a.*, b.*\nFROM ${table} a\nJOIN ${other} b ON b.${column} = a.id\nLIMIT 100' },
  { label: 'exp', detail: 'EXPLAIN a SELECT', body: 'EXPLAIN SELECT *\nFROM ${table}\nWHERE ${column} = ' },
  { label: 'ins', detail: 'INSERT INTO … VALUES (reviewed)', body: 'INSERT INTO ${table} (${column})\nVALUES ()' },
  { label: 'upd', detail: 'UPDATE … SET … WHERE (reviewed)', body: 'UPDATE ${table}\nSET ${column} = \nWHERE id = ' },
  { label: 'del', detail: 'DELETE FROM … WHERE (reviewed)', body: 'DELETE FROM ${table}\nWHERE id = ' },
]

/** 'insert', 'update' or 'delete' when the statement writes (its first word, after comments). */
export function writeKind(sql) {
  const text = String(sql || '')
  let i = 0
  // Skip spaces and comments one at a time: linear, whatever the text.
  for (;;) {
    while (i < text.length && /\s/.test(text[i])) i++
    if (text.startsWith('--', i) || text[i] === '#') {
      const end = text.indexOf('\n', i)
      i = end < 0 ? text.length : end + 1
    } else if (text.startsWith('/*', i)) {
      const end = text.indexOf('*/', i + 2)
      i = end < 0 ? text.length : end + 2
    } else break
  }
  const word = /^(insert|update|delete)\b/i.exec(text.slice(i, i + 7))
  return word ? word[1].toLowerCase() : null
}

/**
 * Lexes SQL into tokens: word, string, ident (quoted), number, comment, punct, space. engine is
 * 'mysql' (backquotes, # comments, backslash escapes), 'postgres' (double-quoted names, nested
 * comments, $tag$ strings) or 'mssql' (T-SQL: [names] and double-quoted names, nested comments,
 * no backslash escapes, @variables and #temp tables as words).
 */
export function lex(text, engine = 'mysql') {
  const ansi = engine === 'postgres' || engine === 'mssql'
  const tokens = []
  let i = 0
  const push = (type, start) => tokens.push({ type, start, end: i, text: text.slice(start, i) })
  while (i < text.length) {
    const start = i
    const ch = text[i]
    if (/\s/.test(ch)) { while (i < text.length && /\s/.test(text[i])) i++; push('space', start); continue }
    if ((ch === '-' && text[i + 1] === '-') || (ch === '#' && engine === 'mysql')) { while (i < text.length && text[i] !== '\n') i++; push('comment', start); continue }
    if (ch === '/' && text[i + 1] === '*') {
      let depth = 0
      while (i < text.length) {
        if (text[i] === '/' && text[i + 1] === '*') { depth++; i += 2; continue }
        if (text[i] === '*' && text[i + 1] === '/') { i += 2; if (--depth === 0 || !ansi) break; continue }
        i++
      }
      push('comment', start); continue
    }
    if (ch === '$' && engine === 'postgres') {
      const tag = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(text.slice(i))
      if (tag) {
        const close = text.indexOf(tag[0], i + tag[0].length)
        i = close < 0 ? text.length : close + tag[0].length
        push('string', start); continue
      }
    }
    if (ch === '[' && engine === 'mssql') {
      i++
      while (i < text.length) { if (text[i] === ']') { if (text[i + 1] === ']') { i += 2; continue } i++; break } i++ }
      push('ident', start); continue
    }
    if (ch === "'" || ch === '"' || (ch === '`' && engine !== 'mssql')) {
      const backslash = ch !== '`' && engine !== 'mssql' && (engine !== 'postgres' || /[Ee]$/.test(text.slice(Math.max(0, start - 1), start)))
      i++
      while (i < text.length) {
        if (backslash && text[i] === '\\') { i += 2; continue }
        if (text[i] === ch) { if (text[i + 1] === ch) { i += 2; continue } i++; break }
        i++
      }
      push(ch === "'" || (ch === '"' && !ansi) ? 'string' : 'ident', start); continue
    }
    if (/[0-9]/.test(ch)) { while (i < text.length && /[0-9.eE]/.test(text[i])) i++; push('number', start); continue }
    if (engine === 'mssql' && (ch === '@' || ch === '#') && /[A-Za-z_@#]/.test(text[i + 1] || '')) { i++; while (i < text.length && /[A-Za-z0-9_@#$]/.test(text[i])) i++; push('word', start); continue }
    if (/[A-Za-z_\u0080-￿]/.test(ch)) { while (i < text.length && /[A-Za-z0-9_$\u0080-￿]/.test(text[i])) i++; push('word', start); continue }
    i++
    push('punct', start)
  }
  return tokens
}

/** The statements in the text, split at top-level semicolons: [{ start, end, text }], empty ones left out. */
export function splitStatements(text, engine) {
  const out = []
  let start = 0
  const add = end => {
    const piece = text.slice(start, end)
    const lead = piece.length - piece.trimStart().length
    if (lex(piece, engine).some(token => token.type !== 'space' && token.type !== 'comment')) out.push({ start: start + lead, end: start + piece.trimEnd().length, text: piece.trim() })
  }
  for (const token of lex(text, engine)) {
    if (token.type === 'punct' && token.text === ';') { add(token.start); start = token.end }
  }
  add(text.length)
  return out
}

/** The statement under the cursor; right after a ";" (or on blank lines after it) the one before. */
export function statementAt(text, position, engine) {
  const statements = splitStatements(text, engine)
  if (!statements.length) return null
  const inside = statements.find(item => position >= item.start && position <= item.end)
  if (inside) return inside
  const before = statements.filter(item => item.end <= position)
  return before[before.length - 1] || statements[0]
}

const escapeHtml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** HTML for the highlight layer under the textarea. */
export function highlight(text, engine) {
  return lex(text, engine).map(token => {
    const body = escapeHtml(token.text)
    if (token.type === 'word' && KEYWORD_SET.has(token.text.toUpperCase())) return `<span class="sx-kw">${body}</span>`
    if (token.type === 'string') return `<span class="sx-str">${body}</span>`
    if (token.type === 'number') return `<span class="sx-num">${body}</span>`
    if (token.type === 'comment') return `<span class="sx-com">${body}</span>`
    if (token.type === 'ident') return `<span class="sx-id">${body}</span>`
    return body
  }).join('') + '\n'
}

/** Keywords in capitals and main clauses on their own line; strings, names and comments kept as they are. */
export function formatSql(text, engine) {
  return splitStatements(text, engine).map(statement => {
    let out = ''
    let depth = 0
    const tokens = lex(statement.text, engine)
    for (let index = 0; index < tokens.length; index++) {
      const token = tokens[index]
      // After a line break KUA put there (and its indent), a space adds nothing.
      if (token.type === 'space') { out += /\n[ ]*$/.test(out) || !out ? '' : ' '; continue }
      if (token.type === 'punct' && token.text === '(') depth++
      if (token.type === 'punct' && token.text === ')') depth--
      // Function calls keep their spelling (count(*), round(…)): only keywords go to capitals.
      const call = tokens.slice(index + 1).find(item => item.type !== 'space')?.text === '('
      let piece = token.type === 'word' && !call && KEYWORD_SET.has(token.text.toUpperCase()) ? token.text.toUpperCase() : token.text
      if (token.type === 'word' && depth === 0) {
        const next = tokens.slice(index + 1).find(item => item.type !== 'space')
        const pair = next && next.type === 'word' ? `${piece} ${next.text.toUpperCase()}` : null
        if (CLAUSES.includes(pair || '') || CLAUSES.includes(piece)) {
          if (out.trim()) out = `${out.trimEnd()}\n`
        }
        if (piece === 'AND' || piece === 'OR') out = `${out.trimEnd()}\n  `
      }
      if (token.type === 'punct' && token.text === ',' && depth === 0) { out = `${out.trimEnd()},\n  `; continue }
      out += piece
    }
    return out.replace(/[ \t]+\n/g, '\n').replace(/\n{2,}/g, '\n').trim()
  }).join(';\n\n') + (splitStatements(text, engine).length > 1 || /;\s*$/.test(text) ? ';' : '')
}

/**
 * What the word at the cursor completes: { prefix, start, qualifier, tables }.
 * qualifier is the name before a dot (a table or an alias); tables maps the aliases of the
 * statement to their tables ("FROM orders o" → { o: 'orders', orders: 'orders' }).
 */
export function completionContext(text, position, engine) {
  let start = position
  while (start > 0 && /[A-Za-z0-9_$\u0080-￿]/.test(text[start - 1])) start--
  const prefix = text.slice(start, position)
  let qualifier = null
  if (text[start - 1] === '.') {
    let q = start - 1
    while (q > 0 && /[A-Za-z0-9_$"`[\]\u0080-￿]/.test(text[q - 1])) q--
    qualifier = text.slice(q, start - 1).replace(/["`[\]]/g, '')
  }
  const statement = statementAt(text, position, engine)
  const tables = {}
  const words = lex(statement?.text || '', engine).filter(token => token.type === 'word' || token.type === 'ident' || (token.type === 'punct' && token.text === '.'))
  for (let index = 0; index < words.length; index++) {
    const word = words[index].text.toUpperCase()
    if (word !== 'FROM' && word !== 'JOIN') continue
    let at = index + 1
    let name = words[at]?.text?.replace(/["`[\]]/g, '')
    if (words[at + 1]?.text === '.') { at += 2; name = words[at]?.text?.replace(/["`[\]]/g, '') }
    if (!name) continue
    tables[name] = name
    let alias = words[at + 1]
    if (alias && alias.text.toUpperCase() === 'AS') alias = words[at + 2]
    if (alias && (alias.type === 'ident' || !KEYWORD_SET.has(alias.text.toUpperCase()))) tables[alias.text.replace(/["`[\]]/g, '')] = name
  }
  return { prefix, start, qualifier, tables }
}

/** The snippet's text with the first table and column of the catalog in its placeholders. */
export function expandSnippet(snippet, { table = 'table_name', other = 'other_table', column = 'id' } = {}) {
  return snippet.body.replace(/\$\{table\}/g, table).replace(/\$\{other\}/g, other).replace(/\$\{column\}/g, column)
}
