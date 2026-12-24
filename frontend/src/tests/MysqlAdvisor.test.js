import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import MysqlAdvisor from '../components/cloud/MysqlAdvisor.vue'
import { settings } from '../composables/useSettings'
import { useEnvStore } from '../stores/useEnvStore'

const REPORT = {
  recording: false, coverage: { since: null, samples: 0 }, lastError: null,
  findings: [
    { id: 'redundant_index', severity: 'medium', category: 'indexes', params: {}, count: 1, items: [{ schema: 'shop', table: 'orders', index: 'by_customer', columns: ['customer_id'], coveredBy: 'by_customer_date', coveredColumns: ['customer_id', 'created'] }], truncated: false, suggestions: ['ALTER TABLE `shop`.`orders` DROP INDEX `by_customer`'] },
  ],
  passed: [], sources: [{ id: 'workload', reason: 'not_recorded' }],
}
const WORKLOAD = {
  enough: true, rates: { qps: 12.5 }, peak: { threadsConnected: 9, threadsRunning: 3 }, restarts: 0,
  series: [{ t: 1, qps: 10 }, { t: 2, qps: 15 }],
  digests: [{ digest: 'd1', schema: 'shop', text: 'SELECT * FROM `orders` WHERE `status` = ?', calls: 500, avgMs: 40, share: 0.6, examinedPerSent: 5000, noIndexCalls: 500 }],
}

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET' })
    const [status, body] = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}

describe('MysqlAdvisor (#541)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })
  afterEach(() => vi.restoreAllMocks())

  it('shows the findings with their evidence and suggestions, and what it could not check', async () => {
    respond(url => [200, url.includes('/advisor') ? REPORT : { recording: false, coverage: REPORT.coverage }])
    const wrapper = mount(MysqlAdvisor, { props: { profileId: 'm1' } })
    await flushPromises()
    const finding = wrapper.get('[data-test="mysql-advisor-finding-redundant_index"]')
    expect(finding.text()).toContain('Redundant indexes (1)')
    expect(finding.text()).toContain('by_customer_date')
    expect(finding.get('[data-test="mysql-advisor-suggestions"]').text()).toBe('ALTER TABLE `shop`.`orders` DROP INDEX `by_customer`;')
    expect(wrapper.get('[data-test="mysql-advisor-sources"]').text()).toContain('Workload checks: turn workload recording on')
    expect(wrapper.text()).toContain('Not recording')
  })

  it('turning recording on stores the key, takes a first sample and shows the load', async () => {
    let recording = false
    const calls = respond(url => {
      if (url.includes('/advisor')) return [200, { ...REPORT, recording, coverage: { since: '2026-12-24T10:00:00Z', samples: recording ? 1 : 0 } }]
      if (url.includes('/workload/sample')) return [200, { ok: true }]
      return [200, { recording, workload: recording ? WORKLOAD : undefined }]
    })
    const store = useEnvStore()
    store.updateProfile = vi.fn(async (_id, { keys }) => { recording = keys.MYSQL_WORKLOAD === 'on'; return { id: 'm1' } })
    const wrapper = mount(MysqlAdvisor, { props: { profileId: 'm1' } })
    await flushPromises()
    await wrapper.get('[data-test="mysql-advisor-record"]').setValue(true)
    await flushPromises()
    expect(store.updateProfile).toHaveBeenCalledWith('m1', { keys: { MYSQL_WORKLOAD: 'on' } })
    expect(calls.some(call => call.url.includes('/workload/sample') && call.method === 'POST')).toBe(true)
    expect(wrapper.get('[data-test="mysql-advisor-load"]').text()).toContain('12.5')
    expect(wrapper.get('[data-test="mysql-advisor-digests"]').text()).toContain('60%')
    await wrapper.get('[data-test="mysql-advisor-window-168"]').trigger('click')
    await flushPromises()
    expect(calls.some(call => call.url.includes('/advisor?hours=168'))).toBe(true)
  })
})
