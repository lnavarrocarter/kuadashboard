import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import DatabaseWorkspace from '../components/cloud/DatabaseWorkspace.vue'
import { settings } from '../composables/useSettings'
import { useEnvStore } from '../stores/useEnvStore'

// The workspace with the engines that have no SQL (#547, #548, #550): their tree and their tabs.
const PROFILES = [
  { id: 'mg', name: 'Shop Mongo', provider: 'mysql' },
  { id: 'dy', name: 'Orders Dynamo', provider: 'mysql' },
  { id: 'rd', name: 'Cache', provider: 'mysql' },
  { id: 'fs', name: 'App Firestore', provider: 'mysql' },
]
const OVERVIEWS = {
  mg: { server: { engine: 'mongo', version: '8.0.4' }, policy: { level: 1 }, databases: [{ name: 'shop', system: false }, { name: 'admin', system: true }] },
  dy: { server: { engine: 'dynamodb', version: 'DynamoDB', region: 'eu-west-1' }, policy: { level: 1 }, tables: { available: true, items: [{ name: 'orders', items: 12, partition: { name: 'customer', type: 'S' }, sort: { name: 'at', type: 'S' }, globalIndexes: [{ name: 'byStatus', partition: { name: 'status', type: 'S' }, sort: null }], localIndexes: [] }, { name: 'users', items: 3 }] }, totals: { tables: 2, items: 15, sizeBytes: 0, onDemand: 2 } },
  rd: { server: { engine: 'redis', version: '7.4.1' }, policy: { level: 1 }, keyspace: [{ db: 0, keys: 40 }, { db: 3, keys: 2 }] },
  fs: { server: { engine: 'firestore', version: 'Firestore', project: 'shop', database: '(default)' }, policy: { level: 1 }, collections: { available: true, items: [{ name: 'orders', indexes: 1, ttl: ['expires'] }] },
    indexes: { available: true, items: [{ group: 'orders', fields: [{ field: 'status', kind: 'ascending' }, { field: 'created', kind: 'descending' }, { field: '__name__', kind: 'descending' }] }] }, ttl: { available: true, items: [] } },
}
const MONGO_DB = { schema: 'shop', database: 'shop', collections: [{ name: 'customers', type: 'collection', count: 5000, indexes: [], fields: [] }] }

function respond() {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    const call = { url: String(url), headers: options.headers || {} }
    calls.push(call)
    const profile = call.headers['X-Profile-Id']
    let answer = null
    if (call.url.includes('/api/cloud/mysql/connections')) answer = [200, { connections: [{ id: 'mg', engine: 'mongo' }, { id: 'dy', engine: 'dynamodb' }, { id: 'rd', engine: 'redis' }, { id: 'fs', engine: 'firestore' }] }]
    else if (call.url.includes('/overview')) answer = [200, OVERVIEWS[profile]]
    else if (call.url.includes('/schemas/shop')) answer = [200, MONGO_DB]
    else if (call.url.includes('/health')) answer = [200, { readAt: '2026-12-25T00:00:00Z' }]
    const [status, body] = answer || [200, {}]
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}

let mounted = []
const mountWorkspace = () => {
  useEnvStore().profiles = PROFILES
  // The engine views have their own tests: here, what the workspace hands them.
  const wrapper = mount(DatabaseWorkspace, { attachTo: document.body, global: { stubs: { DocumentViewer: true, DynamoView: true, MongoView: true, RedisView: true, FirestoreView: true } } })
  mounted.push(wrapper)
  return wrapper
}
const openAll = async wrapper => {
  for (const id of ['mg', 'dy', 'rd']) await wrapper.get(`[data-test="dbw-conn-${id}"]`).trigger('click')
  await flushPromises()
}

describe('DatabaseWorkspace with MongoDB, DynamoDB and Redis', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en'; localStorage.clear() })
  afterEach(() => {
    for (const wrapper of mounted) { try { wrapper.unmount() } catch { /* already unmounted */ } }
    mounted = []
    document.body.innerHTML = ''
  })

  it('shows MongoDB databases and their collections, DynamoDB tables and Redis databases in the tree', async () => {
    const calls = respond()
    const wrapper = mountWorkspace()
    await flushPromises()
    await openAll(wrapper)
    expect(wrapper.get('[data-test="dbw-conn-mg"]').text()).toContain('MG')
    // A MongoDB database reads its collections when it opens.
    expect(calls.some(call => call.url.includes('/schemas/shop'))).toBe(false)
    await wrapper.get('[data-test="dbw-schema-mg-shop"]').trigger('click')
    await flushPromises()
    expect(calls.some(call => call.url.includes('/schemas/shop'))).toBe(true)
    expect(wrapper.find('[data-test="dbw-table-mg-shop-customers"]').exists()).toBe(true)
    await wrapper.get('[data-test="dbw-schema-dy-eu-west-1"]').trigger('click')
    expect(wrapper.find('[data-test="dbw-table-dy-eu-west-1-orders"]').exists()).toBe(true)
    await wrapper.get('[data-test="dbw-schema-rd-keyspace"]').trigger('click')
    expect(wrapper.find('[data-test="dbw-table-rd-keyspace-db0"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="dbw-table-rd-keyspace-db3"]').exists()).toBe(true)
  })

  it('opens each item in the engine\'s own view, offers no SQL, and the overview holds health and the advisor', async () => {
    respond()
    const wrapper = mountWorkspace()
    await flushPromises()
    await openAll(wrapper)
    await wrapper.get('[data-test="dbw-schema-dy-eu-west-1"]').trigger('click')
    await wrapper.get('[data-test="dbw-table-dy-eu-west-1-orders"]').trigger('click')
    await flushPromises()
    // A DynamoDB table opens on its items; its structure is the engine's own view.
    expect(wrapper.findComponent({ name: 'DocumentViewer' }).props()).toMatchObject({ profileId: 'dy', engine: 'dynamodb', collection: 'orders' })
    await wrapper.get('[data-test="dbw-table-dy-eu-west-1-orders"]').trigger('contextmenu')
    await wrapper.get('[data-test="dbw-menu-structure"]').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent({ name: 'DynamoView' }).props()).toMatchObject({ profileId: 'dy', activeService: 'tables', focus: { table: 'orders' } })
    // DynamoDB has a PartiQL editor (#625): the tab bar offers a new query on its connection.
    expect(wrapper.find('[data-test="dbw-new-query"]').exists()).toBe(true)

    await wrapper.get('[data-test="dbw-schema-rd-keyspace"]').trigger('click')
    await wrapper.get('[data-test="dbw-table-rd-keyspace-db3"]').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent({ name: 'RedisView' }).props()).toMatchObject({ activeService: 'keys', focus: { db: 3 } })

    await wrapper.get('[data-test="dbw-conn-mg"]').trigger('contextmenu')
    const items = wrapper.findAll('[data-test^="dbw-menu-"]').map(item => item.attributes('data-test'))
    // MongoDB (#623), Redis (#624) and DynamoDB (#625) have a query editor.
    expect(items).toEqual(['dbw-menu-query', 'dbw-menu-overview', 'dbw-menu-refresh', 'dbw-menu-edit'])
    await wrapper.get('[data-test="dbw-menu-overview"]').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent({ name: 'MongoView' }).props()).toMatchObject({ profileId: 'mg', activeService: 'overview' })
    // Health opens inside the same tab, not in another one.
    wrapper.findComponent({ name: 'MongoView' }).vm.$emit('navigate', 'health')
    await flushPromises()
    expect(wrapper.findComponent({ name: 'MongoView' }).props()).toMatchObject({ profileId: 'mg', activeService: 'health' })
    expect(wrapper.findAll('.dbw-tab-label').map(tab => tab.text())).toEqual(['orders', 'orders', 'db3', 'Overview · Shop Mongo'])
  })

  it('brings back Health and Advisor tabs saved by earlier versions as one overview', async () => {
    respond()
    localStorage.setItem('kua.dbWorkspace', JSON.stringify({ tabs: [
      { id: 'health:mg:::', kind: 'health', profileId: 'mg' },
      { id: 'engine:mg:advisor::', kind: 'engine', profileId: 'mg', service: 'advisor' },
    ], active: 'engine:mg:advisor::', expanded: [] }))
    const wrapper = mountWorkspace()
    await flushPromises()
    expect(wrapper.findAll('.dbw-tab-label').map(tab => tab.text())).toEqual(['Overview · Shop Mongo'])
    expect(wrapper.findComponent({ name: 'MongoView' }).props()).toMatchObject({ profileId: 'mg', activeService: 'health' })
  })

  it('MongoDB: "New query on this collection" opens a mongosh editor on its database (#623)', async () => {
    respond()
    const wrapper = mountWorkspace()
    await flushPromises()
    await openAll(wrapper)
    await wrapper.get('[data-test="dbw-schema-mg-shop"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="dbw-table-mg-shop-customers"]').trigger('contextmenu')
    expect(wrapper.findAll('[data-test^="dbw-menu-"]').map(item => item.attributes('data-test'))).toEqual(['dbw-menu-open', 'dbw-menu-query', 'dbw-menu-copy'])
    await wrapper.get('[data-test="dbw-menu-query"]').trigger('click')
    await flushPromises()
    const editor = wrapper.findComponent({ name: 'MysqlSqlEditor' })
    expect(editor.props()).toMatchObject({ profileId: 'mg', engine: 'mongo', initialSchema: 'shop', initialText: 'db.customers.find({})\n  .limit(100)' })
    expect(editor.props('schemas').map(item => item.name).sort()).toEqual(['admin', 'shop'])
    expect(editor.props('tables')).toEqual([{ schema: 'shop', name: 'customers', type: 'collection', estimatedRows: 5000 }])
    expect(wrapper.get('[data-test="sql-schema"]').element.value).toBe('shop')
  })

  it('DynamoDB: "New query on this table" opens a PartiQL editor by the partition key (#625)', async () => {
    respond()
    const wrapper = mountWorkspace()
    await flushPromises()
    await openAll(wrapper)
    await wrapper.get('[data-test="dbw-schema-dy-eu-west-1"]').trigger('click')
    await wrapper.get('[data-test="dbw-table-dy-eu-west-1-orders"]').trigger('contextmenu')
    expect(wrapper.findAll('[data-test^="dbw-menu-"]').map(item => item.attributes('data-test'))).toEqual(['dbw-menu-data', 'dbw-menu-structure', 'dbw-menu-query', 'dbw-menu-copy'])
    await wrapper.get('[data-test="dbw-menu-query"]').trigger('click')
    await flushPromises()
    const editor = wrapper.findComponent({ name: 'MysqlSqlEditor' })
    expect(editor.props()).toMatchObject({ profileId: 'dy', engine: 'dynamodb', initialSchema: 'eu-west-1', initialText: 'SELECT *\nFROM "orders"\nWHERE "customer" = \'\';' })
    expect(editor.props('schemas')).toEqual([{ name: 'eu-west-1' }])
    expect(editor.props('tables')[0]).toMatchObject({ schema: 'eu-west-1', name: 'orders', partition: { name: 'customer', type: 'S' } })
  })

  it('Firestore: "New query on this collection" opens a chained read, with the fields its indexes and TTL name (#626)', async () => {
    respond()
    const wrapper = mountWorkspace()
    await flushPromises()
    await wrapper.get('[data-test="dbw-conn-fs"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="dbw-schema-fs-(default)"]').trigger('click')
    await wrapper.get('[data-test="dbw-table-fs-(default)-orders"]').trigger('contextmenu')
    expect(wrapper.findAll('[data-test^="dbw-menu-"]').map(item => item.attributes('data-test'))).toContain('dbw-menu-query')
    await wrapper.get('[data-test="dbw-menu-query"]').trigger('click')
    await flushPromises()
    const editor = wrapper.findComponent({ name: 'MysqlSqlEditor' })
    expect(editor.props()).toMatchObject({ profileId: 'fs', engine: 'firestore', initialSchema: '(default)', initialText: 'collection("orders")\n  .limit(20)' })
    expect(editor.props('schemas')).toEqual([{ name: '(default)' }])
    expect(editor.props('tables')).toEqual([{ schema: '(default)', name: 'orders', type: 'collection', fields: ['status', 'created', 'expires'] }])
  })

  it('Firestore in Datastore mode: a kind of a namespace opens its entities, with no query editor', async () => {
    const native = OVERVIEWS.fs
    OVERVIEWS.fs = { ...native, mode: 'datastore', collections: { available: true, items: [{ name: 'Order (eu)', kind: 'Order', namespace: 'eu', indexes: 0, ttl: [] }] } }
    try {
      respond()
      const wrapper = mountWorkspace()
      await flushPromises()
      await wrapper.get('[data-test="dbw-conn-fs"]').trigger('click')
      await flushPromises()
      await wrapper.get('[data-test="dbw-schema-fs-(default)"]').trigger('click')
      await wrapper.get('[data-test="dbw-table-fs-(default)-Order (eu)"]').trigger('contextmenu')
      expect(wrapper.findAll('[data-test^="dbw-menu-"]').map(item => item.attributes('data-test'))).toEqual(['dbw-menu-data', 'dbw-menu-structure', 'dbw-menu-copy'])
      await wrapper.get('[data-test="dbw-menu-data"]').trigger('click')
      await flushPromises()
      expect(wrapper.findComponent({ name: 'DocumentViewer' }).props()).toMatchObject({ collection: 'Order', namespace: 'eu', mode: 'datastore', title: 'Order (eu)' })
      expect(wrapper.find('[data-test="dbw-new-query"]').exists()).toBe(false)
    } finally { OVERVIEWS.fs = native }
  })

  it('Redis: "New query on this database" opens a command editor in that database (#624)', async () => {
    respond()
    const wrapper = mountWorkspace()
    await flushPromises()
    await openAll(wrapper)
    await wrapper.get('[data-test="dbw-conn-rd"]').trigger('contextmenu')
    expect(wrapper.findAll('[data-test^="dbw-menu-"]').map(item => item.attributes('data-test'))).toContain('dbw-menu-query')
    await wrapper.get('[data-test="dbw-schema-rd-keyspace"]').trigger('click')
    await wrapper.get('[data-test="dbw-table-rd-keyspace-db3"]').trigger('contextmenu')
    expect(wrapper.findAll('[data-test^="dbw-menu-"]').map(item => item.attributes('data-test'))).toEqual(['dbw-menu-open', 'dbw-menu-query', 'dbw-menu-copy'])
    await wrapper.get('[data-test="dbw-menu-query"]').trigger('click')
    await flushPromises()
    const editor = wrapper.findComponent({ name: 'MysqlSqlEditor' })
    expect(editor.props()).toMatchObject({ profileId: 'rd', engine: 'redis', initialSchema: 'db3', initialText: 'SCAN 0 MATCH * COUNT 100', tables: [] })
    expect(editor.props('schemas').map(item => item.name)).toEqual(['db0', 'db3'])
    expect(wrapper.get('[data-test="sql-schema"]').element.value).toBe('db3')
  })
})
