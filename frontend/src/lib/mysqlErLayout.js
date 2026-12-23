// ER diagram of one MySQL schema (#532): tables as nodes with their columns, foreign keys as edges.
// Layered from left to right: a table sits one column to the right of every table it references,
// so parents (customers) come before children (orders). Pure, so it is tested without a canvas.

export const ER_COLUMN_WIDTH = 360
export const ER_ROW_HEIGHT = 18
export const ER_HEADER_HEIGHT = 34
export const ER_GAP = 28
// Large schemas list at most this many columns per table node; the rest is counted.
export const ER_MAX_COLUMNS = 14

/**
 * @param {{ columns: Array, indexes?: Array, foreignKeys: Array }} schema  items of /schemas/:schema
 * @param {string[]} tables  table and view names of the schema, from the overview
 * @returns {{ nodes: Array, edges: Array }} Vue Flow nodes (type "table") and edges
 */
export function layoutErDiagram({ schema = '', columns = [], foreignKeys = [] } = {}, tables = []) {
  const names = [...new Set([...tables, ...columns.map(column => column.table)])]
  const byTable = new Map(names.map(name => [name, []]))
  for (const column of columns) byTable.get(column.table)?.push(column)
  // Only references inside this schema are drawn; one to another schema is named on its column.
  const sameSchema = fk => !fk.references.schema || !schema || fk.references.schema === schema
  const internal = foreignKeys.filter(fk => sameSchema(fk) && byTable.has(fk.table) && byTable.has(fk.references.table))
  const fkColumns = new Map()
  for (const fk of foreignKeys) {
    for (const column of fk.columns) fkColumns.set(`${fk.table}\u0000${column}`, sameSchema(fk) ? fk.references.table : `${fk.references.schema}.${fk.references.table}`)
  }

  // Depth = longest chain of references; a cycle (or a self reference) stops at the table count.
  const depth = new Map(names.map(name => [name, 0]))
  for (let pass = 0; pass < names.length; pass += 1) {
    let changed = false
    for (const fk of internal) {
      if (fk.table === fk.references.table) continue
      const wanted = depth.get(fk.references.table) + 1
      if (wanted > depth.get(fk.table) && wanted < names.length) { depth.set(fk.table, wanted); changed = true }
    }
    if (!changed) break
  }

  const heightOf = name => ER_HEADER_HEIGHT + Math.min(byTable.get(name).length, ER_MAX_COLUMNS + 1) * ER_ROW_HEIGHT + 8
  const layers = new Map()
  for (const name of names) {
    const layer = depth.get(name)
    if (!layers.has(layer)) layers.set(layer, [])
    layers.get(layer).push(name)
  }
  const nodes = []
  for (const [layer, members] of [...layers.entries()].sort((a, b) => a[0] - b[0])) {
    let y = 0
    for (const name of members.sort((a, b) => a.localeCompare(b))) {
      const own = byTable.get(name).slice().sort((a, b) => (a.position ?? 0) - (b.position ?? 0))
      nodes.push({
        id: name,
        type: 'table',
        position: { x: layer * ER_COLUMN_WIDTH, y },
        data: {
          name,
          columns: own.slice(0, ER_MAX_COLUMNS).map(column => ({
            name: column.name,
            type: column.type,
            primary: column.key === 'PRI',
            nullable: column.nullable,
            references: fkColumns.get(`${name}\u0000${column.name}`) || null,
          })),
          hidden: Math.max(0, own.length - ER_MAX_COLUMNS),
        },
      })
      y += heightOf(name) + ER_GAP
    }
  }
  const edges = internal.map(fk => ({
    id: `${fk.table}:${fk.name}`,
    source: fk.table,
    target: fk.references.table,
    label: `${fk.columns.join(', ')} → ${fk.references.columns.join(', ')}`,
    data: { onDelete: fk.onDelete, onUpdate: fk.onUpdate },
  }))
  return { nodes, edges }
}
