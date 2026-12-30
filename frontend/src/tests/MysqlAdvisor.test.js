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

  it('Redis records its workload too (#603): commands per second, hit rate and commands by time', async () => {
    const redisLoad = {
      ...WORKLOAD, counters: { keyspace_hits: 300, keyspace_misses: 700, evicted_keys: 4 },
      digests: [{ digest: 'GET', schema: null, text: 'GET', calls: 900, avgMs: 0.02, share: 0.7 }],
    }
    respond(url => [200, url.includes('/advisor') ? { ...REPORT, recording: true } : { recording: true, workload: redisLoad }])
    const wrapper = mount(MysqlAdvisor, { props: { profileId: 'r1', engine: 'redis' } })
    await flushPromises()
    expect(wrapper.find('[data-test="mysql-advisor-recording"]').exists()).toBe(true)
    const load = wrapper.get('[data-test="mysql-advisor-load"]').text()
    expect(load).toContain('Commands/s')
    expect(wrapper.get('[data-test="mysql-advisor-hit-rate"]').text()).toContain('30%')
    expect(load).toContain('Keys evicted')
    const digests = wrapper.get('[data-test="mysql-advisor-digests"]').text()
    expect(digests).toContain('Command')
    expect(digests).toContain('GET')
    expect(wrapper.text()).toContain('Commands by time')
  })

  it('MongoDB shows operations per second, documents examined per returned and collections by time (#603)', async () => {
    const mongoLoad = {
      ...WORKLOAD, counters: { scanned_objects: 50000, returned_documents: 100 },
      digests: [{ digest: 'shop.orders', schema: 'shop', text: 'orders', calls: 40, avgMs: 12, share: 0.9 }],
    }
    respond(url => [200, url.includes('/advisor') ? { ...REPORT, recording: true } : { recording: true, workload: mongoLoad }])
    const wrapper = mount(MysqlAdvisor, { props: { profileId: 'g1', engine: 'mongo' } })
    await flushPromises()
    expect(wrapper.get('[data-test="mysql-advisor-load"]').text()).toContain('Operations/s')
    expect(wrapper.get('[data-test="mysql-advisor-examined"]').text()).toContain('500')
    expect(wrapper.get('[data-test="mysql-advisor-digests"]').text()).toContain('shop · orders')
  })

  it('SQLite and DynamoDB connections record no workload', async () => {
    respond(url => [200, url.includes('/advisor') ? REPORT : {}])
    for (const engine of ['sqlite', 'dynamodb']) {
      const wrapper = mount(MysqlAdvisor, { props: { profileId: 'x', engine } })
      await flushPromises()
      expect(wrapper.find('[data-test="mysql-advisor-recording"]').exists()).toBe(false)
    }
  })

  it('shows trends, and the desktop app turns a suggestion into a request and confirms it (#541)', async () => {
    const sql = 'OPTIMIZE TABLE `shop`.`logs`'
    const report = {
      ...REPORT, hasWriter: true,
      findings: [{ id: 'fragmented_table', severity: 'low', category: 'tables', params: {}, count: 1, items: [], truncated: false, suggestions: [sql], requestable: [sql] }],
      trends: { enough: true, spikes: [], quietHour: { hour: 4, qps: 1.5, hoursObserved: 20 }, growth: { days: 9, needDays: 7, total: null, tables: [{ schema: 'shop', table: 'logs', bytes: 1048576, perDayBytes: 1048576, in30DaysBytes: 31457280, in90DaysBytes: 94371840 }] } },
    }
    const calls = respond(url => [200, url.includes('/advisor/requests') ? { id: 'c1', status: 'pending' } : url.includes('/advisor') ? report : { recording: false }])
    const browser = mount(MysqlAdvisor, { props: { profileId: 'm1' } })
    await flushPromises()
    expect(browser.get('[data-test="mysql-advisor-trends"]').text()).toContain('04:00–05:00')
    expect(browser.get('[data-test="mysql-advisor-growth"]').text()).toContain('30.0 MiB')
    expect(browser.find('[data-test="mysql-advisor-request"]').exists()).toBe(false)

    window.kuaElectron = { approveMysqlChange: vi.fn(async () => ({ cancelled: true })) }
    try {
      const wrapper = mount(MysqlAdvisor, { props: { profileId: 'm1' } })
      await flushPromises()
      await wrapper.get('[data-test="mysql-advisor-request"]').trigger('click')
      await flushPromises()
      expect(calls.some(call => call.method === 'POST' && call.url.endsWith('/advisor/requests'))).toBe(true)
      expect(window.kuaElectron.approveMysqlChange).toHaveBeenCalledWith('c1')
      expect(wrapper.get('[data-test="mysql-advisor-outcome"]').text()).toContain('waiting in Requests')
      window.kuaElectron.approveMysqlChange.mockResolvedValue({ plan: { id: 'c1', status: 'failed', error: 'refused' } })
      await wrapper.get('[data-test="mysql-advisor-request"]').trigger('click')
      await flushPromises()
      expect(wrapper.get('[data-test="mysql-advisor-outcome"]').text()).toBe('refused')
    } finally { delete window.kuaElectron }
  })
})
