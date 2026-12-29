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

  it('a Redis request (#547) shows one key, its state now and after, and no rehearsal', async () => {
    const plan = {
      ...PLAN, engine: 'redis', kind: 'set', table: { schema: 'db0', name: 'user:1' }, sql: 'SET "user:1" "Ana"', environment: 'other', expectedRows: 1, tableInfo: undefined,
      dryRun: { available: true, affectedRows: 1, before: { columns: [{ name: 'type' }, { name: 'ttl' }, { name: 'value' }], rows: [['string', '60 s', 'Bea']] }, after: { columns: [{ name: 'type' }, { name: 'ttl' }, { name: 'value' }], rows: [['string', 'none', 'Ana']] } },
      risk: { level: 'medium', reasons: [] }, notes: ['redis_set_drops_ttl'],
    }
    respond(() => [200, { changes: [plan] }])
    const wrapper = mount(MysqlChanges, { props: { profileId: 'r1' } })
    await flushPromises()
    const card = wrapper.get(`[data-test="mysql-change-${plan.id}"]`)
    expect(card.text()).toContain('SET')
    expect(card.text()).toContain('db0.user:1')
    expect(card.get('[data-test="mysql-change-redis"]').text()).toContain('Redis has no rollback')
    expect(card.text()).not.toContain('Rows it changes')
    expect(card.text()).toContain('The key now and after the change')
    expect(card.text()).not.toContain('rolled back')
    expect(card.text()).toContain('SET without EX removes the TTL')
  })

  it('a Firestore request (#550) shows one document, its state now and as KUA writes it, and what it costs', async () => {
    const plan = {
      ...PLAN, engine: 'firestore', kind: 'update', table: { schema: '(default)', name: 'users/u1' }, sql: 'updateDocument("users/u1", {"set": {"plan": "pro"}})', environment: 'other', expectedRows: 1, tableInfo: undefined,
      dryRun: { available: true, affectedRows: 1, before: { columns: [{ name: 'field' }, { name: 'value' }], rows: [['plan', 'free']] }, after: { columns: [{ name: 'field' }, { name: 'value' }], rows: [['plan', 'pro']] } },
      firestore: { fingerprint: 'x', undoPossible: true, cost: { reads: 1, writes: 1, deletes: 0, billing: 'on-demand', usd: 0.0000012 } },
      risk: { level: 'medium', reasons: [] },
    }
    respond(() => [200, { changes: [plan] }])
    const wrapper = mount(MysqlChanges, { props: { profileId: 'f1' } })
    await flushPromises()
    const card = wrapper.get(`[data-test="mysql-change-${plan.id}"]`)
    expect(card.get('[data-test="mysql-change-firestore"]').text()).toContain('update time')
    expect(card.get('[data-test="mysql-change-firestore-cost"]').text()).toContain('Billed by Google')
    expect(card.text()).toContain('The document now and as KUA will write it')
    expect(card.text()).not.toContain('Rows it changes')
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

  it('approve all (#632): one confirmation for the pending requests of this connection, oldest first', async () => {
    const newer = { ...PLAN, id: '22222222-3333-4444-5555-666666666666', createdAt: '2026-12-23T13:00:00Z' }
    const other = { ...PLAN, id: '33333333-4444-5555-6666-777777777777', profileId: 'm2' }
    const undo = { ...PLAN, id: '44444444-5555-6666-7777-888888888888', revertOf: PLAN.id }
    const noWriter = { ...PLAN, id: '55555555-6666-7777-8888-999999999999', canApply: false }
    let stored = [newer, PLAN, other, undo, noWriter]
    const calls = respond(() => [200, { changes: stored }])
    window.kuaElectron = {
      approveMysqlChange: vi.fn(),
      approveMysqlChanges: vi.fn(async ids => {
        stored = stored.map(plan => (plan.id === ids[0] ? { ...plan, status: 'applied', affectedRows: 2 } : plan))
        return { results: [{ id: ids[0], plan: stored.find(plan => plan.id === ids[0]) }, { id: ids[1], error: 'Rows changed since the request', code: 'row_changed' }], stopped: true }
      }),
    }
    const wrapper = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    const button = wrapper.get('[data-test="mysql-changes-approve-all"]')
    expect(button.text()).toBe('Approve all (2)…')
    await button.trigger('click')
    await flushPromises()
    expect(window.kuaElectron.approveMysqlChanges).toHaveBeenCalledWith([PLAN.id, newer.id])
    expect(calls.every(call => call.method === 'GET'), 'the approval never goes through fetch').toBe(true)
    expect(wrapper.get('[data-test="mysql-changes-batch-outcome"]').text()).toBe('Applied 1, then stopped at shop.orders: Rows changed since the request. 0 more still wait for you.')
  })

  it('approve all: hidden with one request or in the browser; a batch too long to show says so', async () => {
    respond(() => [200, { changes: [PLAN] }])
    window.kuaElectron = { approveMysqlChange: vi.fn(), approveMysqlChanges: vi.fn() }
    const single = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    expect(single.find('[data-test="mysql-changes-approve-all"]').exists()).toBe(false)

    const two = [PLAN, { ...PLAN, id: '22222222-3333-4444-5555-666666666666' }]
    respond(() => [200, { changes: two }])
    delete window.kuaElectron
    const browser = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    expect(browser.find('[data-test="mysql-changes-approve-all"]').exists()).toBe(false)

    window.kuaElectron = { approveMysqlChange: vi.fn(), approveMysqlChanges: vi.fn(async () => ({ error: 'x', code: 'too_long' })) }
    const desktop = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    await desktop.get('[data-test="mysql-changes-approve-all"]').trigger('click')
    await flushPromises()
    expect(desktop.get('[role="alert"]').text()).toContain('too long to show in one confirmation')
  })

  it('shows the online DDL estimate of a DDL request', async () => {
    const ddl = { ...PLAN, kind: 'ddl', ddl: 'alter table', sql: 'ALTER TABLE shop.orders MODIFY total DECIMAL(12,2)', dryRun: { available: false }, ddlImpact: { algorithm: 'copy', lock: 'shared', rebuild: false, enforced: null } }
    respond(() => [200, { changes: [ddl] }])
    const wrapper = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    expect(wrapper.get('[data-test="mysql-change-online"]').text()).toBe('Online DDL (estimate): COPY (copies the table), lock shared: reads go on, writes wait')
  })

  it('in the desktop app, an applied change can be undone: KUA proposes it and opens its approval', async () => {
    const applied = { ...PLAN, status: 'applied', affectedRows: 2, undo: { available: true, rows: 2 } }
    const undo = { ...PLAN, id: '99999999-2222-3333-4444-555555555555', revertOf: PLAN.id, requestedBy: 'ui', sealed: true, sql: "UPDATE `shop`.`orders` SET `total` = CASE WHEN (`id`) = (1) THEN '10.00' ELSE `total` END WHERE (`id`) IN ((1))" }
    let list = [applied]
    const calls = respond((url, options) => {
      if (url.endsWith('/revert')) { list = [undo, { ...applied, revertedBy: undo.id }]; return [200, undo] }
      return [200, { changes: list }]
    })
    window.kuaElectron = { approveMysqlChange: vi.fn(async () => ({ cancelled: true })), desktopToken: vi.fn(async () => 'per-launch-token') }
    const wrapper = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    await wrapper.get('[data-test="mysql-changes-all"]').trigger('click')
    expect(wrapper.get('[data-test="mysql-change-undo"]').text()).toContain('KUA kept the 2 rows as they were')
    await wrapper.get(`[data-test="mysql-change-revert-${PLAN.id}"]`).trigger('click')
    await flushPromises()
    const asked = calls.find(call => call.url.endsWith('/revert'))
    expect([asked.method, asked.headers['X-KUA-Desktop-Token']]).toEqual(['POST', 'per-launch-token'])
    expect(window.kuaElectron.approveMysqlChange).toHaveBeenCalledWith(undo.id)
    expect(wrapper.get('[data-test="mysql-change-revert-of"]').text()).toContain(PLAN.id)
    expect(wrapper.text()).toContain('undo you asked for')
  })

  it('without the desktop app, an undo shows that it exists but not its values', async () => {
    const sealed = { ...PLAN, id: '99999999-2222-3333-4444-555555555555', revertOf: PLAN.id, requestedBy: 'ui', sealed: true, sql: undefined }
    respond(() => [200, { changes: [sealed, { ...PLAN, status: 'applied', undo: { available: false, reason: 'no_primary_key' } }] }])
    const wrapper = mount(MysqlChanges, { props: { profileId: 'm1' } })
    await flushPromises()
    expect(wrapper.get('[data-test="mysql-change-sealed"]').text()).toMatch(/only in the desktop app/)
    await wrapper.get('[data-test="mysql-changes-all"]').trigger('click')
    expect(wrapper.get('[data-test="mysql-change-undo"]').text()).toContain('no primary key')
  })
})
