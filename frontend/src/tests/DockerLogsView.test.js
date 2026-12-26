import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import DockerLogsView from '../components/cloud/logs/DockerLogsView.vue'

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', headers: options.headers || {}, body: options.body ? JSON.parse(options.body) : null })
    const [status, body] = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve('') })
  })
  return calls
}

describe('DockerLogsView (#197)', () => {
  it('lists the host\'s containers, caches one under docker:<host>, and marks a removed container', async () => {
    let groups = [{ logGroup: 'old-api-1', events: 10, bytes: 100 }]
    const calls = respond((url, options) => {
      if (url === '/api/cloud/docker/logs/containers') return [200, { containers: [{ name: 'shop-api-1', image: 'shop/api:2', state: 'running', compose: { project: 'shop', service: 'api' }, cached: false }] }]
      if (url.startsWith('/api/cloud/docker/logs/log-cache') && options.method === 'POST') { groups = [...groups, { logGroup: 'shop-api-1', events: 42, bytes: 4000 }]; return [200, { inserted: 42 }] }
      if (url.startsWith('/api/cloud/docker/logs/log-cache')) return [200, { groups }]
      if (url.includes('/log-scans')) return [200, { scans: [], active: 0, usage: { bytes: 0, budgetBytes: 1 } }]
      return [200, {}]
    })
    const wrapper = mount(DockerLogsView, { props: { profileId: 'h1' } })
    await flushPromises()
    expect(calls.find(call => call.url === '/api/cloud/docker/logs/containers').headers['X-Profile-Id']).toBe('docker:h1')
    await wrapper.get('[data-test="docker-logs-cache-shop-api-1"]').trigger('click')
    await flushPromises()
    const post = calls.find(call => call.method === 'POST')
    expect(post.body).toEqual({ group: 'shop-api-1', historyHours: 24 })
    await wrapper.get('[data-test="docker-logs-view-cache"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="docker-logs-cache"]').text()).toContain('shop-api-1')
    expect(wrapper.findAll('[data-test="docker-logs-gone"]')).toHaveLength(1)
    wrapper.unmount()
  })
})
