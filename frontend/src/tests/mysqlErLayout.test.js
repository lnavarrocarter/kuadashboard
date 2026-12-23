import { describe, expect, it } from 'vitest'
import { ER_COLUMN_WIDTH, ER_MAX_COLUMNS, layoutErDiagram } from '../lib/mysqlErLayout'

const col = (table, name, position, extra = {}) => ({ table, name, position, type: 'bigint', nullable: false, key: null, ...extra })
const fk = (table, columns, refTable, refColumns, refSchema = 'shop') => ({ name: `fk_${table}_${refTable}`, table, columns, references: { schema: refSchema, table: refTable, columns: refColumns }, onUpdate: 'CASCADE', onDelete: 'RESTRICT' })

describe('MySQL ER layout (#532)', () => {
  it('puts a table one column to the right of every table it references', () => {
    const schema = {
      schema: 'shop',
      columns: [col('customers', 'id', 1, { key: 'PRI' }), col('orders', 'id', 1, { key: 'PRI' }), col('orders', 'customer_id', 2), col('order_items', 'order_id', 1), col('order_items', 'customer_id', 2), col('audit', 'id', 1)],
      foreignKeys: [fk('orders', ['customer_id'], 'customers', ['id']), fk('order_items', ['order_id'], 'orders', ['id']), fk('order_items', ['customer_id'], 'customers', ['id'])],
    }
    const { nodes, edges } = layoutErDiagram(schema, ['audit', 'customers', 'order_items', 'orders', 'totals_view'])
    const x = Object.fromEntries(nodes.map(node => [node.id, node.position.x / ER_COLUMN_WIDTH]))
    expect(x).toEqual({ audit: 0, customers: 0, totals_view: 0, orders: 1, order_items: 2 })
    expect(edges.map(edge => [edge.source, edge.target, edge.label])).toEqual([
      ['orders', 'customers', 'customer_id → id'],
      ['order_items', 'orders', 'order_id → id'],
      ['order_items', 'customers', 'customer_id → id'],
    ])
    const orders = nodes.find(node => node.id === 'orders').data
    expect(orders.columns).toEqual([
      { name: 'id', type: 'bigint', primary: true, nullable: false, references: null },
      { name: 'customer_id', type: 'bigint', primary: false, nullable: false, references: 'customers' },
    ])
    // Tables of one column do not overlap.
    const first = nodes.filter(node => node.position.x === 0).map(node => node.position.y)
    expect(new Set(first).size).toBe(first.length)
  })

  it('survives cycles and self references, and names references to another schema on the column', () => {
    const schema = {
      schema: 'shop',
      columns: [col('a', 'b_id', 1), col('b', 'a_id', 1), col('employees', 'manager_id', 1), col('orders', 'country', 1)],
      foreignKeys: [fk('a', ['b_id'], 'b', ['id']), fk('b', ['a_id'], 'a', ['id']), fk('employees', ['manager_id'], 'employees', ['id']), fk('orders', ['country'], 'countries', ['code'], 'geo')],
    }
    const { nodes, edges } = layoutErDiagram(schema, ['a', 'b', 'employees', 'orders'])
    expect(nodes).toHaveLength(4)
    for (const node of nodes) expect(node.position.x / ER_COLUMN_WIDTH).toBeLessThan(4)
    expect(edges.some(edge => edge.target === 'countries')).toBe(false)
    expect(nodes.find(node => node.id === 'orders').data.columns[0].references).toBe('geo.countries')
    expect(edges.find(edge => edge.source === 'employees').target).toBe('employees')
  })

  it('lists at most a fixed number of columns per table and counts the rest', () => {
    const columns = Array.from({ length: ER_MAX_COLUMNS + 5 }, (_, index) => col('wide', `c${index}`, index + 1))
    const [node] = layoutErDiagram({ schema: 'shop', columns, foreignKeys: [] }, ['wide']).nodes
    expect(node.data.columns).toHaveLength(ER_MAX_COLUMNS)
    expect(node.data.hidden).toBe(5)
  })
})
