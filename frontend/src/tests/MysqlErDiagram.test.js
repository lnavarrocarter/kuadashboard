import { describe, expect, it } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import MysqlErDiagram from '../components/cloud/MysqlErDiagram.vue'

describe('MysqlErDiagram (#532)', () => {
  it('says when a schema has no tables', () => {
    const wrapper = mount(MysqlErDiagram, { props: { schema: { schema: 'empty', columns: [], foreignKeys: [] }, tables: [] } })
    expect(wrapper.find('[data-test="mysql-er-empty"]').exists()).toBe(true)
  })

  it('renders a table node per table on the canvas', async () => {
    globalThis.ResizeObserver ||= class { observe() {} unobserve() {} disconnect() {} }
    const schema = {
      schema: 'shop',
      columns: [{ table: 'customers', name: 'id', position: 1, type: 'bigint', nullable: false, key: 'PRI' }, { table: 'orders', name: 'customer_id', position: 1, type: 'bigint', nullable: false, key: 'MUL' }],
      foreignKeys: [{ name: 'fk', table: 'orders', columns: ['customer_id'], references: { schema: 'shop', table: 'customers', columns: ['id'] } }],
    }
    const wrapper = mount(MysqlErDiagram, { props: { schema, tables: ['customers', 'orders'] }, attachTo: document.body })
    await flushPromises()
    expect(wrapper.find('[data-test="mysql-er-table-customers"]').text()).toContain('PK')
    expect(wrapper.find('[data-test="mysql-er-table-orders"]').text()).toContain('FK')
    wrapper.unmount()
  })
})
