import { describe, expect, it } from 'vitest'
import { buildEdits, pendingCount, prettyValue, wholeValue } from '../utils/dataEdits'

const PAGE = {
  primaryKey: ['id'],
  columns: [{ name: 'id' }, { name: 'email' }, { name: 'bio' }, { name: 'raw' }, { name: 'slug', generated: true }],
  rows: [[1, 'ana@example.com', 'x'.repeat(10), '0x01', 'ana'], [2, null, 'short', null, 'bea']],
  truncatedCells: [[0, 2, 5000]],
  binaryCells: [[0, 3, 1]],
}

describe('data viewer edits (#557)', () => {
  it('turns pending changes into updates, deletions and inserts with keys and what the person saw', () => {
    const state = { changes: { 0: { 1: 'new@example.com' } }, added: [{ 1: 'c@example.com', 2: null }, {}], removed: { 1: true }, full: {} }
    expect(pendingCount(state)).toBe(4)
    expect(buildEdits(PAGE, state)).toEqual([
      // The cut and binary cells are not "seen", so they are not checked; generated columns never are.
      { op: 'update', key: { id: '1' }, set: { email: 'new@example.com' }, original: { id: '1', email: 'ana@example.com' } },
      { op: 'delete', key: { id: '2' }, original: { id: '2', email: null, bio: 'short', raw: null } },
      { op: 'insert', values: { email: 'c@example.com', bio: null } },
    ])
  })

  it('a cut value fetched whole is part of what the person saw', () => {
    const state = { changes: { 0: { 2: 'edited' } }, added: [], removed: {}, full: { '0:2': 'y'.repeat(5000) } }
    expect(wholeValue(PAGE, state, 0, 2)).toEqual({ known: true, value: 'y'.repeat(5000) })
    expect(buildEdits(PAGE, state)[0].original.bio).toBe('y'.repeat(5000))
  })

  it('edits on a row marked for deletion are dropped, and empty rows are not inserted', () => {
    expect(buildEdits(PAGE, { changes: { 1: { 1: 'x' } }, added: [{}], removed: { 1: true }, full: {} }).map(edit => edit.op)).toEqual(['delete'])
  })

  it('pretty prints JSON only when it is JSON', () => {
    expect(prettyValue('{"a":1}')).toBe('{\n  "a": 1\n}')
    expect(prettyValue('{not json')).toBe('{not json')
    expect(prettyValue(null)).toBe('')
  })
})
