import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

import MysqlChanges from '../components/cloud/MysqlChanges.vue'
import { settings } from '../composables/useSettings'

const PLAN = {
  id: '11111111-2222-3333-4444-555555555555',
  profileId: 'm1',
  status: 'pending',
  kind: 'update',
  table: { schema: 'shop', name: 'orders' },
  sql: 'UPDATE shop.orders SET total = 0 WHERE id < 3',
  reason: 'reset test totals',
  environment: 'production',
  expectedRows: 2,
  canApply: true,
  tableInfo: { rowsEstimate: 40, dataBytes: 16384, indexBytes: 0 },
  dryRun: {
    available: true,
    affectedRows: 2,
    before: { columns: [{ name: 'id' }, { name: 'email' }, { name: 'total' }], rows: [['1', '[masked]', '10.00']], rowCount: 1 },
    after: { columns: [{ name: 'id' }, { name: 'email' }, { name: 'total' }], rows: [['1', '[masked]', '0.00']], rowCount: 1 },
  },
  risk: { level: 'high', reasons: ['production'] },
  requestedBy: 'mcp',
  createdAt: '2026-12-23T12:00:00Z',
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

describe('MysqlChanges (#534)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })
  afterEach(() => { delete window.kuaElectron })

  it('shows what was asked, the rehearsal and the risk', async () => {
    respond(() => [200, { changes: [PLAN] }])
    const wrapper = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    const card = wrapper.get(`[data-test="mysql-change-${PLAN.id}"]`)
    expect(card.get('[data-test="mysql-change-sql"]').text()).toBe(PLAN.sql)
    expect(card.text()).toContain('reset test totals')
    expect(card.text()).toContain('Rows it changes: 2')
    expect(card.text()).toContain('High risk')
    expect(card.text()).toContain('Production connection.')
    expect(card.text()).toContain('Rehearsal: 2 rows changed, then rolled back')
    expect(card.text()).toContain('[masked]')
  })

  it('the browser can reject but not approve: approving belongs to the desktop app', async () => {
    let stored = PLAN
    const calls = respond(url => {
      if (url.endsWith('/reject')) stored = { ...PLAN, status: 'rejected' }
      if (url.endsWith('/reject')) return [200, stored]
      return [200, { changes: url.includes('status=pending') && stored.status !== 'pending' ? [] : [stored] }]
    })
    const wrapper = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    expect(wrapper.find(`[data-test="mysql-change-approve-${PLAN.id}"]`).exists()).toBe(false)
    expect(wrapper.get('[data-test="mysql-change-desktop-only"]').text()).toMatch(/desktop app/)
    await wrapper.get(`[data-test="mysql-change-reject-${PLAN.id}"]`).trigger('click')
    await flushPromises()
    expect(calls.some(call => call.method === 'POST' && call.url.endsWith(`/changes/${PLAN.id}/reject`))).toBe(true)
    expect(calls.some(call => /apply|approve/.test(call.url)), 'nothing approves over HTTP').toBe(false)
    expect(wrapper.text()).toContain('No change is waiting for you.')
  })

  it('in the desktop app, approving goes through its native confirmation', async () => {
    let stored = PLAN
    const calls = respond(url => [200, { changes: url.includes('status=pending') && stored.status !== 'pending' ? [] : [stored] }])
    window.kuaElectron = { approveMysqlChange: vi.fn(async () => {
      stored = { ...PLAN, status: 'applied', affectedRows: 2, binlog: { file: 'binlog.000002', position: 1234 } }
      return { plan: stored }
    }) }
    const wrapper = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    await wrapper.get(`[data-test="mysql-change-approve-${PLAN.id}"]`).trigger('click')
    await flushPromises()
    expect(window.kuaElectron.approveMysqlChange).toHaveBeenCalledWith(PLAN.id)
    expect(calls.every(call => call.method === 'GET'), 'the approval never goes through fetch').toBe(true)
    await wrapper.get('[data-test="mysql-changes-all"]').trigger('click')
    expect(wrapper.get('[data-test="mysql-change-outcome"]').text()).toContain('Applied: 2 rows changed · binlog binlog.000002:1234')
  })

  it('a cancelled dialog changes nothing, and an error is shown', async () => {
    respond(() => [200, { changes: [PLAN] }])
    window.kuaElectron = { approveMysqlChange: vi.fn().mockResolvedValueOnce({ cancelled: true }).mockResolvedValueOnce({ error: 'KUA server did not answer' }) }
    const wrapper = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    await wrapper.get(`[data-test="mysql-change-approve-${PLAN.id}"]`).trigger('click')
    await flushPromises()
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    await wrapper.get(`[data-test="mysql-change-approve-${PLAN.id}"]`).trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toBe('KUA server did not answer')
  })
})
