import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import DatabaseConnectModal from '../components/modals/DatabaseConnectModal.vue'
import { settings } from '../composables/useSettings'
import { useEnvStore } from '../stores/useEnvStore'

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    const call = { url: String(url), method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null, headers: options.headers || {} }
    calls.push(call)
    const [status, body] = handler(call)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}

const mountModal = props => mount(DatabaseConnectModal, { props: { show: true, ...props }, attachTo: document.body, global: { stubs: { Teleport: true } } })

describe('DatabaseConnectModal (#544)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = '' })

  it('fills the fields from a connection string, tests without saving, and connects only when the test passes', async () => {
    let answer = { ok: false, error: "Access denied for user 'kua_ro'", code: 'invalid_credentials' }
    const calls = respond(call => {
      if (call.url === '/api/cloud/mysql/test') return [200, answer]
      if (call.url === '/api/cloud/envs/profiles' && call.method === 'POST') return [200, { id: 'new1', name: call.body.name, provider: 'mysql', category: call.body.category }]
      return [200, {}]
    })
    const wrapper = mountModal()
    await flushPromises()
    // Engines not built yet are visible but cannot be chosen.
    expect(wrapper.get('[data-test="db-engine-redis"]').attributes('disabled')).toBeDefined()
    expect(wrapper.get('[data-test="db-engine-mariadb"]').attributes('disabled')).toBeUndefined()

    await wrapper.get('[data-test="db-name"]').setValue('Shop')
    await wrapper.get('[data-test="db-group"]').setValue('Prod/EU')
    await wrapper.get('[data-test="db-use-string"]').setValue(true)
    await wrapper.get('[data-test="db-string"]').setValue('mariadb://kua_ro:s3cret@db.example.lan:3307/shop?ssl-mode=DISABLED')
    expect(wrapper.vm.form).toMatchObject({ engine: 'mariadb', host: 'db.example.lan', port: '3307', user: 'kua_ro', password: 's3cret', database: 'shop', tls: 'off' })

    await wrapper.get('[data-test="db-connect-button"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="db-result"]').text()).toContain('The server refused the user or the password')
    expect(calls.some(call => call.url === '/api/cloud/envs/profiles')).toBe(false)
    expect(calls.find(call => call.url === '/api/cloud/mysql/test').body.keys).toMatchObject({ DB_ENGINE: 'mariadb', MYSQL_HOST: 'db.example.lan', MYSQL_PORT: '3307', MYSQL_PASSWORD: 's3cret', MYSQL_TLS: 'off' })

    answer = { ok: true, version: '11.8.1-MariaDB', engine: 'mariadb', latencyMs: 4, grants: ['GRANT PROCESS ON *.*'], performanceSchema: false, writer: null }
    await wrapper.get('[data-test="db-connect-button"]').trigger('click')
    await flushPromises()
    const created = calls.find(call => call.url === '/api/cloud/envs/profiles' && call.method === 'POST')
    expect(created.body).toMatchObject({ name: 'Shop', category: 'Prod/EU', provider: 'mysql' })
    expect(created.body.keys.MYSQL_SOCKET).toBeUndefined()
    expect(wrapper.emitted('connect')).toEqual([['new1']])
  })

  it('edits a connection: loads its settings, keeps stored passwords and sends only what changed', async () => {
    const calls = respond(call => {
      if (call.url === '/api/cloud/mysql/connection') return [200, { settings: { DB_ENGINE: 'mysql', MYSQL_HOST: 'db', MYSQL_PORT: '3306', MYSQL_USER: 'kua_ro', MYSQL_TLS: 'verify', MYSQL_AI_LEVEL: '1' }, stored: { MYSQL_PASSWORD: true, MYSQL_WRITE_PASSWORD: false } }]
      if (call.url === '/api/cloud/envs/profiles/p1' && call.method === 'PUT') return [200, { id: 'p1', name: call.body.name, provider: 'mysql', category: call.body.category }]
      return [200, {}]
    })
    useEnvStore().profiles = [{ id: 'p1', name: 'Shop', provider: 'mysql', category: 'Prod' }]
    const wrapper = mountModal({ profileId: 'p1' })
    await flushPromises()
    expect(calls[0].headers['X-Profile-Id']).toBe('p1')
    expect(wrapper.get('[data-test="db-password"]').attributes('placeholder')).toBe('Stored; leave blank to keep it')
    expect(wrapper.get('[data-test="db-name"]').element.value).toBe('Shop')

    await wrapper.get('[data-test="db-port"]').setValue('3307')
    await wrapper.get('[data-test="db-save"]').trigger('click')
    await flushPromises()
    const put = calls.find(call => call.method === 'PUT')
    expect(put.body).toMatchObject({ name: 'Shop', category: 'Prod' })
    expect(put.body.keys).toEqual({ MYSQL_PORT: '3307' })
    expect(wrapper.emitted('saved')).toEqual([['p1']])
  })

  it('shows the tunnel tabs as coming with #545', async () => {
    respond(() => [200, {}])
    const wrapper = mountModal()
    await flushPromises()
    await wrapper.get('[data-test="db-tab-ssh"]').trigger('click')
    expect(wrapper.get('[data-test="db-transport-soon"]').text()).toContain('#545')
  })
})
