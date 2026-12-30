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
    // The value of a cell opens beside the rows.
    await cells[1].trigger('click')
    expect(wrapper.get('.sq-out.with-cell > [data-test="sql-cell"]').exists()).toBe(true)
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

  const PREVIEW = (extra = {}) => ({
    op: 'update', rows: 2, schema: 'tienda', table: 'customers', primaryKey: ['id'], columns: ['id', 'email'], writer: 'kua_rw', production: false, undo: true, noWhere: false,
    before: [['1', 'ana@example.com'], ['2', 'bea@example.com']], after: [['2', 'x@example.com'], ['1', 'x@example.com']], ...extra,
  })
  const writes = calls => calls.filter(call => call.url.includes('/data/sql/') || call.url.endsWith('/edits/undo'))

  it('reviews a write before applying it, applies it at the reviewed count, and undoes it', async () => {
    const calls = respond(call => {
      if (call.url.endsWith('/data/sql/preview')) return [200, PREVIEW()]
      if (call.url.endsWith('/data/sql/apply')) return [200, { op: 'update', rows: 2, schema: 'tienda', table: 'customers', undoId: 'u1' }]
      if (call.url.endsWith('/edits/undo')) return [200, { counts: { update: 2 } }]
      return [200, ANSWER()]
    })
    const wrapper = mountEditor()
    await flushPromises()
    const input = wrapper.get('[data-test="sql-input"]')
    await input.setValue("UPDATE customers SET email = 'x@example.com' WHERE id IN (1, 2)")
    await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
    await flushPromises()
    expect(writes(calls).map(call => call.url.split('/mysql/')[1])).toEqual(['data/sql/preview'])
    expect(queries(calls)).toHaveLength(0)
    expect(wrapper.get('[data-test="sql-review-count"]').text()).toBe('Updates 2 rows')
    // The after rows are matched to the before rows by key: only the email changed.
    const after = wrapper.get('[data-test="sql-review-after"]').findAll('tbody tr')
    expect(after[0].findAll('td').map(cell => cell.classes().includes('sq-changed'))).toEqual([false, true])

    await wrapper.get('[data-test="sql-review-apply"]').trigger('click')
    await flushPromises()
    expect(calls.find(call => call.url.endsWith('/data/sql/apply')).body).toEqual({ sql: "UPDATE customers SET email = 'x@example.com' WHERE id IN (1, 2)", schema: 'tienda', expect: 2 })
    expect(wrapper.find('[data-test="sql-review"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="sql-written-text"]').text()).toBe('2 rows updated in tienda.customers')
    // Only SQLite answers say whether KUA copied the file first.
    expect(wrapper.find('[data-test="sql-backup"]').exists()).toBe(false)

    await wrapper.get('[data-test="sql-undo"]').trigger('click')
    await flushPromises()
    expect(calls.find(call => call.url.endsWith('/edits/undo')).body).toEqual({ undoId: 'u1' })
    expect(wrapper.find('[data-test="sql-undone"]').exists()).toBe(true)
  })

  it('names the copy of a SQLite file KUA took before the change (#549)', async () => {
    respond(call => {
      if (call.url.endsWith('/data/sql/preview')) return [200, PREVIEW()]
      if (call.url.endsWith('/data/sql/apply')) return [200, { op: 'update', rows: 2, schema: 'main', table: 'customers', undoId: 'u1', backup: '/home/me/.kuadashboard/sqlite-backups/app.db.1a2b.db' }]
      return [200, ANSWER()]
    })
    const wrapper = mountEditor()
    await flushPromises()
    const input = wrapper.get('[data-test="sql-input"]')
    await input.setValue("UPDATE customers SET email = 'x@example.com' WHERE id IN (1, 2)")
    await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
    await flushPromises()
    await wrapper.get('[data-test="sql-review-apply"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="sql-backup"]').text()).toContain('sqlite-backups/app.db.1a2b.db')
    wrapper.unmount()
  })

  it('asks for the table name on production and reviews again when the rows changed', async () => {
    let applied = 0
    const calls = respond(call => {
      if (call.url.endsWith('/data/sql/preview')) return [200, PREVIEW({ op: 'delete', rows: 1, production: true, noWhere: false, before: [['3', 'c@example.com']], after: [] })]
      if (call.url.endsWith('/data/sql/apply')) { applied += 1; return [409, { error: 'The statement now touches 2 rows, not the 1 the review showed', code: 'row_changed' }] }
      return [200, ANSWER()]
    })
    const wrapper = mountEditor()
    await flushPromises()
    await wrapper.get('[data-test="sql-input"]').setValue('DELETE FROM customers WHERE id = 3')
    await wrapper.get('[data-test="sql-run"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="sql-review-deleted"]').text()).toContain('c@example.com')
    expect(wrapper.get('[data-test="sql-review-apply"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="sql-review-confirm"]').setValue('customers')
    await wrapper.get('[data-test="sql-review-apply"]').trigger('click')
    await flushPromises()
    expect(applied).toBe(1)
    expect(calls.find(call => call.url.endsWith('/data/sql/apply')).body.confirm).toBe('customers')
    expect(wrapper.get('[data-test="sql-review-error"]').text()).toContain('now touches 2 rows')
    expect(wrapper.get('[data-test="sql-review-apply"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="sql-review-again"]').trigger('click')
    await flushPromises()
    expect(calls.filter(call => call.url.endsWith('/data/sql/preview'))).toHaveLength(2)
    expect(wrapper.get('[data-test="sql-review-confirm"]').element.value).toBe('customers')
  })

  it('runs writes one at a time: Run all stops at a write without sending it', async () => {
    const calls = respond(() => [200, ANSWER()])
    const wrapper = mountEditor()
    await flushPromises()
    await wrapper.get('[data-test="sql-input"]').setValue('SELECT 1; DELETE FROM customers; SELECT 2')
    await wrapper.get('[data-test="sql-run-all"]').trigger('click')
    await flushPromises()
    expect(queries(calls).map(call => call.body.sql)).toEqual(['SELECT 1'])
    expect(writes(calls)).toHaveLength(0)
    expect(wrapper.get('[data-test="sql-error"]').text()).toContain('A write runs on its own')
  })
})

describe('MysqlSqlEditor on MongoDB (#623)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en'; localStorage.clear() })
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

  const MONGO_DETAIL = { database: 'shop', collections: [{ name: 'orders', type: 'collection', structure: { fields: [{ path: 'status', types: { string: 20 } }, { path: 'customer.email', types: { string: 20 } }] } }] }
  function respondMongo(handler) {
    const calls = []
    global.fetch = vi.fn((url, options = {}) => {
      const call = { url: String(url), method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null, headers: options.headers || {} }
      calls.push(call)
      const [status, body] = call.url.includes('/schemas/') ? [200, MONGO_DETAIL] : handler(call)
      return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
    })
    return calls
  }
  const DOCS = { statement: 'find', database: 'shop', collection: 'orders', columns: [{ name: '_id' }, { name: 'status' }], rows: [['{"$oid":"65a1b2c3d4e5f60718293a4b"}', 'open']], documents: [{ _id: { $oid: '65a1b2c3d4e5f60718293a4b' }, status: 'open' }], rowCount: 1, truncated: false, elapsedMs: 3, limit: 100 }
  const mountMongo = () => mount(MysqlSqlEditor, { props: { profileId: 'mg', engine: 'mongo', schemas: [{ name: 'admin' }, { name: 'shop' }], tables: [] }, attachTo: document.body })

  it('runs the statement under the cursor in the chosen database, with a table and a JSON view', async () => {
    const calls = respondMongo(() => [200, DOCS])
    const wrapper = mountMongo()
    await flushPromises()
    // admin, config and local are system databases: the editor starts on the first other one.
    expect(wrapper.get('[data-test="sql-schema"]').element.value).toBe('shop')
    const input = wrapper.get('[data-test="sql-input"]')
    await input.setValue('db.orders.countDocuments({})\ndb.orders.find({ status: "open" })\n  .limit(5)')
    input.element.selectionStart = input.element.selectionEnd = 40
    await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
    await flushPromises()
    expect(queries(calls)[0].body).toEqual({ sql: 'db.orders.find({ status: "open" })\n  .limit(5)', schema: 'shop', limit: 100 })
    expect(wrapper.get('[data-test="sql-rowcount"]').text()).toBe('1 documents')
    expect(wrapper.get('[data-test="sql-grid"]').findAll('tbody td').map(cell => cell.text())).toEqual(['1', '{"$oid":"65a1b2c3d4e5f60718293a4b"}', 'open'])
    await wrapper.get('[data-test="sql-view-json"]').trigger('click')
    expect(JSON.parse(wrapper.get('[data-test="sql-json"]').text())).toEqual(DOCS.documents)
    expect(wrapper.get('[data-test="sql-status"]').text()).toContain('Statement 2 of 2')
  })

  it('Explain sends the statement with explain and shows the plan as JSON; use switches the database', async () => {
    const calls = respondMongo(call => {
      if (call.body.explain) return [200, { statement: 'explain', database: 'shop', collection: 'orders', plan: { queryPlanner: { winningPlan: { stage: 'IXSCAN' } } }, documents: [{ queryPlanner: { winningPlan: { stage: 'IXSCAN' } } }], columns: [{ name: 'plan' }], rows: [['{}']], rowCount: 1, truncated: false, elapsedMs: 2, limit: 100 }]
      if (call.body.sql.startsWith('use')) return [200, { statement: 'use', database: 'admin', columns: [], rows: [], documents: [], rowCount: 0, truncated: false, elapsedMs: 0, limit: 100 }]
      return [200, DOCS]
    })
    const wrapper = mountMongo()
    await flushPromises()
    await wrapper.get('[data-test="sql-input"]').setValue('db.orders.find({ status: "open" })')
    await wrapper.get('[data-test="sql-explain"]').trigger('click')
    await flushPromises()
    expect(queries(calls)[0].body).toMatchObject({ explain: true, schema: 'shop' })
    expect(wrapper.get('[data-test="sql-plan"]').text()).toBe('Query plan')
    expect(wrapper.get('[data-test="sql-json"]').text()).toContain('IXSCAN')
    await wrapper.get('[data-test="sql-input"]').setValue('use admin')
    await wrapper.get('[data-test="sql-run"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="sql-schema"]').element.value).toBe('admin')
    expect(wrapper.get('[data-test="sql-use"]').text()).toBe('Now on database admin')
  })

  it('completes collections after db., methods after a collection, and the sampled fields', async () => {
    respondMongo(() => [200, DOCS])
    const wrapper = mountMongo()
    await flushPromises()
    const input = wrapper.get('[data-test="sql-input"]')
    const type = async (value, data) => {
      await input.setValue(value)
      input.element.selectionStart = input.element.selectionEnd = value.length
      await input.trigger('input', { data })
      return wrapper.findAll('[data-test="sql-suggest"] li .sq-label').map(item => item.text())
    }
    expect(await type('db.', '.')).toContain('orders')
    expect(await type('db.orders.', '.')).toEqual(expect.arrayContaining(['find', 'aggregate', 'countDocuments']))
    expect(await type('db.orders.find({ cu', 'u')).toContain('customer.email')
    expect(await type('db.orders.aggregate([{ $gr', 'r')).toContain('$group')
    // A field with a dot goes in quotes as a key.
    await type('db.orders.find({ cu', 'u')
    await input.trigger('keydown', { key: 'Tab' })
    await flushPromises()
    expect(input.element.value).toBe("db.orders.find({ 'customer.email'")
  })
})

describe('MysqlSqlEditor on Redis and Valkey (#624)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en'; localStorage.clear() })
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

  const mountRedis = () => mount(MysqlSqlEditor, { props: { profileId: 'rd', engine: 'redis', schemas: [{ name: 'db0' }, { name: 'db3' }], tables: [], initialSchema: 'db3' }, attachTo: document.body })
  const SCAN = cursor => ({ statement: 'SCAN', reply: 'scan', cursor, columns: [{ name: 'key' }], rows: [['user:1'], ['user:2']], rowCount: 2, truncated: false, elapsedMs: 1, limit: 100, database: 'db3' })

  it('runs the command on the cursor\'s line in the tab\'s database, and follows a SCAN cursor', async () => {
    const calls = respond(call => [200, call.body.sql.startsWith('SCAN 0') ? SCAN('42') : SCAN('0')])
    const wrapper = mountRedis()
    await flushPromises()
    expect(wrapper.get('[data-test="sql-schema"]').element.value).toBe('db3')
    expect(calls.some(call => call.url.includes('/schemas/')), 'no catalog to read').toBe(false)
    const input = wrapper.get('[data-test="sql-input"]')
    await input.setValue('# keys\nGET user:1\nSCAN 0 MATCH user:* COUNT 100')
    input.element.selectionStart = input.element.selectionEnd = input.element.value.length
    await input.trigger('keydown', { key: 'Enter', ctrlKey: true })
    await flushPromises()
    expect(queries(calls)[0].body).toEqual({ sql: 'SCAN 0 MATCH user:* COUNT 100', schema: 'db3', limit: 100 })
    expect(wrapper.get('[data-test="sql-rowcount"]').text()).toBe('2 items')
    expect(wrapper.get('[data-test="sql-cursor"]').text()).toContain('cursor 42')
    await wrapper.get('[data-test="sql-next-page"]').trigger('click')
    await flushPromises()
    expect(queries(calls)[1].body.sql).toBe('SCAN 42 MATCH user:* COUNT 100')
    expect(wrapper.get('[data-test="sql-cursor"]').text()).toContain('scan complete')
    expect(wrapper.find('[data-test="sql-next-page"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="sql-status"]').text()).toContain('one command per line')
  })

  it('SELECT moves the tab to that database, even one the tree does not list', async () => {
    respond(() => [200, { statement: 'select', database: 'db5', columns: [], rows: [], rowCount: 0, truncated: false, elapsedMs: 0, limit: 100 }])
    const wrapper = mountRedis()
    await flushPromises()
    await wrapper.get('[data-test="sql-input"]').setValue('SELECT 5')
    await wrapper.get('[data-test="sql-run"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="sql-schema"]').element.value).toBe('db5')
    expect(wrapper.get('[data-test="sql-use"]').text()).toBe('Now on database db5')
    expect(wrapper.find('[data-test="sql-grid"]').exists()).toBe(false)
  })

  it('completes the commands the editor runs, then their subcommands; Ctrl+/ comments with #', async () => {
    respond(() => [200, SCAN('0')])
    const wrapper = mountRedis()
    await flushPromises()
    const input = wrapper.get('[data-test="sql-input"]')
    const type = async (value, data) => {
      await input.setValue(value)
      input.element.selectionStart = input.element.selectionEnd = value.length
      await input.trigger('input', { data })
      return wrapper.findAll('[data-test="sql-suggest"] li .sq-label').map(item => item.text())
    }
    expect(await type('hg', 'g')).toEqual(['HGET', 'HGETALL'])
    expect(await type('fl', 'l')).toEqual([])
    expect(await type('config g', 'g')).toEqual(['GET'])
    await type('hgeta', 'a')
    await input.trigger('keydown', { key: 'Tab' })
    await flushPromises()
    expect(input.element.value).toBe('HGETALL ')
    await input.setValue('GET k')
    input.element.selectionStart = 0
    input.element.selectionEnd = 5
    await input.trigger('keydown', { key: '/', ctrlKey: true })
    expect(input.element.value).toBe('# GET k')
  })
})

describe('MysqlSqlEditor on DynamoDB (#625)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en'; localStorage.clear() })
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

  const TABLE = { schema: 'eu-west-1', name: 'orders', type: 'dynamodb', partition: { name: 'customer', type: 'S' }, sort: { name: 'at', type: 'S' }, globalIndexes: [{ name: 'byStatus', partition: { name: 'status', type: 'S' }, sort: null }], localIndexes: [] }
  const mountDynamo = () => mount(MysqlSqlEditor, { props: { profileId: 'dy', engine: 'dynamodb', schemas: [{ name: 'eu-west-1' }], tables: [TABLE] }, attachTo: document.body })
  const ITEMS = (cursor = null) => ({ statement: 'SELECT', table: 'orders', operation: 'query', partitionKey: 'customer', columns: [{ name: 'customer' }, { name: 'at' }], rows: [['ana', '1']], documents: [{ customer: 'ana', at: '1' }], rowCount: 1, truncated: cursor ? 'rows' : false, cursor, limit: 100, elapsedMs: 3,
    cost: { readUnits: 2.5, billing: 'on-demand', usd: 3.13e-7 } })
  const SCAN = { statement: 'SELECT', table: 'orders', operation: 'scan', partitionKey: 'customer', confirm: 'scan', reason: 'no_key_condition', tableItems: 12000, tableBytes: 4096000, estimate: { readUnits: 500, billing: 'on-demand', usd: 0.0000625 }, columns: [], rows: [], rowCount: 0, truncated: false, limit: 100, elapsedMs: 0 }

  it('a query shows Query, its read units and price, and follows the NextToken', async () => {
    const calls = respond(call => [200, call.body.cursor ? ITEMS() : ITEMS('tok-1')])
    const wrapper = mountDynamo()
    await flushPromises()
    expect(calls.some(call => call.url.includes('/schemas/')), 'keys come from the overview').toBe(false)
    await wrapper.get('[data-test="sql-input"]').setValue(`SELECT * FROM "orders" WHERE "customer" = 'ana'`)
    await wrapper.get('[data-test="sql-run"]').trigger('click')
    await flushPromises()
    expect(queries(calls)[0].body).toEqual({ sql: `SELECT * FROM "orders" WHERE "customer" = 'ana'`, schema: 'eu-west-1', limit: 100 })
    expect(wrapper.get('[data-test="sql-operation"]').text()).toBe('Query')
    expect(wrapper.get('[data-test="sql-cost"]').text()).toBe('· 2.5 read units · $0.000000313 on demand')
    expect(wrapper.get('[data-test="sql-rowcount"]').text()).toBe('1 items')
    await wrapper.get('[data-test="sql-next-page"]').trigger('click')
    await flushPromises()
    expect(queries(calls)[1].body).toMatchObject({ cursor: 'tok-1' })
    expect(wrapper.find('[data-test="sql-next-page"]').exists()).toBe(false)
  })

  it('a scan asks first, with what it could cost; it runs only when confirmed, and stops Run all', async () => {
    const calls = respond(call => [200, call.body.confirmScan ? { ...ITEMS(), operation: 'scan' } : call.body.sql.includes('total') ? SCAN : ITEMS()])
    const wrapper = mountDynamo()
    await flushPromises()
    await wrapper.get('[data-test="sql-input"]').setValue(`SELECT * FROM "orders" WHERE total > 10;\nSELECT * FROM "orders" WHERE "customer" = 'ana';`)
    await wrapper.get('[data-test="sql-run-all"]').trigger('click')
    await flushPromises()
    expect(queries(calls).length, 'the second statement waits').toBe(1)
    const box = wrapper.get('[data-test="sql-scan-confirm"]')
    expect(box.text()).toContain('This SELECT scans orders')
    expect(box.text()).toContain('does not fix the partition key "customer"')
    expect(wrapper.get('[data-test="sql-scan-estimate"]').text()).toContain('12000 items (3.9 MiB)')
    expect(wrapper.get('[data-test="sql-scan-estimate"]').text()).toContain('500 read units · $0.0000625 on demand')
    expect(wrapper.find('[data-test="sql-rowcount"]').exists()).toBe(false)
    await wrapper.get('[data-test="sql-scan-run"]').trigger('click')
    await flushPromises()
    expect(queries(calls)[1].body).toMatchObject({ sql: 'SELECT * FROM "orders" WHERE total > 10', confirmScan: true })
    expect(wrapper.get('[data-test="sql-operation"]').text()).toBe('Scan')
  })

  it('completes tables, their indexes as "table"."index" and the key attributes, quoted', async () => {
    respond(() => [200, ITEMS()])
    const wrapper = mountDynamo()
    await flushPromises()
    const input = wrapper.get('[data-test="sql-input"]')
    const type = async (value, data) => {
      await input.setValue(value)
      input.element.selectionStart = input.element.selectionEnd = value.length
      await input.trigger('input', { data })
      return wrapper.findAll('[data-test="sql-suggest"] li .sq-label').map(item => item.text())
    }
    expect(await type('SELECT * FROM ord', 'd')).toEqual(expect.arrayContaining(['orders', 'orders.byStatus']))
    const labels = wrapper.findAll('[data-test="sql-suggest"] li .sq-label').map(item => item.text())
    for (let n = 0; n < labels.indexOf('orders.byStatus'); n += 1) await input.trigger('keydown', { key: 'ArrowDown' })
    await input.trigger('keydown', { key: 'Tab' })
    await flushPromises()
    expect(input.element.value).toBe('SELECT * FROM "orders"."byStatus"')
    expect(await type('SELECT * FROM "orders" WHERE cus', 's')).toContain('customer')
    await input.trigger('keydown', { key: 'Tab' })
    await flushPromises()
    expect(input.element.value).toBe('SELECT * FROM "orders" WHERE "customer"')
    expect(await type('SELECT * FROM orders WHERE sel', 'l')).not.toContain('select-join')
  })
})

describe('MysqlSqlEditor on Firestore (#626)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en'; localStorage.clear() })
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

  const mountFirestore = () => mount(MysqlSqlEditor, { props: { profileId: 'fs', engine: 'firestore', schemas: [{ name: '(default)' }], tables: [{ schema: '(default)', name: 'orders', type: 'collection', fields: ['status', 'created'] }] }, attachTo: document.body })
  const PAGE = (cursor = null) => ({ statement: 'find', collection: 'orders', group: false, columns: [{ name: '__id__' }, { name: 'status' }, { name: 'total' }], rows: [['o1', 'open', 5]], documents: [{ __path__: 'orders/o1', status: 'open', total: 5 }], rowCount: 1, truncated: cursor ? 'rows' : false, cursor, limit: 100, elapsedMs: 4, cost: { reads: 1, usd: 3e-7, billing: 'on-demand' } })
  const type = async (wrapper, value) => {
    const input = wrapper.get('[data-test="sql-input"]')
    await input.setValue(value)
    input.element.selectionStart = input.element.selectionEnd = value.length
    await input.trigger('input', { data: value.slice(-1) })
    return wrapper.findAll('[data-test="sql-suggest"] li .sq-label').map(item => item.text())
  }

  it('says what a read can cost before it runs, and what it cost after; Next page sends the cursor', async () => {
    const calls = respond(call => [200, call.body.cursor ? PAGE() : PAGE('c-1')])
    const wrapper = mountFirestore()
    await flushPromises()
    expect(calls.some(call => call.url.includes('/schemas/')), 'fields come from the overview').toBe(false)
    await wrapper.get('[data-test="sql-input"]').setValue('collection("orders").where("status", "==", "open").limit(10)')
    await flushPromises()
    expect(wrapper.get('[data-test="sql-estimate"]').text()).toBe('At most 10 reads ($0.000003) ·')
    await wrapper.get('[data-test="sql-input"]').setValue('collection("orders").count()')
    await flushPromises()
    expect(wrapper.get('[data-test="sql-estimate"]').text()).toContain('1 read per 1,000 index entries')
    await wrapper.get('[data-test="sql-input"]').setValue('collection("orders")')
    await wrapper.get('[data-test="sql-run"]').trigger('click')
    await flushPromises()
    expect(queries(calls)[0].body).toEqual({ sql: 'collection("orders")', schema: '(default)', limit: 100 })
    expect(wrapper.get('[data-test="sql-cost"]').text()).toBe('· 1 reads · $0.0000003')
    expect(wrapper.get('[data-test="sql-rowcount"]').text()).toBe('1 documents')
    await wrapper.get('[data-test="sql-next-page"]').trigger('click')
    await flushPromises()
    expect(queries(calls)[1].body).toMatchObject({ cursor: 'c-1' })
  })

  it('a missing composite index shows Firestore\'s link, and the emulator costs nothing', async () => {
    const url = 'https://console.firebase.google.com/v1/r/project/p/firestore/indexes?create_composite=abc'
    respond(call => [200, call.body.sql.includes('orderBy') ? { ...PAGE(), needsIndex: url, rows: [], rowCount: 0, cost: { reads: 0, usd: 0, billing: 'on-demand' } } : { ...PAGE(), cost: { reads: 1, usd: 0, billing: 'emulator' } }])
    const wrapper = mountFirestore()
    await flushPromises()
    await wrapper.get('[data-test="sql-input"]').setValue('collection("orders").where("status", "==", "open").orderBy("created", "desc")')
    await wrapper.get('[data-test="sql-run"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="sql-needs-index"]').text()).toContain('needs a composite index')
    expect(wrapper.get('[data-test="sql-index-link"]').attributes('href')).toBe(url)
    await wrapper.get('[data-test="sql-input"]').setValue('collection("orders")')
    await wrapper.get('[data-test="sql-run"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="sql-cost"]').text()).toBe('· 1 reads · emulator, no cost')
  })

  it('completes collections, methods, operators and fields, including fields seen in results', async () => {
    respond(() => [200, PAGE()])
    const wrapper = mountFirestore()
    await flushPromises()
    expect(await type(wrapper, 'collection("or')).toEqual(['orders'])
    await wrapper.get('[data-test="sql-input"]').trigger('keydown', { key: 'Tab' })
    await flushPromises()
    expect(wrapper.get('[data-test="sql-input"]').element.value).toBe('collection("orders')
    expect(await type(wrapper, 'collection("orders").wh')).toEqual(['where'])
    await wrapper.get('[data-test="sql-input"]').trigger('keydown', { key: 'Tab' })
    await flushPromises()
    expect(wrapper.get('[data-test="sql-input"]').element.value).toBe('collection("orders").where("')
    expect(await type(wrapper, 'collection("orders").where("status", "arr')).toEqual(['array-contains', 'array-contains-any'])
    expect(await type(wrapper, 'collection("orders").where("t')).toEqual([])
    await wrapper.get('[data-test="sql-input"]').setValue('collection("orders")')
    await wrapper.get('[data-test="sql-run"]').trigger('click')
    await flushPromises()
    expect(await type(wrapper, 'collection("orders").orderBy("')).toEqual(['status', 'created', 'total'])
  })
})
