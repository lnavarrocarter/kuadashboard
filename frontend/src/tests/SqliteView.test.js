import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import MysqlView from '../components/cloud/MysqlView.vue'
import DatabaseConnectModal from '../components/modals/DatabaseConnectModal.vue'
import { settings } from '../composables/useSettings'

const section = items => ({ available: true, items })
const FILE = { name: 'app.db', sizeBytes: 40 * 1024 * 1024, walBytes: 4096, writable: true }
const OVERVIEW = {
  server: { version: '3.54.1', engine: 'sqlite' },
  file: FILE,
  schemas: section([{ name: 'main', charset: 'UTF-8', tables: 1, dataBytes: 8192, indexBytes: 4096 }]),
  tables: { available: true, statistics: false, items: [{ schema: 'main', name: 'users', type: 'table', engine: null, estimatedRows: null, dataBytes: 8192, indexBytes: 4096 }] },
  policy: { level: 1, id: 'structure', production: false, writeApproval: 'kua-ui' },
  readAt: '2026-12-25T12:00:00Z',
}
const HEALTH = {
  server: { version: '3.54.1', engine: 'sqlite' },
  file: FILE,
  status: { available: true, sqlite: true, fileBytes: FILE.sizeBytes, walBytes: 4096, writable: true, pageSize: 4096, pages: 10240, freePages: 3072, freeBytes: 3072 * 4096, journalMode: 'wal', autoVacuum: 'none', encoding: 'UTF-8', userVersion: 3, readOnly: true },
  processes: { available: false, reason: 'not_supported', items: [] },
  lockWaits: { available: false, reason: 'not_supported', items: [] },
  slowQueries: { available: false, reason: 'not_supported', items: [] },
}

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null })
    const [status, body] = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}

describe('SQLite files (#549)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en'; delete window.kuaElectron })

  it('the view names the file, says rows are not counted, holds agents at level 1, and shows the file\'s pages for health', async () => {
    respond(url => (url.includes('/overview') ? [200, OVERVIEW] : url.includes('/health') ? [200, HEALTH] : [200, {}]))
    const wrapper = mount(MysqlView, { props: { profileId: 's1', activeService: 'overview' } })
    await flushPromises()
    expect(wrapper.get('[data-test="mysql-server"]').text()).toBe('SQLite 3.54.1 · app.db')
    expect(wrapper.get('[data-test="mysql-card-file"]').text()).toContain('40 MiB')
    expect(wrapper.find('[data-test="mysql-card-schemas"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="sqlite-no-stats"]').exists()).toBe(true)
    // Level 2 reads rows (#549); level 3 is a later step.
    expect(wrapper.get('[data-test="mysql-level-3"] input').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-test="mysql-level-2"] input').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('[data-test="mysql-level-1"] input').attributes('disabled')).toBeUndefined()
    expect(wrapper.find('[data-test="mysql-level-soon"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="mysql-grant"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="sqlite-read-only"]').exists()).toBe(true)

    await wrapper.setProps({ activeService: 'health' })
    await flushPromises()
    expect(wrapper.get('[data-test="sqlite-card-free"]').classes()).toContain('warn')
    expect(wrapper.get('[data-test="sqlite-card-free"]').text()).toContain('30 %')
    expect(wrapper.get('[data-test="sqlite-card-journal"]').text()).toContain('wal')
    expect(wrapper.find('[data-test="mysql-processes"]').exists()).toBe(false)
  })

  it('the dialog takes a file path, hides server settings and tunnels, and takes agents up to level 2', async () => {
    const calls = respond(url => (url === '/api/cloud/mysql/test' ? [200, { ok: true, version: '3.54.1', engine: 'sqlite', latencyMs: 4, grants: ['read-only app.db'] }] : [200, {}]))
    window.kuaElectron = { openFileDialog: vi.fn(async () => '/home/me/app.db') }
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-name"]').setValue('App')
    await wrapper.get('[data-test="db-engine-sqlite"]').trigger('click')
    for (const hidden of ['db-host', 'db-user', 'db-tls-modes', 'db-use-string', 'db-tab-ssh', 'db-tab-socks', 'db-tab-http']) {
      expect(wrapper.find(`[data-test="${hidden}"]`).exists(), hidden).toBe(false)
    }
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="db-sqlite-browse"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="db-sqlite-path"]').element.value).toBe('/home/me/app.db')
    await wrapper.get('[data-test="db-tab-agents"]').trigger('click')
    expect(wrapper.find('[data-test="db-sqlite-levels"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="db-agent-schemas"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="db-write-user"]').exists()).toBe(false)
    // Level 2 reads rows (#549); level 3 is not offered yet. Columns to mask are the connection's.
    const levels = wrapper.findAll('[data-test="db-level"] option')
    expect(levels[3].attributes('disabled')).toBeDefined()
    expect(levels[3].text()).toMatch(/soon/i)
    expect(levels[2].text()).not.toMatch(/soon/i)
    expect(wrapper.find('[data-test="db-mask-columns"]').exists()).toBe(true)
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    expect(calls.find(call => call.url === '/api/cloud/mysql/test').body.keys).toEqual({ DB_ENGINE: 'sqlite', DB_SQLITE_PATH: '/home/me/app.db', DB_SQLITE_WRITES: 'false', MYSQL_ENVIRONMENT: 'development', MYSQL_AI_LEVEL: '0' })
    // Changes to the file (#549): off by default, and the dialog says what turning them on does.
    await wrapper.get('[data-test="db-tab-main"]').trigger('click')
    expect(wrapper.find('[data-test="db-sqlite-readonly"]').exists()).toBe(true)
    await wrapper.get('[data-test="db-sqlite-writes"]').setValue(true)
    expect(wrapper.find('[data-test="db-sqlite-readonly"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="db-sqlite-writes-hint"]').text()).toMatch(/copies the file/)
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    expect(calls.filter(call => call.url === '/api/cloud/mysql/test').at(-1).body.keys.DB_SQLITE_WRITES).toBe('true')
    wrapper.unmount()
  })

  it('in a browser there is no file picker: the person types the path', async () => {
    respond(() => [200, {}])
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-engine-sqlite"]').trigger('click')
    expect(wrapper.find('[data-test="db-sqlite-browse"]').exists()).toBe(false)
    await wrapper.get('[data-test="db-sqlite-path"]').setValue('/srv/data/app.sqlite')
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeUndefined()
    wrapper.unmount()
  })
})
