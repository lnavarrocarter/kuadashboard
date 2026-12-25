import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import MongoView from '../components/cloud/MongoView.vue'
import { settings } from '../composables/useSettings'
import { buildConnectionString, parseConnectionString } from '../utils/connectionString'

const OVERVIEW = {
  server: { engine: 'mongo', flavor: 'atlas', version: '8.0.4', topology: 'replicaset', setName: 'rs0', role: 'primary', uptimeSeconds: 90000 },
  statusAvailable: true,
  connections: { current: 900, available: 100 },
  memory: { residentBytes: 512 * 1024 * 1024 },
  cache: { usedBytes: 100, maxBytes: 1000, dirtyBytes: 300 },
  opcounters: { insert: 5, query: 10, update: 1, delete: 0, getmore: 0, command: 40 },
  queue: { readers: 0, writers: 0 },
  replication: { available: true, setName: 'rs0', members: [{ name: 'a:27017', state: 'PRIMARY', health: 1, self: true, lagSeconds: null }, { name: 'b:27017', state: 'SECONDARY', health: 1, lagSeconds: 90 }] },
  databases: [{ name: 'shop', sizeOnDisk: 2048, empty: false, system: false }, { name: 'admin', sizeOnDisk: 1024, empty: false, system: true }],
  totalSizeBytes: 3072,
  policy: { level: 1, id: 'structure', production: false },
  readAt: '2026-12-25T12:00:00Z',
}
const DATABASE = {
  schema: 'shop', database: 'shop', totalCollections: 1, truncated: false, readAt: '2026-12-25T12:00:00Z',
  collections: [{
    name: 'customers', type: 'collection', count: 3000, sizeBytes: 4096, indexBytes: 1024, indexUsage: 'available',
    indexes: [{ name: '_id_', keys: [{ field: '_id', kind: 1 }], ops: 9, since: '2026-12-01T00:00:00Z' }, { name: 'age_1', keys: [{ field: 'age', kind: 1 }], unique: true, ops: 0, since: '2026-12-01T00:00:00Z' }],
    structure: { sampled: 20, fields: [{ path: 'email', types: { string: 20 }, share: 1 }, { path: 'profile', types: { object: 20 }, share: 1 }, { path: 'profile.tags', types: { array: 18 }, share: 0.9, arrayOf: ['string'] }], truncated: false },
  }],
}
const HEALTH = {
  status: { connections: 3, latencyUs: { reads: 800, writes: 30000, commands: 2000 } },
  operations: { available: true, total: 2, waitingForLock: 1, collscans: 1, byOp: [], longest: [{ op: 'query', ns: 'shop.customers', seconds: 75, planSummary: 'COLLSCAN', waitingForLock: false, appName: 'shop' }] },
  profiler: { available: true, databases: [{ name: 'shop', level: 1, slowMs: 100 }], entries: [{ db: 'shop', ns: 'shop.customers', op: 'query', millis: 120, at: '2026-12-25T11:00:00Z', planSummary: 'COLLSCAN', docsExamined: 3000, returned: 1, filterFields: ['city'], sortFields: [] }] },
  readAt: '2026-12-25T12:00:00Z',
}

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push(String(url))
    const [status, body] = handler(String(url))
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}
const routes = url => (url.includes('/overview') ? [200, OVERVIEW] : url.includes('/schemas/shop') ? [200, DATABASE] : url.includes('/health') ? [200, HEALTH] : [200, {}])

describe('MongoView (#548)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  it('shows the server, connections near the limit, a dirty cache, the replica set and the databases', async () => {
    respond(routes)
    const wrapper = mount(MongoView, { props: { profileId: 'm1', activeService: 'overview' } })
    await flushPromises()
    expect(wrapper.get('h2').text()).toContain('MongoDB Atlas')
    expect(wrapper.get('[data-test="mongo-server"]').text()).toContain('8.0.4 · replica set rs0 · primary')
    expect(wrapper.get('[data-test="mongo-card-connections"]').classes()).toContain('warn')
    expect(wrapper.get('[data-test="mongo-card-cache"]').classes()).toContain('warn')
    expect(wrapper.get('[data-test="mongo-members"]').text()).toContain('b:27017')
    expect(wrapper.get('[data-test="mongo-databases"]').text()).toContain('shop')
    // Every level can be chosen here: documents at 2, approved changes at 3 (#548).
    for (const level of [1, 2, 3]) expect(wrapper.get(`[data-test="mongo-level-${level}"] input`).attributes('disabled')).toBeUndefined()
  })

  it('level 3 without a write user says so, and Requests lists the changes agents asked for (#548)', async () => {
    const calls = respond(url => (url.includes('/overview') ? [200, { ...OVERVIEW, policy: { level: 3, id: 'request-writes', production: false }, hasWriter: false }] : url.includes('/changes') ? [200, { changes: [] }] : [200, {}]))
    const wrapper = mount(MongoView, { props: { profileId: 'm1', activeService: 'overview' } })
    await flushPromises()
    expect(wrapper.find('[data-test="mongo-no-writer"]').exists()).toBe(true)
    await wrapper.setProps({ activeService: 'changes' })
    await flushPromises()
    expect(wrapper.find('[data-test="mongo-changes"]').exists()).toBe(true)
    expect(calls.some(url => url.includes('/api/cloud/mysql/changes'))).toBe(true)
  })

  it('a database opens its collections; a collection shows its indexes and sampled field types', async () => {
    const calls = respond(routes)
    const wrapper = mount(MongoView, { props: { profileId: 'm1', activeService: 'overview' } })
    await flushPromises()
    await wrapper.get('[data-test="mongo-browse-shop"]').trigger('click')
    expect(wrapper.emitted('navigate')[0]).toEqual(['collections'])
    await wrapper.setProps({ activeService: 'collections' })
    await flushPromises()
    expect(calls.some(url => url.endsWith('/schemas/shop'))).toBe(true)
    expect(wrapper.get('[data-test="mongo-collection-list"]').text()).toContain('3,000')
    await wrapper.get('[data-test="mongo-collection-customers"]').trigger('click')
    expect(wrapper.get('[data-test="mongo-indexes"]').text()).toContain('age: 1')
    expect(wrapper.get('[data-test="mongo-indexes"]').text()).toContain('unique')
    const structure = wrapper.get('[data-test="mongo-structure"]').text()
    expect(structure).toContain('tags')
    expect(structure).toContain('array<string>')
    expect(structure).toContain('90 %')
  })

  it('health shows operations without their command and the profiler by field name', async () => {
    respond(routes)
    const wrapper = mount(MongoView, { props: { profileId: 'm1', activeService: 'health' } })
    await flushPromises()
    expect(wrapper.get('[data-test="mongo-ops-summary"]').text()).toContain('2 operations, 1 waiting for a lock, 1 reading a whole collection')
    expect(wrapper.get('[data-test="mongo-ops"]').text()).toContain('shop.customers')
    expect(wrapper.get('[data-test="mongo-profiler-levels"]').text()).toContain('shop: slow operations (100 ms)')
    expect(wrapper.get('[data-test="mongo-profiler"]').text()).toContain('city')
  })

  it('reads mongodb:// with several hosts and mongodb+srv, and writes them back without the password', () => {
    const fields = parseConnectionString('mongodb://kua:p%40ss@db1:27017,db2:27018/shop?replicaSet=rs0&authSource=admin&tls=true')
    expect(fields).toMatchObject({ engine: 'mongo', host: 'db1', port: '27017', user: 'kua', password: 'p@ss', mongoMode: 'replicaset', mongoHosts: 'db2:27018', replicaSet: 'rs0', authSource: 'admin', tls: 'verify' })
    expect(buildConnectionString(fields)).toBe('mongodb://kua@db1:27017,db2:27018/shop?replicaSet=rs0&authSource=admin&tls=true')
    const srv = parseConnectionString('mongodb+srv://u:pw@cluster0.abc.mongodb.net/')
    expect(srv).toMatchObject({ mongoMode: 'srv', host: 'cluster0.abc.mongodb.net', tls: 'verify' })
    expect(buildConnectionString({ ...srv, tls: 'off' })).toBe('mongodb+srv://u@cluster0.abc.mongodb.net/?tls=false')
    expect(parseConnectionString('mongodb://localhost').tls).toBe('off')
    expect(() => parseConnectionString('mongodb+srv://a,b/')).toThrow('invalid')
    expect(() => parseConnectionString('mongodb+srv://a:27017/')).toThrow('invalid')
  })
})
