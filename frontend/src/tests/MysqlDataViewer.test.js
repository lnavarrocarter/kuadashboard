import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import MysqlDataViewer from '../components/cloud/MysqlDataViewer.vue'
import { settings } from '../composables/useSettings'

const SCHEMAS = [{ name: 'shop' }, { name: 'crm' }]
const TABLES = [{ schema: 'shop', name: 'customers', type: 'table', estimatedRows: 20000 }, { schema: 'shop', name: 'audit', type: 'table' }, { schema: 'crm', name: 'leads', type: 'table' }]
const PAGE = (offset = 0, extra = {}) => ({
  schema: 'shop', table: 'customers', keyKind: 'primary', offset, limit: 100, hasMore: true, readAt: '2026-12-24T12:00:00Z',
  columns: [{ name: 'id', type: 'int', primary: true }, { name: 'email', type: 'varchar(255)', primary: false }, { name: 'prefs', type: 'json', primary: false }],
  rows: [[offset + 1, 'ana@example.com', '{"tier":"vip"}'], [offset + 2, null, null]],
  truncatedCells: [[0, 1, 4000]], binaryCells: [],
  ...extra,
})

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    const call = { url: String(url), body: options.body ? JSON.parse(options.body) : null, headers: options.headers || {} }
    calls.push(call)
    const [status, body] = handler(call)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}

const mountViewer = () => mount(MysqlDataViewer, { props: { profileId: 'p1', schemas: SCHEMAS, tables: TABLES }, attachTo: document.body })

describe('MysqlDataViewer (#557)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

  it('reads a table page by page, sorts by a column and filters with bound values', async () => {
    const calls = respond(call => [200, PAGE(call.body.offset)])
    const wrapper = mountViewer()
    expect(wrapper.find('[data-test="data-empty"]').exists()).toBe(true)
    await wrapper.get('[data-test="data-schema"]').setValue('shop')
    expect(wrapper.get('[data-test="data-table"]').findAll('option').map(option => option.text())).toEqual(['Choose a table', 'customers · ~20,000', 'audit'])
    await wrapper.get('[data-test="data-table"]').setValue('customers')
    await flushPromises()
    expect(calls[0].body).toEqual({ schema: 'shop', table: 'customers', limit: 100, offset: 0, filters: [] })
    expect(calls[0].headers['X-Profile-Id']).toBe('p1')
    const cells = wrapper.get('[data-test="data-grid"]').findAll('tbody tr')[1].findAll('td')
    expect(cells.map(cell => cell.text())).toEqual(['2', '2', 'NULL', 'NULL'])
    expect(wrapper.get('[data-test="data-range"]').text()).toBe('Rows 1–2')

    await wrapper.get('[data-test="data-next"]').trigger('click')
    await flushPromises()
    expect(calls[1].body.offset).toBe(100)
    expect(wrapper.get('[data-test="data-range"]').text()).toBe('Rows 101–102')

    await wrapper.get('[data-test="data-sort-email"]').trigger('click')
    await flushPromises()
    expect(calls[2].body).toMatchObject({ offset: 0, sort: { column: 'email', dir: 'asc' } })
    await wrapper.get('[data-test="data-sort-email"]').trigger('click')
    await flushPromises()
    expect(calls[3].body.sort).toEqual({ column: 'email', dir: 'desc' })

    await wrapper.get('[data-test="data-add-filter"]').trigger('click')
    await wrapper.get('[data-test="data-filter-column-0"]').setValue('email')
    await wrapper.get('[data-test="data-filter-op-0"]').setValue('contains')
    await wrapper.get('[data-test="data-filter-value-0"]').setValue('ana')
    await wrapper.get('[data-test="data-apply"]').trigger('click')
    await flushPromises()
    expect(calls.at(-1).body.filters).toEqual([{ column: 'email', op: 'contains', value: 'ana' }])
  })

  it('shows a cut cell with its full length and pretty JSON, and warns about tables without a key', async () => {
    respond(() => [200, PAGE(0, { keyKind: null })])
    const wrapper = mountViewer()
    await wrapper.get('[data-test="data-schema"]').setValue('shop')
    await wrapper.get('[data-test="data-table"]').setValue('customers')
    await flushPromises()
    expect(wrapper.find('[data-test="data-no-key"]').exists()).toBe(true)
    const first = wrapper.get('[data-test="data-grid"]').findAll('tbody tr')[0].findAll('td')
    await first[2].trigger('click')
    expect(wrapper.get('[data-test="data-cell"]').text()).toContain('showing 15 of 4000 characters')
    await first[3].trigger('click')
    expect(wrapper.get('[data-test="data-cell"] pre').text()).toBe('{\n  "tier": "vip"\n}')
  })

  it('outside the desktop app it says where to see the rows', async () => {
    respond(() => [403, { error: 'Only the KUA desktop app can read the rows of a table', code: 'DESKTOP_REQUIRED' }])
    const wrapper = mountViewer()
    await wrapper.get('[data-test="data-schema"]').setValue('shop')
    await wrapper.get('[data-test="data-table"]').setValue('customers')
    await flushPromises()
    expect(wrapper.get('[data-test="data-desktop"]').text()).toContain('desktop app')
    expect(wrapper.find('[data-test="data-grid"]').exists()).toBe(false)
  })
})
