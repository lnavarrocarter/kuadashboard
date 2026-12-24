// The data viewer's pending changes (#557) as the edits the server applies
// (lib/databases/edits.js). Pure functions, so the grid's bookkeeping is tested on its own.
//
// state = {
//   changes: { [rowIndex]: { [columnIndex]: value } },   cells edited in loaded rows
//   added:   [ { [columnIndex]: value } ],              new rows (unset columns take their default)
//   removed: { [rowIndex]: true },                      loaded rows marked for deletion
//   full:    { 'row:column': value },                    whole values of cut cells, once fetched
// }

const text = value => (value === null || value === undefined ? null : String(value))

export const cellKey = (row, column) => `${row}:${column}`

/** Whether a loaded cell's shown value is its whole value (not cut, not binary). */
export function wholeValue(page, state, row, column) {
  const key = cellKey(row, column)
  if (state.full && Object.prototype.hasOwnProperty.call(state.full, key)) return { known: true, value: state.full[key] }
  const cut = page.truncatedCells?.some(([r, c]) => r === row && c === column)
  const binary = page.binaryCells?.some(([r, c]) => r === row && c === column)
  return cut || binary ? { known: false } : { known: true, value: page.rows[row][column] }
}

function keyOf(page, row) {
  const key = {}
  for (const name of page.primaryKey) {
    const index = page.columns.findIndex(column => column.name === name)
    key[name] = text(page.rows[row][index])
  }
  return key
}

// What the person saw in the row: the server checks it is still there before writing.
function originalOf(page, state, row) {
  const original = {}
  page.columns.forEach((column, index) => {
    if (column.generated) return
    const whole = wholeValue(page, state, row, index)
    if (whole.known) original[column.name] = text(whole.value)
  })
  return original
}

/** The number of rows with pending changes: edited, new and deleted. */
export function pendingCount(state) {
  const edited = Object.keys(state.changes).filter(row => !state.removed[row] && Object.keys(state.changes[row]).length).length
  return edited + state.added.length + Object.keys(state.removed).filter(row => state.removed[row]).length
}

/** The edits for the server, in the order the grid shows them: updates, deletions, then new rows. */
export function buildEdits(page, state) {
  const edits = []
  for (const [row, cells] of Object.entries(state.changes)) {
    if (state.removed[row] || !Object.keys(cells).length) continue
    const set = {}
    for (const [column, value] of Object.entries(cells)) set[page.columns[column].name] = text(value)
    edits.push({ op: 'update', key: keyOf(page, Number(row)), set, original: originalOf(page, state, Number(row)) })
  }
  for (const row of Object.keys(state.removed)) {
    if (state.removed[row]) edits.push({ op: 'delete', key: keyOf(page, Number(row)), original: originalOf(page, state, Number(row)) })
  }
  for (const values of state.added) {
    const named = {}
    for (const [column, value] of Object.entries(values)) if (value !== undefined) named[page.columns[column].name] = text(value)
    if (Object.keys(named).length) edits.push({ op: 'insert', values: named })
  }
  return edits
}

/** Pretty JSON when the text is JSON, else the text itself. */
export function prettyValue(value) {
  if (value === null || value === undefined) return ''
  const shown = String(value)
  if (/^\s*[[{]/.test(shown)) { try { return JSON.stringify(JSON.parse(shown), null, 2) } catch { /* not JSON */ } }
  return shown
}

export const isJsonType = type => /^jsonb?\b/i.test(String(type || ''))
