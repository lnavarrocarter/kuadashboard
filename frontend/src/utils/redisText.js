// The Redis and Valkey command editor's language (#624): one command per line, as redis-cli reads
// it. Splits the text into commands, highlights them, puts command names in capitals, and knows
// which commands the editor runs (lib/redis/console.js decides; this only helps write them).

// What the editor runs, as lib/redis/console.js COMMANDS lists them, with a hint of their arguments.
export const COMMANDS = [
  ['GET', 'key'], ['MGET', 'key [key …]'], ['GETRANGE', 'key start end'], ['STRLEN', 'key'],
  ['HGET', 'key field'], ['HMGET', 'key field [field …]'], ['HGETALL', 'key'], ['HLEN', 'key'], ['HSTRLEN', 'key field'], ['HEXISTS', 'key field'], ['HSCAN', 'key cursor [MATCH pattern] [COUNT n]'],
  ['SMEMBERS', 'key'], ['SCARD', 'key'], ['SISMEMBER', 'key member'], ['SSCAN', 'key cursor [MATCH pattern] [COUNT n]'],
  ['ZRANGE', 'key start stop [REV] [WITHSCORES]'], ['ZCARD', 'key'], ['ZSCORE', 'key member'], ['ZRANK', 'key member'], ['ZSCAN', 'key cursor [MATCH pattern] [COUNT n]'],
  ['LRANGE', 'key start stop'], ['LLEN', 'key'], ['XRANGE', 'key start end [COUNT n]'], ['XREVRANGE', 'key end start [COUNT n]'], ['XLEN', 'key'],
  ['TYPE', 'key'], ['TTL', 'key'], ['PTTL', 'key'], ['EXISTS', 'key [key …]'], ['OBJECT ENCODING', 'key'], ['OBJECT FREQ', 'key'], ['OBJECT IDLETIME', 'key'], ['MEMORY USAGE', 'key'],
  ['SCAN', 'cursor [MATCH pattern] [COUNT n] [TYPE type]'], ['SELECT', 'db'], ['DBSIZE', ''], ['INFO', '[section]'], ['PING', ''], ['ROLE', ''],
  ['MEMORY STATS', ''], ['SLOWLOG GET', '[count]'], ['SLOWLOG LEN', ''], ['CLIENT LIST', ''], ['CLIENT INFO', ''], ['LATENCY LATEST', ''], ['CONFIG GET', 'pattern'],
  ['CLUSTER INFO', ''], ['CLUSTER SLOTS', ''], ['ACL WHOAMI', ''], ['COMMAND COUNT', ''],
].map(([name, args]) => ({ name, args }))
const FIRST_WORDS = new Set(COMMANDS.map(command => command.name.split(' ')[0]))
const SUBCOMMANDS = new Set(COMMANDS.filter(command => command.name.includes(' ')).map(command => command.name.split(' ')[1]))
// The SCAN family: the position of the cursor among the arguments, to ask for the next page.
const CURSOR_AT = { SCAN: 1, HSCAN: 2, SSCAN: 2, ZSCAN: 2 }

const escapeHtml = value => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

/** The words of one line with where they start and end; quoted words keep their quotes. */
export function words(line) {
  const out = []
  let index = 0
  while (index < line.length) {
    while (index < line.length && /\s/.test(line[index])) index += 1
    if (index >= line.length) break
    const start = index
    let quote = null
    while (index < line.length) {
      const char = line[index]
      if (quote) {
        // redis-cli: any escape in double quotes, only \' in single quotes.
        if (char === '\\' && (quote === '"' || line[index + 1] === "'")) index += 1
        else if (char === quote) quote = null
      } else if (char === '"' || char === "'") quote = char
      else if (/\s/.test(char)) break
      index += 1
    }
    out.push({ start, end: index, text: line.slice(start, index) })
  }
  return out
}

const isComment = line => line.trimStart().startsWith('#')

/** One command per line: blank lines and # comments are not commands. */
export function splitStatements(text) {
  const out = []
  let offset = 0
  for (const line of text.split('\n')) {
    const lead = line.length - line.trimStart().length
    if (line.trim() && !isComment(line)) out.push({ start: offset + lead, end: offset + line.trimEnd().length, text: line.trim() })
    offset += line.length + 1
  }
  return out
}

/** The command on the cursor's line, or the nearest one above it. */
export function statementAt(text, position) {
  const statements = splitStatements(text)
  if (!statements.length) return null
  const lineStart = text.lastIndexOf('\n', position - 1) + 1
  const newline = text.indexOf('\n', position)
  const lineEnd = newline < 0 ? text.length : newline
  const inside = statements.find(item => item.start >= lineStart && item.end <= lineEnd)
  if (inside) return inside
  const before = statements.filter(item => item.end <= position)
  return before[before.length - 1] || statements[0]
}

/** HTML for the highlight layer under the textarea. */
export function highlight(text) {
  return text.split('\n').map(line => {
    if (isComment(line)) return `<span class="sx-com">${escapeHtml(line)}</span>`
    let html = ''
    let at = 0
    words(line).forEach((word, index, all) => {
      html += escapeHtml(line.slice(at, word.start))
      const body = escapeHtml(word.text)
      const upper = word.text.toUpperCase()
      if (index === 0) html += FIRST_WORDS.has(upper) ? `<span class="sx-kw">${body}</span>` : body
      else if (index === 1 && SUBCOMMANDS.has(upper) && FIRST_WORDS.has(all[0].text.toUpperCase())) html += `<span class="sx-kw">${body}</span>`
      else if (/^["']/.test(word.text)) html += `<span class="sx-str">${body}</span>`
      else if (/^-?\d+(\.\d+)?$/.test(word.text)) html += `<span class="sx-num">${body}</span>`
      else if (['MATCH', 'COUNT', 'TYPE', 'WITHSCORES', 'REV'].includes(upper)) html += `<span class="sx-kw">${body}</span>`
      else html += body
      at = word.end
    })
    return html + escapeHtml(line.slice(at))
  }).join('\n') + '\n'
}

/** Command names (and their subcommands) in capitals, one space between words; comments as they are. */
export function formatRedis(text) {
  return text.split('\n').map(line => {
    if (!line.trim() || isComment(line)) return line.trimEnd()
    const list = words(line)
    const first = list[0].text.toUpperCase()
    return list.map((word, index) => {
      if (index === 0 && FIRST_WORDS.has(first)) return first
      if (index === 1 && SUBCOMMANDS.has(word.text.toUpperCase()) && FIRST_WORDS.has(first)) return word.text.toUpperCase()
      return word.text
    }).join(' ')
  }).join('\n')
}

/** What completion offers at the cursor: command names as the first word of a line. */
export function completionContext(text, position) {
  const lineStart = text.lastIndexOf('\n', position - 1) + 1
  const before = text.slice(lineStart, position)
  if (isComment(before)) return { where: 'none', prefix: '', start: position }
  const list = words(before)
  const typing = !/\s$/.test(before) && list.length
  const done = typing ? list.slice(0, -1) : list
  const prefix = typing ? list[list.length - 1].text : ''
  const start = typing ? lineStart + list[list.length - 1].start : position
  if (done.length === 0) return { where: 'command', prefix, start }
  // A command with subcommands (CONFIG, OBJECT…) completes its second word too.
  if (done.length === 1 && COMMANDS.some(command => command.name.startsWith(`${done[0].text.toUpperCase()} `))) return { where: 'subcommand', command: done[0].text.toUpperCase(), prefix, start }
  return { where: 'argument', prefix, start }
}

/** The same SCAN-family command asking for the page after `cursor`; null for other commands. */
export function withCursor(command, cursor) {
  const list = words(command)
  const at = CURSOR_AT[list[0]?.text.toUpperCase()]
  if (at === undefined || !list[at]) return null
  return `${command.slice(0, list[at].start)}${cursor}${command.slice(list[at].end)}`
}
