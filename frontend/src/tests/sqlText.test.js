import { describe, expect, it } from 'vitest'
import { completionContext, expandSnippet, formatSql, highlight, lex, splitStatements, statementAt, MSSQL_SNIPPETS, SNIPPETS, writeKind } from '../utils/sqlText'

describe('SQL text (#560)', () => {
  it('splits statements at top-level semicolons only', () => {
    const text = "SELECT ';' AS a; -- not ; here\nSELECT `x;y` FROM t;\n\n  SHOW TABLES"
    expect(splitStatements(text).map(item => item.text)).toEqual(["SELECT ';' AS a", '-- not ; here\nSELECT `x;y` FROM t', 'SHOW TABLES'])
    expect(splitStatements('SELECT $$ ; $$; SELECT 2', 'postgres').map(item => item.text)).toEqual(['SELECT $$ ; $$', 'SELECT 2'])
    expect(splitStatements('SELECT 1 /* ; */;;  ; -- only a comment')).toHaveLength(1)
  })

  it('finds the statement under the cursor, or the one before on a blank line', () => {
    const text = 'SELECT 1;\n\nSELECT 2;\n\n'
    expect(statementAt(text, 3).text).toBe('SELECT 1')
    expect(statementAt(text, 14).text).toBe('SELECT 2')
    expect(statementAt(text, text.length).text).toBe('SELECT 2')
    expect(statementAt('', 0)).toBeNull()
  })

  it('highlights keywords, strings, numbers and comments, escaping HTML', () => {
    const html = highlight("select '<b>' , 42 -- note\nfrom t")
    expect(html).toContain('<span class="sx-kw">select</span>')
    expect(html).toContain('<span class="sx-str">\'&lt;b&gt;\'</span>')
    expect(html).toContain('<span class="sx-num">42</span>')
    expect(html).toContain('<span class="sx-com">-- note</span>')
    expect(html).not.toContain('<b>')
  })

  it('formats clauses on their own lines without touching strings', () => {
    expect(formatSql("select id, name from customers where city = 'select from' and id > 3 order by id limit 5")).toBe(
      "SELECT id,\n  name\nFROM customers\nWHERE city = 'select from'\n  AND id > 3\nORDER BY id\nLIMIT 5")
  })

  it('keeps the spelling of function calls', () => {
    expect(formatSql('select count(*), round(avg(total), 2) from orders')).toBe('SELECT count(*),\n  round(avg(total), 2)\nFROM orders')
  })

  it('knows the aliases of the statement for column completion', () => {
    const text = 'SELECT o. FROM orders o JOIN shop.customers AS c ON c.id = o.customer_id'
    const context = completionContext(text, 9)
    expect(context.qualifier).toBe('o')
    expect(context.tables).toMatchObject({ o: 'orders', orders: 'orders', c: 'customers', customers: 'customers' })
    expect(completionContext('SELECT cu', 9)).toMatchObject({ prefix: 'cu', start: 7, qualifier: null })
  })

  it('expands snippets with names from the catalog', () => {
    expect(expandSnippet(SNIPPETS.find(item => item.label === 'cnt'), { table: 'orders' })).toBe('SELECT count(*)\nFROM orders')
  })
})

describe('writeKind (#560)', () => {
  it('tells a write by its first word, after comments', () => {
    expect(writeKind('-- fix the city\nUPDATE customers SET city = 1')).toBe('update')
    expect(writeKind('/* note */ delete from t')).toBe('delete')
    expect(writeKind('  insert into t values (1)')).toBe('insert')
    expect(writeKind('SELECT * FROM updates')).toBe(null)
    expect(writeKind('WITH x AS (SELECT 1) DELETE FROM t')).toBe(null)
  })

  it('T-SQL (#627): [names], double-quoted names, nested comments, no backslash escapes, @variables and #temp as words', () => {
    const kinds = text => lex(text, 'mssql').filter(token => token.type !== 'space').map(token => [token.type, token.text])
    expect(kinds("SELECT [a;b], \"c\" FROM #t WHERE x = @v AND y = 'it''s\\'")).toEqual([
      ['word', 'SELECT'], ['ident', '[a;b]'], ['punct', ','], ['ident', '"c"'], ['word', 'FROM'], ['word', '#t'], ['word', 'WHERE'], ['word', 'x'], ['punct', '='], ['word', '@v'],
      ['word', 'AND'], ['word', 'y'], ['punct', '='], ['string', "'it''s\\'"],
    ])
    expect(splitStatements('SELECT [x;y] FROM t /* a /* ; */ b */; SELECT 2', 'mssql').map(item => item.text)).toEqual(['SELECT [x;y] FROM t /* a /* ; */ b */', 'SELECT 2'])
    expect(completionContext('SELECT o. FROM [sales].[orders] o', 9, 'mssql')).toMatchObject({ qualifier: 'o', tables: { o: 'orders', orders: 'orders' } })
    expect(highlight('SELECT TOP 5 * FROM t', 'mssql')).toContain('<span class="sx-kw">TOP</span>')
    expect(MSSQL_SNIPPETS.find(item => item.label === 'sel').body).toMatch(/^SELECT TOP 100/)
  })
})
