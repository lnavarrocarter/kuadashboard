import { describe, expect, it } from 'vitest'
import { collectionQuery, completionContext, estimateOf, formatFirestore, highlight, methodText, splitStatements } from '../utils/firestoreText'

describe('firestoreText (#626)', () => {
  it('a new line that starts a read starts a statement; chained calls stay in theirs', () => {
    const text = '// open\ncollection("orders")\n  .where("status", "==", "open")\n  .doc("x")\ncollectionGroup("notes").count();\ndoc("users/u1")'
    expect(splitStatements(text).map(item => item.text)).toEqual(['// open\ncollection("orders")\n  .where("status", "==", "open")\n  .doc("x")', 'collectionGroup("notes").count()', 'doc("users/u1")'])
  })

  it('completion knows collections, fields, operators, methods and roots by where the cursor is', () => {
    const at = text => completionContext(text, text.length)
    expect(at('coll')).toMatchObject({ where: 'root', prefix: 'coll' })
    expect(at('db.collectionG')).toMatchObject({ where: 'root', prefix: 'collectionG' })
    expect(at('collection("ord')).toMatchObject({ where: 'collection', prefix: 'ord', start: 12 })
    expect(at('collection("orders").wh')).toMatchObject({ where: 'method', prefix: 'wh' })
    expect(at('collection("orders").where("sta')).toMatchObject({ where: 'field', prefix: 'sta', collection: 'orders' })
    expect(at('collection("users").doc("u1").collection("notes").orderBy(\'')).toMatchObject({ where: 'field', prefix: '', collection: 'notes' })
    expect(at('collection("orders").select("a", "b')).toMatchObject({ where: 'field', prefix: 'b' })
    expect(at('collection("orders").where("status", "arr')).toMatchObject({ where: 'operator', prefix: 'arr' })
    expect(at('collection("orders").where("status", "==", "op')).toMatchObject({ where: null })
    expect([methodText('where'), methodText('count')]).toEqual(['where("', 'count()'])
  })

  it('the estimate before running: the row limit, a chained limit below it, one read for a document, count by index entries', () => {
    expect(estimateOf('collection("orders")', 100)).toEqual({ kind: 'reads', reads: 100 })
    expect(estimateOf('collection("orders").limit(5)', 100)).toEqual({ kind: 'reads', reads: 5 })
    expect(estimateOf('collection("orders").limit(5000)', 100)).toEqual({ kind: 'reads', reads: 100 })
    expect(estimateOf('doc("users/u1")', 100)).toEqual({ kind: 'reads', reads: 1 })
    expect(estimateOf('doc("users/u1").collection("notes")', 100)).toEqual({ kind: 'reads', reads: 100 })
    expect(estimateOf('collection("orders").count()', 100)).toEqual({ kind: 'count' })
  })

  it('highlights methods, operators and literals; formats a long chain one call per line', () => {
    const html = highlight('collection("orders").where("tags", "array-contains", true)')
    expect(html).toContain('<span class="sx-kw">collection</span>')
    expect(html).toContain('<span class="sx-kw">"array-contains"</span>')
    expect(html).toContain('<span class="sx-str">"tags"</span>')
    expect(html).toContain('<span class="sx-kw">true</span>')
    expect(formatFirestore('collection("orders").where("status", "==", "open").orderBy("created", "desc").limit(50)')).toBe('collection("orders")\n  .where("status", "==", "open")\n  .orderBy("created", "desc")\n  .limit(50)')
    expect(formatFirestore('doc("users/u1")')).toBe('doc("users/u1")')
    expect(collectionQuery('my "orders"')).toBe('collection("my \\"orders\\"")\n  .limit(20)')
  })
})
