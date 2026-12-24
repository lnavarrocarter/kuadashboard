import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import EnvManagerView from '../components/cloud/EnvManagerView.vue'
import { useMysqlChanges } from '../composables/useMysqlChanges'
import { settings } from '../composables/useSettings'
import { useEnvStore } from '../stores/useEnvStore'

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET' })
    const [status, body] = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}

describe('deleting a database connection (#556)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'es' })
  afterEach(() => { vi.restoreAllMocks(); settings.lang = 'en' })

  it('pendingFor counts only that connection, and an unreachable plugin counts 0', async () => {
    respond(() => [200, { changes: [{ id: 'a', profileId: 'm1' }, { id: 'b', profileId: 'm1' }, { id: 'c', profileId: 'm2' }] }])
    expect(await useMysqlChanges().pendingFor('m1')).toBe(2)
    respond(() => [404, { error: 'off', code: 'PLUGIN_DISABLED' }])
    expect(await useMysqlChanges().pendingFor('m1')).toBe(0)
  })

  it('the confirmation says how many requests are cancelled, and the badge reads again after deleting', async () => {
    const calls = respond(url => {
      if (url.includes('/api/cloud/mysql/changes')) return [200, { changes: [{ id: 'a', profileId: 'm1' }, { id: 'b', profileId: 'm1' }] }]
      if (url.includes('/api/cloud/envs/profiles/m1')) return [200, { success: true, cancelledRequests: 2 }]
      return [200, { profiles: [] }]
    })
    const wrapper = mount(EnvManagerView, { attachTo: document.body })
    await flushPromises()
    useEnvStore().profiles = [{ id: 'm1', name: 'Tienda', provider: 'mysql', category: '' }]
    await flushPromises()
    await wrapper.vm.$.setupState.confirmDelete({ id: 'm1', name: 'Tienda', provider: 'mysql' })
    await flushPromises()
    expect(document.body.textContent).toContain('Se cancelarán 2 solicitud(es) pendiente(s) de esta conexión.')
    const before = calls.filter(call => call.url.includes('/changes')).length
    await wrapper.vm.$.setupState.doDelete()
    await flushPromises()
    expect(calls.some(call => call.method === 'DELETE' && call.url.includes('/profiles/m1'))).toBe(true)
    expect(calls.filter(call => call.url.includes('/changes')).length).toBeGreaterThan(before)
    wrapper.unmount()
  })

  it('other providers ask nothing about requests', async () => {
    const calls = respond(() => [200, { profiles: [] }])
    const wrapper = mount(EnvManagerView, { attachTo: document.body })
    await flushPromises()
    await wrapper.vm.$.setupState.confirmDelete({ id: 'a1', name: 'AWS', provider: 'aws' })
    await flushPromises()
    expect(calls.some(call => call.url.includes('/api/cloud/mysql/changes'))).toBe(false)
    expect(document.body.textContent).not.toContain('solicitud(es)')
    wrapper.unmount()
  })
})
