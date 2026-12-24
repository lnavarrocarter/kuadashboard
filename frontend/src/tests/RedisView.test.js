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
    // Agents take levels 0 and 1 for Redis for now.
    expect(wrapper.find('[data-test="redis-level-1"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="redis-level-2"]').exists()).toBe(false)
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

describe('Redis connection strings (#547)', () => {
  it('reads redis:// and rediss:// with the database number, and writes them back', () => {
    expect(parseConnectionString('rediss://kua_ro:pw@cache.example.lan:6380/3')).toMatchObject({ engine: 'redis', host: 'cache.example.lan', port: '6380', user: 'kua_ro', password: 'pw', database: '3', tls: 'verify' })
    expect(parseConnectionString('redis://:secret@127.0.0.1')).toMatchObject({ engine: 'redis', user: '', password: 'secret', tls: 'off' })
    expect(buildConnectionString({ engine: 'redis', host: 'cache', port: '6379', database: '2', tls: 'off' })).toBe('redis://cache:6379/2')
    expect(buildConnectionString({ engine: 'redis', host: 'cache', tls: 'verify' })).toBe('rediss://cache/')
  })
})
