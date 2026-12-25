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
]
const OVERVIEWS = {
  mg: { server: { engine: 'mongo', version: '8.0.4' }, policy: { level: 1 }, databases: [{ name: 'shop', system: false }, { name: 'admin', system: true }] },
  dy: { server: { engine: 'dynamodb', version: 'DynamoDB', region: 'eu-west-1' }, policy: { level: 1 }, tables: { available: true, items: [{ name: 'orders', items: 12 }, { name: 'users', items: 3 }] }, totals: { tables: 2, items: 15, sizeBytes: 0, onDemand: 2 } },
  rd: { server: { engine: 'redis', version: '7.4.1' }, policy: { level: 1 }, keyspace: [{ db: 0, keys: 40 }, { db: 3, keys: 2 }] },
}
const MONGO_DB = { schema: 'shop', database: 'shop', collections: [{ name: 'customers', type: 'collection', count: 5000, indexes: [], fields: [] }] }

function respond() {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    const call = { url: String(url), headers: options.headers || {} }
    calls.push(call)
    const profile = call.headers['X-Profile-Id']
    let answer = null
    if (call.url.includes('/api/cloud/mysql/connections')) answer = [200, { connections: [{ id: 'mg', engine: 'mongo' }, { id: 'dy', engine: 'dynamodb' }, { id: 'rd', engine: 'redis' }] }]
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
  const wrapper = mount(DatabaseWorkspace, { attachTo: document.body, global: { stubs: { DynamoView: true, MongoView: true, RedisView: true } } })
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

  it('opens each item in the engine\'s own view, offers no SQL, and Health shows the engine\'s health', async () => {
    respond()
    const wrapper = mountWorkspace()
    await flushPromises()
    await openAll(wrapper)
    await wrapper.get('[data-test="dbw-schema-dy-eu-west-1"]').trigger('click')
    await wrapper.get('[data-test="dbw-table-dy-eu-west-1-orders"]').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent({ name: 'DynamoView' }).props()).toMatchObject({ profileId: 'dy', activeService: 'tables', focus: { table: 'orders' } })
    expect(wrapper.find('[data-test="dbw-new-query"]').exists()).toBe(false)

    await wrapper.get('[data-test="dbw-schema-rd-keyspace"]').trigger('click')
    await wrapper.get('[data-test="dbw-table-rd-keyspace-db3"]').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent({ name: 'RedisView' }).props()).toMatchObject({ activeService: 'keys', focus: { db: 3 } })

    await wrapper.get('[data-test="dbw-conn-mg"]').trigger('contextmenu')
    const items = wrapper.findAll('[data-test^="dbw-menu-"]').map(item => item.attributes('data-test'))
    expect(items).toEqual(['dbw-menu-overview', 'dbw-menu-health', 'dbw-menu-advisor', 'dbw-menu-refresh', 'dbw-menu-edit'])
    await wrapper.get('[data-test="dbw-menu-health"]').trigger('click')
    await flushPromises()
    expect(wrapper.findComponent({ name: 'MongoView' }).props()).toMatchObject({ profileId: 'mg', activeService: 'health' })
    expect(wrapper.findAll('.dbw-tab-label').map(tab => tab.text())).toEqual(['orders', 'db3', 'Health · Shop Mongo'])
  })
})
