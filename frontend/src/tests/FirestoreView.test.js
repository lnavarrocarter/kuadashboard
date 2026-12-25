import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import FirestoreView from '../components/cloud/FirestoreView.vue'
import DatabaseConnectModal from '../components/modals/DatabaseConnectModal.vue'
import { useEnvStore } from '../stores/useEnvStore'
import { settings } from '../composables/useSettings'

const OVERVIEW = {
  server: { engine: 'firestore', version: 'Firestore', project: 'shop-prod', database: '(default)', emulator: false },
  database: { available: true, id: '(default)', type: 'native', location: 'nam5', edition: 'standard', concurrency: 'PESSIMISTIC', pitr: false, deleteProtection: true },
  collections: { available: true, truncated: false, items: [{ name: 'orders', indexes: 2, ttl: [] }, { name: 'users', indexes: 1, ttl: ['expiresAt'] }] },
  indexes: { available: true, items: [
    { id: 'i1', group: 'orders', scope: 'collection', fields: [{ field: 'status', kind: 'ascending' }], state: 'ready' },
    { id: 'i2', group: 'orders', scope: 'collection', fields: [{ field: 'status', kind: 'ascending' }, { field: 'created', kind: 'descending' }], state: 'creating' },
    { id: 'i3', group: 'users', scope: 'collection-group', fields: [{ field: 'tags', kind: 'array-contains' }], state: 'ready' },
  ] },
  ttl: { available: true, items: [{ group: 'users', field: 'expiresAt', state: 'active' }] },
  totals: { collections: 2, indexes: 3, ttl: 1 },
  cost: { reads: 1, usd: 3e-7 },
  policy: { level: 1, id: 'structure', production: false, writeApproval: 'kua-ui' },
  readAt: '2026-12-25T12:00:00Z',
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

describe('Firestore databases (#550)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  it('the overview shows the settings, counts and the cost of the read, and offers agents levels 1 to 3, and says level 3 needs a write profile', async () => {
    respond(url => (url.includes('/overview') ? [200, OVERVIEW] : [200, {}]))
    const wrapper = mount(FirestoreView, { props: { profileId: 'f1', activeService: 'overview' } })
    await flushPromises()
    expect(wrapper.get('[data-test="firestore-server"]').text()).toBe('shop-prod · (default)')
    expect(wrapper.get('[data-test="firestore-card-collections"]').text()).toContain('2')
    expect(wrapper.get('[data-test="firestore-card-pitr"]').classes()).toContain('warn')
    expect(wrapper.get('[data-test="firestore-cost"]').text()).toContain('1 billed document reads ($0.0000003)')
    expect(wrapper.get('[data-test="firestore-level-2"] input').attributes('disabled')).toBeUndefined()
    expect(wrapper.get('[data-test="firestore-level-3"] input').attributes('disabled')).toBeUndefined()
  })

  it('the collections list their indexes and TTL, and one opens its composite indexes without another call', async () => {
    const calls = respond(url => (url.includes('/overview') ? [200, OVERVIEW] : [200, {}]))
    const wrapper = mount(FirestoreView, { props: { profileId: 'f1', activeService: 'collections' } })
    await flushPromises()
    expect(wrapper.get('[data-test="firestore-collection-users"]').text()).toContain('expiresAt')
    await wrapper.get('[data-test="firestore-collection-orders"]').trigger('click')
    const detail = wrapper.get('[data-test="firestore-indexes"]').text()
    expect(detail).toContain('status ascending, created descending')
    expect(detail).toContain('creating')
    expect(calls.filter(call => call.url.includes('/schemas/'))).toHaveLength(0)
  })

  it('on the emulator the settings say why they are missing', async () => {
    respond(url => (url.includes('/overview') ? [200, { ...OVERVIEW, server: { ...OVERVIEW.server, emulator: true }, database: { available: false, reason: 'unsupported' } }] : [200, {}]))
    const wrapper = mount(FirestoreView, { props: { profileId: 'f1', activeService: 'overview' } })
    await flushPromises()
    expect(wrapper.get('[data-test="firestore-server"]').text()).toContain('emulator')
    expect(wrapper.find('[data-test="firestore-admin-unavailable"]').exists()).toBe(true)
  })

  it('the dialog takes a GCP profile or the emulator, no tunnel or user, masked fields, a write profile, and agents up to level 3', async () => {
    const store = useEnvStore()
    store.profiles = [{ id: 'gcp-1', name: 'Shop GCP', provider: 'gcp' }]
    const calls = respond(url => (url.includes('/gcloud-configs') ? [200, [{ name: 'dev' }]] : url === '/api/cloud/mysql/test' ? [200, { ok: true, version: 'Firestore', engine: 'firestore', grants: [] }] : [200, {}]))
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-name"]').setValue('Shop')
    await wrapper.get('[data-test="db-engine-firestore"]').trigger('click')
    await flushPromises()
    for (const hidden of ['db-host', 'db-user', 'db-tab-ssh']) expect(wrapper.find(`[data-test="${hidden}"]`).exists(), hidden).toBe(false)
    expect(wrapper.findAll('[data-test="db-firestore-profile"] option').map(option => option.text())).toEqual(['Choose a profile', 'Shop GCP', 'dev (gcloud)'])
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeDefined()
    // The emulator needs a project and no profile.
    await wrapper.get('[data-test="db-firestore-emulator"]').setValue('localhost:8080')
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="db-firestore-project"]').setValue('demo-app')
    await wrapper.get('[data-test="db-tab-agents"]').trigger('click')
    expect(wrapper.findAll('[data-test="db-level"] option').map(option => option.attributes('disabled') !== undefined)).toEqual([false, false, false, false])
    expect(wrapper.find('[data-test="db-firestore-levels"]').exists()).toBe(true)
    await wrapper.get('[data-test="db-mask-columns"]').setValue('nickname')
    await wrapper.get('[data-test="db-firestore-write-profile"]').setValue('emulator')
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    expect(calls.find(call => call.url === '/api/cloud/mysql/test').body.keys).toMatchObject({ DB_ENGINE: 'firestore', DB_GCP_PROJECT: 'demo-app', DB_FIRESTORE_EMULATOR: 'localhost:8080', MYSQL_MASK_COLUMNS: 'nickname', DB_FIRESTORE_WRITE_PROFILE: 'emulator' })
    wrapper.unmount()
  })
})
