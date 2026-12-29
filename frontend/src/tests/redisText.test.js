import { describe, expect, it } from 'vitest'
import { COMMANDS, completionContext, formatRedis, highlight, splitStatements, statementAt, withCursor, words } from '../utils/redisText'

describe('redisText (#624)', () => {
  it('one command per line; blank lines and # comments are not commands', () => {
    const text = '# keys\nGET user:1\n\n  hgetall "my hash"  \n# done'
    expect(splitStatements(text).map(item => item.text)).toEqual(['GET user:1', 'hgetall "my hash"'])
    expect(statementAt(text, text.indexOf('hgetall') + 3).text).toBe('hgetall "my hash"')
    expect(statementAt(text, text.length).text).toBe('hgetall "my hash"')
    expect(statementAt(text, 0).text).toBe('GET user:1')
  })

  it('words keep quoted arguments whole', () => {
    expect(words(`HGET "a b" 'c\\'d' e`).map(word => word.text)).toEqual(['HGET', '"a b"', "'c\\'d'", 'e'])
  })

  it('highlights command names, subcommands, strings and numbers; formats names in capitals', () => {
    const html = highlight('config get maxmemory\nLRANGE q 0 -1\nGET "<b>"\n# note')
    expect(html).toContain('<span class="sx-kw">config</span> <span class="sx-kw">get</span>')
    expect(html).toContain('<span class="sx-num">-1</span>')
    expect(html).toContain('<span class="sx-str">"&lt;b&gt;"</span>')
    expect(html).toContain('<span class="sx-com"># note</span>')
    expect(formatRedis('  config   get  maxmemory\nget  "a  b"\n# keep  me')).toBe('CONFIG GET maxmemory\nGET "a  b"\n# keep  me')
  })

  it('completes command names first, then subcommands', () => {
    expect(completionContext('hg', 2)).toEqual({ where: 'command', prefix: 'hg', start: 0 })
    expect(completionContext('GET k\nconfig g', 14)).toMatchObject({ where: 'subcommand', command: 'CONFIG', prefix: 'g', start: 13 })
    expect(completionContext('GET ', 4).where).toBe('argument')
    expect(COMMANDS.some(command => command.name === 'FLUSHALL' || command.name === 'KEYS' || command.name === 'SET')).toBe(false)
  })

  it('asks the SCAN family for the next page', () => {
    expect(withCursor('SCAN 0 MATCH user:* COUNT 100', '1-42')).toBe('SCAN 1-42 MATCH user:* COUNT 100')
    expect(withCursor('hscan "my hash" 0', '17')).toBe('hscan "my hash" 17')
    expect(withCursor('GET k', '1')).toBeNull()
  })
})
