import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import DatabaseWorkspace from '../components/cloud/DatabaseWorkspace.vue'
import { settings } from '../composables/useSettings'
import { useEnvStore } from '../stores/useEnvStore'

const PROFILES = [
  { id: 'p1', name: 'Shop prod', provider: 'mysql', category: 'Shop' },
  { id: 'p2', name: 'Analytics', provider: 'mysql', category: 'Shop' },
  { id: 'p3', name: 'Legacy', provider: 'mysql', category: '' },
]
const OVERVIEWS = {
  p1: {
    server: { engine: 'mysql', version: '8.4.3' }, policy: { production: true, level: 1 },
    schemas: { available: true, items: [{ name: 'information_schema' }, { name: 'shop' }] },
    tables: { available: true, items: [{ schema: 'shop', name: 'customers', type: 'table', estimatedRows: 20000 }, { schema: 'shop', name: 'orders', type: 'table' }, { schema: 'shop', name: 'order_totals', type: 'view' }, { schema: 'information_schema', name: 'TABLES', type: 'view' }] },
  },
  p2: {
    server: { engine: 'postgres', version: '17.2' }, policy: { production: false, level: 1 },
    schemas: { available: true, items: [{ name: 'public' }] },
    tables: { available: true, items: [{ schema: 'public', name: 'events', type: 'table' }, { schema: 'public', name: 'customers_daily', type: 'table' }] },
  },
}
const DETAIL = { schema: 'shop', columns: { available: true, items: [{ table: 'customers', name: 'id', type: 'int', position: 1, nullable: false, key: 'PRI' }, { table: 'customers', name: 'email', type: 'varchar(255)', position: 2, nullable: true }] }, indexes: { available: true, items: [] }, foreignKeys: { available: true, items: [] } }
const PAGE = () => ({
  schema: 'shop', table: 'customers', keyKind: 'primary', primaryKey: ['id'], offset: 0, limit: 100, hasMore: false, readAt: '2026-12-24T12:00:00Z',
  columns: [{ name: 'id', type: 'int', primary: true }, { name: 'email', type: 'varchar(255)', primary: false, nullable: true }],
  rows: [[1, 'ana@example.com'], [2, null]], truncatedCells: [], binaryCells: [], editable: true, writer: 'kua_rw', production: false,
})

function respond(extra = () => null) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    const call = { url: String(url), method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null, headers: options.headers || {} }
    calls.push(call)
    const profile = call.headers['X-Profile-Id']
    let answer = extra(call)
    if (!answer && call.url.includes('/overview')) answer = OVERVIEWS[profile] ? [200, OVERVIEWS[profile]] : [503, { error: 'Connection refused', code: 'unreachable' }]
    if (!answer && call.url.includes('/schemas/')) answer = [200, DETAIL]
    if (!answer && call.url.endsWith('/data/rows')) answer = [200, PAGE()]
    const [status, body] = answer || [404, { error: 'not found' }]
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}
const overviews = calls => calls.filter(call => call.url.includes('/overview')).map(call => call.headers['X-Profile-Id'])
const key = (event, options = {}) => window.dispatchEvent(new KeyboardEvent('keydown', { key: event, ctrlKey: true, bubbles: true, cancelable: true, ...options }))

let mounted = []
function mountWorkspace(props = {}) {
  useEnvStore().profiles = PROFILES
  const wrapper = mount(DatabaseWorkspace, { props, attachTo: document.body })
  mounted.push(wrapper)
  return wrapper
}

describe('DatabaseWorkspace (#560)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en'; localStorage.clear() })
  afterEach(() => {
    for (const wrapper of mounted) { try { wrapper.unmount() } catch { /* already unmounted */ } }
    mounted = []
    vi.restoreAllMocks()
    document.body.innerHTML = ''
  })

  it('lists every connection by group, and reads a connection only when it is opened', async () => {
    const calls = respond()
    const wrapper = mountWorkspace()
    await flushPromises()
    expect(overviews(calls)).toEqual([])
    const groups = wrapper.findAll('.dbw-group-name').map(item => item.text())
    expect(groups).toEqual(['Shop', 'No group'])
    expect(wrapper.findAll('.dbw-row-conn').map(row => row.find('.dbw-name').text())).toEqual(['Analytics', 'Shop prod', 'Legacy'])

    await wrapper.get('[data-test="dbw-conn-p1"]').trigger('click')
    await flushPromises()
    expect(overviews(calls)).toEqual(['p1'])
    expect(wrapper.get('[data-test="dbw-status-p1"]').classes()).toContain('st-ready')
    expect(wrapper.get('[data-test="dbw-conn-p1"]').text()).toContain('MY')
    expect(wrapper.get('[data-test="dbw-conn-p1"]').text()).toContain('PROD')
    // System schemas go last.
    expect(wrapper.findAll('.dbw-row-schema').map(row => row.find('.dbw-name').text())).toEqual(['shop', 'information_schema'])
    await wrapper.get('[data-test="dbw-schema-p1-shop"]').trigger('click')
    expect(wrapper.findAll('.dbw-row-table').map(row => row.find('.dbw-name').text())).toEqual(['customers', 'orders', 'order_totals'])
    expect(wrapper.get('[data-test="dbw-table-p1-shop-customers"]').text()).toContain('~20.0k')

    // A connection that cannot be reached says why and can be retried.
    await wrapper.get('[data-test="dbw-conn-p3"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="dbw-status-p3"]').classes()).toContain('st-error')
    expect(wrapper.get('[data-test="dbw-error-p3"]').text()).toContain('Connection refused')
  })

  it('filters tables across the loaded connections and marks the match', async () => {
    respond()
    const wrapper = mountWorkspace()
    await wrapper.get('[data-test="dbw-conn-p1"]').trigger('click')
    await wrapper.get('[data-test="dbw-conn-p2"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="dbw-filter"]').setValue('custom')
    const tables = wrapper.findAll('.dbw-row-table')
    expect(tables.map(row => row.attributes('data-test'))).toEqual(['dbw-table-p2-public-customers_daily', 'dbw-table-p1-shop-customers'])
    expect(tables[1].find('b').text()).toBe('custom')
    await wrapper.get('[data-test="dbw-filter"]').setValue('zzz')
    expect(wrapper.find('[data-test="dbw-no-match"]').exists()).toBe(true)
  })

  it('opens a table in a tab once, and the tabs come back after a restart', async () => {
    const calls = respond()
    const wrapper = mountWorkspace()
    await wrapper.get('[data-test="dbw-conn-p1"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="dbw-schema-p1-shop"]').trigger('click')
    await wrapper.get('[data-test="dbw-table-p1-shop-customers"]').trigger('click')
    await flushPromises()
    expect(calls.find(call => call.url.endsWith('/data/rows')).body).toMatchObject({ schema: 'shop', table: 'customers' })
    const panel = wrapper.get('[data-test="dbw-panel-data:p1:shop:customers"]')
    expect(panel.get('[data-test="data-locked"]').text()).toBe('shop.customers')
    expect(panel.find('[data-test="data-table"]').exists()).toBe(false)
    await wrapper.get('[data-test="dbw-table-p1-shop-customers"]').trigger('click')
    expect(wrapper.findAll('.dbw-tab')).toHaveLength(1)

    // Right-click: structure, and a query on the table.
    await wrapper.get('[data-test="dbw-table-p1-shop-customers"]').trigger('contextmenu', { clientX: 10, clientY: 10 })
    await wrapper.get('[data-test="dbw-menu-structure"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="dbw-panel-structure:p1:shop:customers"]').get('[data-test="mysql-columns"]').text()).toContain('email')
    await wrapper.get('[data-test="dbw-table-p1-shop-customers"]').trigger('contextmenu', { clientX: 10, clientY: 10 })
    await wrapper.get('[data-test="dbw-menu-query"]').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.dbw-tab').map(tab => tab.find('.dbw-tab-label').text())).toEqual(['customers', 'customers · structure', 'Query 1'])
    expect(wrapper.get('[data-test="sql-input"]').element.value).toBe('SELECT *\nFROM `customers`\nLIMIT 100;')
    wrapper.unmount()
    mounted = mounted.filter(item => item !== wrapper)

    const again = mountWorkspace()
    await flushPromises()
    expect(again.findAll('.dbw-tab').map(tab => tab.find('.dbw-tab-label').text())).toEqual(['customers', 'customers · structure', 'Query 1'])
    expect(again.find('.dbw-tab.active').text()).toContain('Query 1')
    // The tree stays open where it was.
    expect(again.find('[data-test="dbw-table-p1-shop-orders"]').exists()).toBe(true)
  })

  it('finds a table in any loaded connection with Ctrl+P', async () => {
    respond()
    const wrapper = mountWorkspace()
    await wrapper.get('[data-test="dbw-conn-p2"]').trigger('click')
    await flushPromises()
    key('p')
    await flushPromises()
    const input = wrapper.get('[data-test="dbw-finder-input"]')
    // Connections not read yet can be loaded from the finder.
    expect(wrapper.find('[data-test="dbw-find-load:p1"]').exists()).toBe(true)
    await wrapper.get('[data-test="dbw-find-load:p1"]').trigger('click')
    await flushPromises()
    await input.setValue('cust')
    expect(wrapper.findAll('.dbw-finder-list li').map(item => item.attributes('data-test'))).toEqual(['dbw-find-p1:shop.customers', 'dbw-find-p2:public.customers_daily', 'dbw-find-load:p3'])
    await input.trigger('keydown', { key: 'ArrowDown' })
    await input.trigger('keydown', { key: 'Enter', shiftKey: true })
    await flushPromises()
    expect(wrapper.find('[data-test="dbw-finder"]').exists()).toBe(false)
    expect(wrapper.find('.dbw-tab.active').text()).toContain('customers_daily · structure')
  })

  it('asks before Ctrl+W closes a tab with pending changes, and Ctrl+S opens their review', async () => {
    const calls = respond(call => (call.url.endsWith('/edits/preview') ? [200, { statements: [{ op: 'update', sql: 'UPDATE `shop`.`customers` SET `email` = ? WHERE `id` = ?', params: ['bea@example.com', '1'] }], counts: { update: 1 } }] : null))
    const wrapper = mountWorkspace()
    await wrapper.get('[data-test="dbw-conn-p1"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="dbw-schema-p1-shop"]').trigger('click')
    await wrapper.get('[data-test="dbw-table-p1-shop-customers"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="data-cell-r0-1"]').trigger('dblclick')
    await flushPromises()
    const input = wrapper.get('[data-test="data-inline-input"]')
    await input.setValue('bea@example.com')
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(wrapper.find('[data-test="dbw-dirty-data:p1:shop:customers"]').exists()).toBe(true)

    key('w')
    await flushPromises()
    expect(wrapper.find('[data-test="dbw-close-confirm"]').exists()).toBe(true)
    await wrapper.get('[data-test="dbw-close-cancel"]').trigger('click')
    expect(wrapper.findAll('.dbw-tab')).toHaveLength(1)

    key('s')
    await flushPromises()
    expect(calls.some(call => call.url.endsWith('/edits/preview'))).toBe(true)
    expect(wrapper.find('[data-test="data-review"]').exists()).toBe(true)
    await wrapper.get('[data-test="data-review"]').trigger('click')

    key('w')
    await flushPromises()
    await wrapper.get('[data-test="dbw-close-discard"]').trigger('click')
    expect(wrapper.findAll('.dbw-tab')).toHaveLength(0)
    expect(wrapper.find('[data-test="dbw-welcome"]').exists()).toBe(true)
  })

  it('closes a query tab and its draft, and ignores the shortcuts while hidden', async () => {
    respond()
    const wrapper = mountWorkspace()
    await wrapper.get('[data-test="dbw-conn-p2"]').trigger('dblclick')
    await flushPromises()
    const tab = wrapper.get('.dbw-tab')
    const id = tab.attributes('data-test').replace('dbw-tab-', '')
    expect(wrapper.get('[data-test="sql-schema"]').element.value).toBe('public')
    await wrapper.get('[data-test="sql-input"]').setValue('SELECT 1')
    localStorage.setItem(`kua.sqlEditor.draft.p2.${id}`, JSON.stringify({ text: 'SELECT 1', schema: 'public' }))

    await wrapper.setProps({ active: false })
    key('w')
    key('p')
    await flushPromises()
    expect(wrapper.findAll('.dbw-tab')).toHaveLength(1)
    expect(wrapper.find('[data-test="dbw-finder"]').exists()).toBe(false)

    await wrapper.setProps({ active: true })
    key('w')
    await flushPromises()
    expect(wrapper.findAll('.dbw-tab')).toHaveLength(0)
    expect(localStorage.getItem(`kua.sqlEditor.draft.p2.${id}`)).toBe(null)
  })
})
