import { describe, expect, it } from 'vitest'
import { collectionRef, completionContext, formatMongo, highlight, splitStatements, statementAt } from '../utils/mongoText'

describe('mongoText (#623)', () => {
  it('splits at semicolons and where a new line starts a new db, use or show statement', () => {
    const text = 'use shop\ndb.orders.find({ a: 1 })\n  .sort({ a: -1 })\n  .limit(5)\n\n// count\ndb.orders.countDocuments({}); show collections'
    expect(splitStatements(text).map(item => item.text)).toEqual([
      'use shop',
      'db.orders.find({ a: 1 })\n  .sort({ a: -1 })\n  .limit(5)',
      '// count\ndb.orders.countDocuments({})',
      'show collections',
    ])
  })

  it('a db inside brackets or after a dot does not start a statement', () => {
    expect(splitStatements('db.a.aggregate([\n  { $lookup: { from: "b",\n db: 1 } }\n])').length).toBe(1)
    expect(splitStatements('db.orders.find({})\n.db').length).toBe(1)
  })

  it('finds the statement under the cursor', () => {
    const text = 'db.a.find()\ndb.b.find()'
    expect(statementAt(text, 14).text).toBe('db.b.find()')
    expect(statementAt(text, 3).text).toBe('db.a.find()')
  })

  it('highlights methods, operators, strings, regular expressions and comments, escaping HTML', () => {
    const html = highlight('db.orders.find({ $or: [{ n: /a<b/i }, { s: "x" }] }) // <hi>')
    expect(html).toContain('<span class="sx-kw">db</span>')
    expect(html).toContain('<span class="sx-kw">find</span>')
    expect(html).toContain('<span class="sx-id">$or</span>')
    expect(html).toContain('<span class="sx-str">/a&lt;b/i</span>')
    expect(html).toContain('<span class="sx-str">"x"</span>')
    expect(html).toContain('<span class="sx-com">// &lt;hi&gt;</span>')
  })

  it('formats short objects inline and long ones one entry per line', () => {
    expect(formatMongo('db.orders.find({a:1,b:"x"})')).toBe('db.orders.find({ a: 1, b: "x" })')
    const long = formatMongo('db.orders.aggregate([{$match:{status:"open",total:{$gte:100}}},{$group:{_id:"$customer",n:{$sum:1}}}]).explain()')
    expect(long).toBe('db.orders.aggregate([\n  { $match: { status: "open", total: { $gte: 100 } } },\n  { $group: { _id: "$customer", n: { $sum: 1 } } }\n])\n  .explain()')
  })

  it('says what the cursor completes and which collection the statement reads', () => {
    expect(completionContext('db.', 3)).toMatchObject({ where: 'db' })
    expect(completionContext('db.orders.fi', 12)).toMatchObject({ where: 'collection', prefix: 'fi', collection: 'orders' })
    expect(completionContext("db.getCollection('my-x').", 25)).toMatchObject({ where: 'collection', collection: 'my-x' })
    expect(completionContext('db.orders.find({}).li', 21)).toMatchObject({ where: 'cursor', prefix: 'li' })
    expect(completionContext('db.orders.find({ $o', 19)).toMatchObject({ where: 'operator', prefix: '$o' })
    expect(completionContext('db.orders.find({ sta', 20)).toMatchObject({ where: 'value', prefix: 'sta', collection: 'orders' })
  })

  it('refers to a collection by name, or through getCollection when it is not an identifier', () => {
    expect(collectionRef('orders')).toBe('db.orders')
    expect(collectionRef('my-orders')).toBe("db.getCollection('my-orders')")
    expect(collectionRef("it's")).toBe("db.getCollection('it\\'s')")
    expect(collectionRef('stats')).toBe("db.getCollection('stats')")
  })
})

describe('mongoText quoting (CodeQL js/incomplete-sanitization)', () => {
  it('escapes backslashes before quotes in names it puts in strings', async () => {
    const { quoteSingle, collectionRef, expandSnippet } = await import('../utils/mongoText')
    expect(quoteSingle("a\\'b")).toBe("'a\\\\\\'b'")
    expect(collectionRef('x\\')).toBe("db.getCollection('x\\\\')")
    expect(expandSnippet({ body: 'db.${collection}.find()' }, { collection: "o'k\\" })).toBe("db.getCollection('o\\'k\\\\').find()")
  })
})
