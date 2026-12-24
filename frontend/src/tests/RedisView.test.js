import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import RedisView from '../components/cloud/RedisView.vue'
import { settings } from '../composables/useSettings'
import { parseConnectionString, buildConnectionString } from '../utils/connectionString'

const OVERVIEW = {
  server: { engine: 'valkey', version: '8.0.1', mode: 'standalone', role: 'master', uptimeSeconds: 90000, databases: 16 },
  memory: { usedBytes: 950 * 1024 * 1024, maxBytes: 1024 * 1024 * 1024, policy: 'allkeys-lru', fragmentation: 1.1 },
  clients: { connected: 12, blocked: 0, max: 10000 },
  stats: { opsPerSecond: 340, hitRate: 0.5, evictedKeys: 12 },
  persistence: { aofEnabled: false, save: '3600 1', rdbLastStatus: 'ok', rdbLastSaveAt: '2026-12-24T10:00:00Z' },
  keyspace: [{ db: 0, name: 'db0', keys: 1500, expires: 300, avgTtlMs: 60000 }, { db: 3, name: 'db3', keys: 2, expires: 0, avgTtlMs: 0 }],
  policy: { level: 1, id: 'structure', production: false },
  readAt: '2026-12-24T12:00:00Z',
}
const HEALTH = {
  status: {},
  slowlog: { available: true, items: [{ id: 1, at: '2026-12-24T11:00:00Z', durationUs: 250000, command: 'KEYS', args: 1, client: 'worker' }], total: 1 },
  clients: { available: true, total: 12, blocked: 1, idleOverHour: 2, byCommand: [{ name: 'get', count: 10 }], byName: [] },
  latency: { available: false, reason: 'forbidden' },
  memory: { available: true },
  readAt: '2026-12-24T12:00:00Z',
}

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', headers: options.headers || {} })
    const [status, body] = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}

describe('RedisView (#547)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  it('shows the server, memory against maxmemory, hit rate, evictions and the keyspace', async () => {
    respond(url => (url.includes('/overview') ? [200, OVERVIEW] : [200, {}]))
    const wrapper = mount(RedisView, { props: { profileId: 'r1', activeService: 'overview' } })
    await flushPromises()
    expect(wrapper.get('h2').text()).toContain('Valkey')
    expect(wrapper.get('[data-test="redis-server"]').text()).toContain('8.0.1 · standalone · master')
    expect(wrapper.get('[data-test="redis-card-memory"]').classes()).toContain('warn')
    expect(wrapper.get('[data-test="redis-card-memory"]').text()).toContain('93%')
    expect(wrapper.get('[data-test="redis-card-keys"]').text()).toContain('1,502')
    expect(wrapper.get('[data-test="redis-card-hits"]').text()).toContain('50.0 %')
    expect(wrapper.get('[data-test="redis-card-evicted"]').classes()).toContain('warn')
    expect(wrapper.get('[data-test="redis-keyspace"]').text()).toContain('db3')
    // Agents take levels 0 to 3 for Redis (#547).
    expect(wrapper.find('[data-test="redis-level-3"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="redis-no-writer"]').exists()).toBe(false)
  })

  it('a cluster shows its masters, their slots and the node of each slow entry', async () => {
    const cluster = {
      ...OVERVIEW, server: { ...OVERVIEW.server, mode: 'cluster', masters: 2, databases: 1 }, keyspace: [{ db: 0, name: 'db0', keys: 30, expires: 0, avgTtlMs: null }],
      nodes: [{ address: '10.0.0.1:6379', slots: 8192, keys: 14, usedBytes: 1024, maxBytes: null, clients: 3, connectedReplicas: 1 }, { address: '10.0.0.2:6379', slots: 8192, keys: 16, usedBytes: 2048, maxBytes: null, clients: 2, connectedReplicas: 1 }],
    }
    const health = { ...HEALTH, slowlog: { ...HEALTH.slowlog, items: [{ ...HEALTH.slowlog.items[0], node: '10.0.0.1:6379' }, { ...HEALTH.slowlog.items[0], node: '10.0.0.2:6379' }] } }
    respond(url => (url.includes('/overview') ? [200, cluster] : url.includes('/health') ? [200, health] : [200, {}]))
    const wrapper = mount(RedisView, { props: { profileId: 'r1', activeService: 'overview' } })
    await flushPromises()
    expect(wrapper.get('[data-test="redis-server"]').text()).toContain('cluster of 2 masters')
    const rows = wrapper.findAll('[data-test="redis-nodes"] tbody tr')
    expect(rows).toHaveLength(2)
    expect(rows[1].text()).toContain('10.0.0.2:6379')
    expect(rows[1].text()).toContain('8,192')
    await wrapper.setProps({ activeService: 'health' })
    await flushPromises()
    expect(wrapper.findAll('[data-test="redis-slowlog"] tbody tr')).toHaveLength(2)
    expect(wrapper.get('[data-test="redis-slowlog"]').text()).toContain('10.0.0.2:6379')
  })

  it('walks keys with SCAN pages that follow the cursor, never asking for values', async () => {
    const pages = {
      0: { keys: [{ name: 'user:1', type: 'string', ttlMs: -1, bytes: 56 }, { name: 'user:2', type: 'hash', ttlMs: 30000, bytes: 2048 }], cursor: '17', done: false },
      17: { keys: [{ name: 'user:3', type: 'list', ttlMs: -1, bytes: 90 }], cursor: '0', done: true },
    }
    const calls = respond(url => {
      if (url.includes('/overview')) return [200, OVERVIEW]
      if (url.includes('/keys')) return [200, pages[new URL(url, 'http://x').searchParams.get('cursor')]]
      return [200, {}]
    })
    const wrapper = mount(RedisView, { props: { profileId: 'r1', activeService: 'overview' } })
    await flushPromises()
    await wrapper.get('[data-test="redis-browse-db3"]').trigger('click')
    expect(wrapper.emitted('navigate')).toEqual([['keys']])
    await flushPromises()
    let keys = calls.filter(call => call.url.includes('/keys'))
    expect(new URL(keys[0].url, 'http://x').searchParams.get('db')).toBe('3')
    expect(wrapper.get('[data-test="redis-key-list"]').text()).toContain('user:2')
    expect(wrapper.get('[data-test="redis-scan-count"]').text()).toContain('2 keys so far')
    await wrapper.get('[data-test="redis-scan-more"]').trigger('click')
    await flushPromises()
    keys = calls.filter(call => call.url.includes('/keys'))
    expect(new URL(keys[1].url, 'http://x').searchParams.get('cursor')).toBe('17')
    expect(wrapper.get('[data-test="redis-scan-count"]').text()).toContain('3 keys: the scan is complete')
    expect(wrapper.find('[data-test="redis-scan-more"]').exists()).toBe(false)
    expect(calls.every(call => !/\/(query|data)\b/.test(call.url))).toBe(true)
  })

  it('shows the slow log by command name, clients by command, and what the user cannot read', async () => {
    respond(url => (url.includes('/overview') ? [200, OVERVIEW] : url.includes('/health') ? [200, HEALTH] : [200, {}]))
    const wrapper = mount(RedisView, { props: { profileId: 'r1', activeService: 'health' } })
    await flushPromises()
    expect(wrapper.get('[data-test="redis-slowlog"]').text()).toContain('KEYS')
    expect(wrapper.get('[data-test="redis-slowlog"]').text()).toContain('250.0 ms')
    expect(wrapper.get('[data-test="redis-clients"]').text()).toContain('get')
    expect(wrapper.text()).toContain('cannot run LATENCY')
  })
})

describe('Redis values (#547)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  const keysPage = { keys: [{ name: 'user:1', type: 'hash', ttlMs: -1, bytes: 120 }, { name: 'config', type: 'string', ttlMs: -1, bytes: 80 }, { name: 'queue', type: 'list', ttlMs: -1, bytes: 300 }], cursor: '0', done: true }

  it('a click on a key reads its value from the desktop route, and a list continues from its cursor', async () => {
    const bodies = []
    respond((url, options) => {
      if (url.includes('/overview')) return [200, OVERVIEW]
      if (url.includes('/keys')) return [200, keysPage]
      if (url.includes('/data/key')) {
        const body = JSON.parse(options.body)
        bodies.push(body)
        if (body.key === 'user:1') return [200, { db: 0, key: 'user:1', type: 'hash', ttlMs: -1, length: 2, items: [{ field: 'name', value: 'Ana' }, { field: 'email', value: 'ana@example.com' }], cursor: '0', done: true, writer: 'kua_rw' }]
        if (body.key === 'config') return [200, { db: 0, key: 'config', type: 'string', ttlMs: -1, length: 20, value: '{"a":1,"b":[2]}', done: true }]
        if (!body.cursor) return [200, { db: 0, key: 'queue', type: 'list', ttlMs: -1, length: 3, items: [{ index: 0, value: 'a' }, { index: 1, value: 'b' }], cursor: '2', done: false }]
        return [200, { db: 0, key: 'queue', type: 'list', ttlMs: -1, length: 3, items: [{ index: 2, value: 'c' }], cursor: '0', done: true }]
      }
      return [200, {}]
    })
    const wrapper = mount(RedisView, { props: { profileId: 'r1', activeService: 'keys' } })
    await flushPromises()
    await wrapper.get('[data-test="redis-key-user:1"]').trigger('click')
    await flushPromises()
    expect(bodies[0]).toEqual({ db: 0, key: 'user:1' })
    expect(wrapper.get('[data-test="redis-value-items"]').text()).toContain('ana@example.com')
    expect(wrapper.get('[data-test="redis-value"]').text()).toContain('kua_rw')

    await wrapper.get('[data-test="redis-key-config"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="redis-value-string"]').text()).toContain('"b": [')

    await wrapper.get('[data-test="redis-key-queue"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="redis-value-count"]').text()).toContain('2 shown so far')
    await wrapper.get('[data-test="redis-value-more"]').trigger('click')
    await flushPromises()
    expect(bodies.at(-1)).toEqual({ db: 0, key: 'queue', cursor: '2' })
    expect(wrapper.get('[data-test="redis-value-items"]').text()).toContain('c')
    expect(wrapper.get('[data-test="redis-value-count"]').text()).toContain('3 shown: that is all')
    await wrapper.get('[data-test="redis-value-close"]').trigger('click')
    expect(wrapper.find('[data-test="redis-value"]').exists()).toBe(false)
  })

  it('outside the desktop app the value says where to read it', async () => {
    respond(url => {
      if (url.includes('/overview')) return [200, OVERVIEW]
      if (url.includes('/keys')) return [200, keysPage]
      if (url.includes('/data/key')) return [403, { error: 'desktop only', code: 'DESKTOP_REQUIRED' }]
      return [200, {}]
    })
    const wrapper = mount(RedisView, { props: { profileId: 'r1', activeService: 'keys' } })
    await flushPromises()
    await wrapper.get('[data-test="redis-key-config"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="redis-value-desktop"]').exists()).toBe(true)
  })
})

describe('Redis connection strings (#547)', () => {
  it('reads redis:// and rediss:// with the database number, and writes them back', () => {
    expect(parseConnectionString('rediss://kua_ro:pw@cache.example.lan:6380/3')).toMatchObject({ engine: 'redis', host: 'cache.example.lan', port: '6380', user: 'kua_ro', password: 'pw', database: '3', tls: 'verify' })
    expect(parseConnectionString('redis://:secret@127.0.0.1')).toMatchObject({ engine: 'redis', user: '', password: 'secret', tls: 'off' })
    expect(buildConnectionString({ engine: 'redis', host: 'cache', port: '6379', database: '2', tls: 'off' })).toBe('redis://cache:6379/2')
    expect(buildConnectionString({ engine: 'redis', host: 'cache', tls: 'verify' })).toBe('rediss://cache/')
  })
})
