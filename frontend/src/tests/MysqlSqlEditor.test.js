import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import MysqlSqlEditor from '../components/cloud/MysqlSqlEditor.vue'
import { settings } from '../composables/useSettings'

const SCHEMAS = [{ name: 'information_schema' }, { name: 'tienda' }]
const TABLES = [{ schema: 'tienda', name: 'customers', type: 'table' }, { schema: 'tienda', name: 'orders', type: 'table' }]
const COLUMNS = { columns: { available: true, items: [{ table: 'customers', name: 'id', type: 'int' }, { table: 'customers', name: 'email', type: 'varchar(255)' }, { table: 'orders', name: 'total', type: 'decimal' }] } }

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    const call = { url: String(url), method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null, headers: options.headers || {} }
    calls.push(call)
    const [status, body] = call.url.includes('/schemas/') ? [200, COLUMNS] : handler(call)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}
const ANSWER = (rows = [[1, 'ana@example.com'], [2, null]]) => ({ statement: 'select', columns: [{ name: 'id' }, { name: 'email' }], rows, rowCount: rows.length, truncated: false, elapsedMs: 4, limit: 100 })
const mountEditor = () => mount(MysqlSqlEditor, { props: { profileId: 'p1', schemas: SCHEMAS, tables: TABLES }, attachTo: document.body })
const queries = calls => calls.filter(call => call.url.endsWith('/data/query'))

describe('MysqlSqlEditor (#560)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en'; localStorage.clear() })
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

  it('runs the statement under the cursor with Ctrl+Enter in the chosen schema, and shows the rows', async () => {
    const calls = respond(() => [200, ANSWER()])
    const wrapper = mountEditor()
    await flushPromises()
    expect(wrapper.get('[data-test="sql-schema"]').element.value).toBe('tienda')
    const input = wrapper.get('[data-test="sql-input"]')
    await input.setValue('SELECT 1;\nSELECT id, email FROM customers;')
    input.element.selectionStart = input.element.selectionEnd = 15
    await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
    await flushPromises()
    expect(queries(calls)[0].body).toEqual({ sql: 'SELECT id, email FROM customers', schema: 'tienda', limit: 100 })
    expect(wrapper.get('[data-test="sql-rowcount"]').text()).toBe('2 rows')
    const cells = wrapper.get('[data-test="sql-grid"]').findAll('tbody tr')[1].findAll('td')
    expect(cells.map(cell => cell.text())).toEqual(['2', '2', 'NULL'])
    expect(wrapper.get('[data-test="sql-status"]').text()).toContain('Statement 2 of 2')
  })

  it('runs all statements in order, one result tab each, and stops at the first error', async () => {
    const calls = respond(call => (call.body.sql.includes('nope') ? [422, { error: "Unknown column 'nope'", code: 'query_failed' }] : [200, ANSWER()]))
    const wrapper = mountEditor()
    await flushPromises()
    await wrapper.get('[data-test="sql-input"]').setValue('SELECT 1; SELECT nope FROM t; SELECT 3')
    await wrapper.get('[data-test="sql-run-all"]').trigger('click')
    await flushPromises()
    expect(queries(calls).map(call => call.body.sql)).toEqual(['SELECT 1', 'SELECT nope FROM t'])
    expect(wrapper.find('[data-test="sql-result-tab-1"]').classes()).toContain('error')
    expect(wrapper.get('[data-test="sql-error"]').text()).toContain("Unknown column 'nope'")
  })

  it('keeps the draft and a history per connection on this computer', async () => {
    respond(() => [200, ANSWER()])
    const wrapper = mountEditor()
    await flushPromises()
    await wrapper.get('[data-test="sql-input"]').setValue('SELECT 42')
    await wrapper.get('[data-test="sql-run"]').trigger('click')
    await flushPromises()
    await new Promise(resolve => setTimeout(resolve, 350))
    expect(JSON.parse(localStorage.getItem('kua.sqlEditor.draft.p1'))).toEqual({ text: 'SELECT 42', schema: 'tienda' })
    expect(JSON.parse(localStorage.getItem('kua.sqlEditor.history.p1'))[0]).toMatchObject({ sql: 'SELECT 42', ok: true, rows: 2, schema: 'tienda' })
    wrapper.unmount()

    const again = mountEditor()
    await flushPromises()
    expect(again.get('[data-test="sql-input"]').element.value).toBe('SELECT 42')
    await again.get('[data-test="sql-history-toggle"]').trigger('click')
    expect(again.get('[data-test="sql-history-0"]').text()).toContain('SELECT 42')
    await again.get('[data-test="sql-input"]').setValue('')
    await again.get('[data-test="sql-history-0"]').trigger('click')
    expect(again.get('[data-test="sql-input"]').element.value).toBe('SELECT 42')
  })

  it('completes tables, columns by alias and snippets from the catalog', async () => {
    respond(() => [200, ANSWER()])
    const wrapper = mountEditor()
    await flushPromises()
    const input = wrapper.get('[data-test="sql-input"]')
    await input.setValue('SELECT * FROM cu')
    input.element.selectionStart = input.element.selectionEnd = 16
    await input.trigger('input', { data: 'u' })
    expect(wrapper.get('[data-test="sql-suggest"]').text()).toContain('customers')
    await input.trigger('keydown', { key: 'Tab' })
    await flushPromises()
    expect(input.element.value).toBe('SELECT * FROM customers')

    await input.setValue('SELECT c. FROM customers c')
    input.element.selectionStart = input.element.selectionEnd = 9
    await input.trigger('input', { data: '.' })
    const labels = wrapper.get('[data-test="sql-suggest"]').findAll('.sq-label').map(item => item.text())
    expect(labels).toEqual(['id', 'email'])

    await input.setValue('cnt')
    input.element.selectionStart = input.element.selectionEnd = 3
    await input.trigger('input', { data: 't' })
    await input.trigger('keydown', { key: 'Enter' })
    await flushPromises()
    expect(input.element.value).toBe('SELECT count(*)\nFROM customers')
  })

  it('says the editor needs the desktop app', async () => {
    respond(() => [403, { error: 'desktop only', code: 'DESKTOP_REQUIRED' }])
    const wrapper = mountEditor()
    await flushPromises()
    await wrapper.get('[data-test="sql-input"]').setValue('SELECT 1')
    await wrapper.get('[data-test="sql-run"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="sql-desktop"]').exists()).toBe(true)
  })
})
