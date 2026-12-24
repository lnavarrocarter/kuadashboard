import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import MysqlDataViewer from '../components/cloud/MysqlDataViewer.vue'
import { settings } from '../composables/useSettings'

const SCHEMAS = [{ name: 'shop' }, { name: 'crm' }]
const TABLES = [{ schema: 'shop', name: 'customers', type: 'table', estimatedRows: 20000 }, { schema: 'shop', name: 'audit', type: 'table' }, { schema: 'crm', name: 'leads', type: 'table' }]
const PAGE = (offset = 0, extra = {}) => ({
  schema: 'shop', table: 'customers', keyKind: 'primary', primaryKey: ['id'], offset, limit: 100, hasMore: true, readAt: '2026-12-24T12:00:00Z',
  columns: [{ name: 'id', type: 'int', primary: true }, { name: 'email', type: 'varchar(255)', primary: false, nullable: true }, { name: 'prefs', type: 'json', primary: false, nullable: true }],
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

describe('MysqlDataViewer editing (#557)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

  const EDITABLE = (extra = {}) => PAGE(0, { editable: true, writer: 'kua_rw', production: false, truncatedCells: [], ...extra })

  async function openTable(handler) {
    const calls = respond(handler)
    const wrapper = mountViewer()
    await wrapper.get('[data-test="data-schema"]').setValue('shop')
    await wrapper.get('[data-test="data-table"]').setValue('customers')
    await flushPromises()
    return { calls, wrapper }
  }

  it('edits a cell in place, marks it, reviews the statements and applies them, then offers undo', async () => {
    let applied = false
    const { calls, wrapper } = await openTable(call => {
      if (call.url.endsWith('/data/edits/preview')) return [200, { counts: { update: 1, insert: 0, delete: 0 }, statements: [{ op: 'update', sql: 'UPDATE `shop`.`customers` SET `email` = ? WHERE `id` = ? AND `email` <=> ?', params: ['bea@example.com', '1', 'ana@example.com'] }] }]
      if (call.url.endsWith('/data/edits/apply')) { applied = true; return [200, { counts: { update: 1, insert: 0, delete: 0 }, undoId: 'u1' }] }
      if (call.url.endsWith('/data/edits/undo')) return [200, { counts: { update: 1, insert: 0, delete: 0 } }]
      return [200, applied ? EDITABLE({ rows: [[1, 'bea@example.com', null], [2, null, null]] }) : EDITABLE()]
    })
    expect(wrapper.find('[data-test="data-readonly"]').exists()).toBe(false)
    await wrapper.get('[data-test="data-cell-r0-1"]').trigger('dblclick')
    await flushPromises()
    const input = wrapper.get('[data-test="data-inline-input"]')
    await input.setValue('bea@example.com')
    await input.trigger('keydown', { key: 'Enter' })
    expect(wrapper.get('[data-test="data-cell-r0-1"]').classes()).toContain('dv-changed')
    expect(wrapper.get('[data-test="data-pending"]').text()).toContain('1 rows with pending changes')
    // Paging is held while there are pending changes.
    expect(wrapper.get('[data-test="data-next"]').attributes('disabled')).toBeDefined()

    await wrapper.get('[data-test="data-preview"]').trigger('click')
    await flushPromises()
    expect(calls.find(call => call.url.endsWith('/preview')).body.edits).toEqual([{ op: 'update', key: { id: '1' }, set: { email: 'bea@example.com' }, original: { id: '1', email: 'ana@example.com', prefs: '{"tier":"vip"}' } }])
    expect(wrapper.get('[data-test="data-statements"]').text()).toContain("'bea@example.com'")

    await wrapper.get('[data-test="data-apply-changes"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="data-review"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="data-pending"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="data-applied"]').text()).toContain('1 changes applied')
    await wrapper.get('[data-test="data-undo"]').trigger('click')
    await flushPromises()
    expect(calls.find(call => call.url.endsWith('/undo')).body).toEqual({ undoId: 'u1' })
  })

  it('adds, deletes and reverts rows; Ctrl+Z takes back the last change; Discard clears everything', async () => {
    const { wrapper } = await openTable(() => [200, EDITABLE()])
    await wrapper.get('[data-test="data-add-row"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="data-row-n0"]').classes()).toContain('dv-new')
    await wrapper.get('[data-test="data-inline-input"]').trigger('keydown', { key: 'Escape' })
    await wrapper.get('[data-test="data-row-r1"] .dv-num').trigger('click')
    await wrapper.get('[data-test="data-delete-rows"]').trigger('click')
    expect(wrapper.get('[data-test="data-row-r1"]').classes()).toContain('dv-removed')
    // The new row (green, still empty) and the deleted one.
    expect(wrapper.get('[data-test="data-pending"]').text()).toContain('2 rows')
    await wrapper.get('[data-test="data-viewer"]').trigger('keydown', { key: 'z', ctrlKey: true })
    expect(wrapper.get('[data-test="data-row-r1"]').classes()).not.toContain('dv-removed')
    // Ctrl+Z again removes the empty new row.
    await wrapper.get('[data-test="data-viewer"]').trigger('keydown', { key: 'z', ctrlKey: true })
    expect(wrapper.find('[data-test="data-row-n0"]').exists()).toBe(false)
    await wrapper.get('[data-test="data-cell-r0-1"]').trigger('click')
    await wrapper.get('[data-test="data-set-null"]').trigger('click')
    expect(wrapper.get('[data-test="data-cell-r0-1"]').text()).toBe('NULL')
    await wrapper.get('[data-test="data-discard"]').trigger('click')
    expect(wrapper.get('[data-test="data-cell-r0-1"]').text()).toContain('ana@example.com')
  })

  it('JSON is edited in the detail editor and refused while invalid; production asks for the table name', async () => {
    const { calls, wrapper } = await openTable(call => {
      if (call.url.endsWith('/preview')) return [200, { counts: { update: 1, insert: 0, delete: 0 }, statements: [] }]
      if (call.url.endsWith('/apply')) return [409, { error: 'Row 1 changed since it was read', code: 'row_changed' }]
      return [200, EDITABLE({ production: true })]
    })
    await wrapper.get('[data-test="data-cell-r0-2"]').trigger('dblclick')
    await flushPromises()
    const editor = wrapper.get('[data-test="data-long-input"]')
    await editor.setValue('{"tier": ')
    expect(wrapper.find('[data-test="data-json-invalid"]').exists()).toBe(true)
    expect(wrapper.get('[data-test="data-long-save"]').attributes('disabled')).toBeDefined()
    await editor.setValue('{"tier": "gold"}')
    await wrapper.get('[data-test="data-long-save"]').trigger('click')
    await wrapper.get('[data-test="data-preview"]').trigger('click')
    await flushPromises()
    expect(calls.find(call => call.url.endsWith('/preview')).body.edits[0].set).toEqual({ prefs: '{"tier":"gold"}' })
    const apply = wrapper.get('[data-test="data-apply-changes"]')
    expect(apply.attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="data-confirm"]').setValue('customers')
    expect(apply.attributes('disabled')).toBeUndefined()
    await apply.trigger('click')
    await flushPromises()
    expect(calls.find(call => call.url.endsWith('/apply')).body.confirm).toBe('customers')
    expect(wrapper.get('[data-test="data-apply-error"]').text()).toContain('changed since it was read')
    expect(wrapper.find('[data-test="data-discard-reload"]').exists()).toBe(true)
  })

  it('says why a table cannot be edited', async () => {
    const { wrapper } = await openTable(() => [200, PAGE(0, { editable: false, writer: null })])
    expect(wrapper.get('[data-test="data-readonly"]').text()).toContain('add a write user')
    expect(wrapper.find('[data-test="data-add-row"]').exists()).toBe(false)
  })
})
