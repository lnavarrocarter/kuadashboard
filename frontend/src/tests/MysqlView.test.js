import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import MysqlView from '../components/cloud/MysqlView.vue'
import { settings } from '../composables/useSettings'
import { usePlan } from '../composables/usePlan'

const section = items => ({ available: true, items })
const policyOf = level => ({ level, id: ['off', 'structure', 'read', 'request-writes'][level], production: false, writeApproval: 'kua-ui' })
const OVERVIEW = {
  server: { version: '8.4.13', engine: 'mysql' },
  schemas: section([{ name: 'shop', charset: 'utf8mb4', collation: 'utf8mb4_0900_ai_ci', tables: 2, dataBytes: 32768, indexBytes: 16384 }]),
  tables: section([
    { schema: 'shop', name: 'customers', type: 'table', engine: 'InnoDB', estimatedRows: 1200, dataBytes: 16384, indexBytes: 16384 },
    { schema: 'shop', name: 'orders', type: 'table', engine: 'InnoDB', estimatedRows: 5000, dataBytes: 16384, indexBytes: 0 },
  ]),
  readAt: '2026-12-23T12:00:00Z',
}
const SCHEMA = {
  schema: 'shop',
  columns: section([
    { table: 'orders', name: 'id', position: 1, type: 'bigint unsigned', nullable: false, key: 'PRI', extra: 'auto_increment', default: null },
    { table: 'orders', name: 'customer_id', position: 2, type: 'bigint unsigned', nullable: false, key: 'MUL', extra: null, default: null },
    { table: 'customers', name: 'id', position: 1, type: 'bigint unsigned', nullable: false, key: 'PRI', extra: null, default: null },
  ]),
  indexes: section([{ table: 'customers', name: 'PRIMARY', unique: true, primary: true, type: 'BTREE', columns: ['id'], cardinality: 1200 }]),
  foreignKeys: section([{ name: 'fk_customer', table: 'orders', columns: ['customer_id'], references: { schema: 'shop', table: 'customers', columns: ['id'] }, onUpdate: 'CASCADE', onDelete: 'RESTRICT' }]),
}
const HEALTH = {
  server: { version: '11.8.10-MariaDB', engine: 'mariadb' },
  status: { available: true, uptimeSeconds: 7200, threadsConnected: 130, threadsRunning: 2, maxConnections: 151, slowQueries: 0, bufferPoolBytes: 134217728, readOnly: false, performanceSchema: false },
  processes: section([{ id: 7, user: 'app', host: '10.0.0.9:5000', db: 'shop', command: 'Query', seconds: 3, state: 'Sending data' }]),
  lockWaits: section([{ waitingId: 7, blockingId: 9, waitSeconds: 4, schema: 'shop', table: 'orders', lockMode: 'X' }]),
  slowQueries: { available: false, reason: 'performance_schema_off', error: 'off', items: [] },
}

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', headers: options.headers || {}, body: options.body ? JSON.parse(options.body) : null })
    const [status, body] = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}

const mountView = props => mount(MysqlView, { props, global: { stubs: { MysqlErDiagram: { props: ['schema', 'tables'], template: '<div class="er-stub">{{ tables.join(",") }}</div>' } } } })

describe('MysqlView (#532)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  it('asks for a connection when there is none, without reading anything', async () => {
    const calls = respond(() => [200, {}])
    const wrapper = mountView({ profileId: '' })
    await flushPromises()
    await wrapper.get('[data-test="mysql-no-profile"] button').trigger('click')
    expect(wrapper.emitted('add-connection')).toHaveLength(1)
    expect(calls).toHaveLength(0)
  })

  it('reads the overview of the connection and shows what agents may do', async () => {
    const calls = respond(() => [200, { ...OVERVIEW, policy: policyOf(1) }])
    const wrapper = mountView({ profileId: 'm1', activeService: 'overview' })
    await flushPromises()
    expect(calls[0]).toMatchObject({ url: '/api/cloud/mysql/overview', headers: { 'X-Profile-Id': 'm1' } })
    expect(wrapper.get('[data-test="mysql-server"]').text()).toBe('MySQL 8.4.13')
    expect(wrapper.get('[data-test="mysql-card-tables"]').text()).toContain('2')
    expect(wrapper.get('[data-test="mysql-card-data"]').text()).toContain('32 KiB')
    expect(wrapper.get('[data-test="mysql-level-1"] input').element.checked).toBe(true)
    expect(wrapper.get('[data-test="mysql-policy"]').text()).toContain('approved only by a person in KUA')
    expect(wrapper.get('[data-test="mysql-grant"]').text()).toContain('GRANT REFERENCES ON shop.*')
  })

  it('changes the agent level in the profile and shows the level stored', async () => {
    let stored = 1
    const calls = respond((url, options) => {
      if (url.startsWith('/api/cloud/envs/profiles/')) { stored = Number(JSON.parse(options.body).keys.MYSQL_AI_LEVEL); return [200, { id: 'm1', name: 'shop-db', provider: 'mysql' }] }
      return [200, { ...OVERVIEW, policy: policyOf(stored) }]
    })
    const wrapper = mountView({ profileId: 'm1', activeService: 'overview' })
    await flushPromises()
    await wrapper.get('[data-test="mysql-level-2"] input').trigger('change')
    await flushPromises()
    const put = calls.find(call => call.method === 'PUT')
    expect(put).toMatchObject({ url: '/api/cloud/envs/profiles/m1', body: { keys: { MYSQL_AI_LEVEL: '2' } } })
    expect(wrapper.get('[data-test="mysql-level-2"]').classes()).toContain('active')
  })

  it('opens a schema, then a table with its columns, indexes and foreign keys', async () => {
    const calls = respond(url => [200, url.includes('/schemas/') ? { ...SCHEMA, policy: policyOf(0) } : { ...OVERVIEW, policy: policyOf(0) }])
    const wrapper = mountView({ profileId: 'm1', activeService: 'schemas' })
    await flushPromises()
    await wrapper.get('[data-test="mysql-schema-shop"]').trigger('click')
    await flushPromises()
    expect(calls.map(call => call.url)).toContain('/api/cloud/mysql/schemas/shop')
    await wrapper.get('[data-test="mysql-table-orders"]').trigger('click')
    expect(wrapper.get('[data-test="mysql-table-title"]').text()).toContain('shop.orders')
    expect(wrapper.findAll('[data-test="mysql-columns"] tbody tr').map(row => row.findAll('td')[1].text())).toEqual(['id', 'customer_id'])
    expect(wrapper.find('[data-test="mysql-no-indexes"]').exists()).toBe(true)
    expect(wrapper.get('[data-test="mysql-foreign-keys"]').text()).toContain('shop.customers (id)')
    await wrapper.get('[data-test="mysql-table-customers"]').trigger('click')
    expect(wrapper.get('[data-test="mysql-indexes"]').text()).toContain('PRIMARY')
    expect(wrapper.find('[data-test="mysql-no-foreign-keys"]').exists()).toBe(true)
  })

  it('draws the diagram of the chosen schema with its tables', async () => {
    respond(url => [200, url.includes('/schemas/') ? { ...SCHEMA, policy: policyOf(0) } : { ...OVERVIEW, policy: policyOf(0) }])
    const wrapper = mountView({ profileId: 'm1', activeService: 'diagram' })
    await flushPromises()
    await wrapper.get('[data-test="mysql-er-schema"]').setValue('shop')
    await flushPromises()
    expect(wrapper.get('.er-stub').text()).toBe('customers,orders')
  })

  it('hands the diagram plain lists of columns and foreign keys, and the real diagram draws them', async () => {
    globalThis.ResizeObserver ||= class { observe() {} unobserve() {} disconnect() {} }
    respond(url => [200, url.includes('/schemas/') ? { ...SCHEMA, policy: policyOf(0) } : { ...OVERVIEW, policy: policyOf(0) }])
    const wrapper = mount(MysqlView, { props: { profileId: 'm1', activeService: 'diagram' }, attachTo: document.body })
    await flushPromises()
    await wrapper.get('[data-test="mysql-er-schema"]').setValue('shop')
    await flushPromises()
    expect(wrapper.find('[data-test="mysql-er-table-orders"]').text()).toContain('FK')
    expect(wrapper.find('[data-test="mysql-er-table-customers"]').text()).toContain('PK')
    wrapper.unmount()
  })

  it('shows health with what could not be read and why', async () => {
    respond(url => [200, url.includes('/health') ? { ...HEALTH, policy: policyOf(0) } : { ...OVERVIEW, policy: policyOf(0) }])
    const wrapper = mountView({ profileId: 'm1', activeService: 'health' })
    await flushPromises()
    expect(wrapper.get('[data-test="mysql-card-connections"]').classes()).toContain('warn')
    expect(wrapper.get('[data-test="mysql-lock-waits"]').text()).toContain('shop.orders')
    expect(wrapper.findAll('[data-test="mysql-processes"] tbody tr')).toHaveLength(1)
    expect(wrapper.get('[data-test="mysql-health"]').text()).toContain('performance_schema is off')
    // Health is a tab of the overview, next to the summary and the advisor.
    expect(wrapper.get('[data-test="db-overview-tab-health"]').attributes('aria-selected')).toBe('true')
    await wrapper.get('[data-test="db-overview-tab-advisor"]').trigger('click')
    expect(wrapper.emitted('navigate')).toEqual([['advisor']])
  })

  it('says why a connection failed', async () => {
    respond(() => [401, { error: 'MySQL refused the user or password', code: 'invalid_credentials' }])
    const wrapper = mountView({ profileId: 'm1', activeService: 'overview' })
    await flushPromises()
    expect(wrapper.get('[data-test="mysql-error"]').text()).toContain('User or password refused')
  })

  it('PostgreSQL (#546): names the engine, shows deadlocks and its advisor, and explains that requests come later', async () => {
    const pgOverview = { ...OVERVIEW, server: { version: '17.2', engine: 'postgres' } }
    const pgHealth = {
      ...HEALTH,
      server: { version: '17.2', engine: 'postgres' },
      status: { ...HEALTH.status, slowQueries: null, deadlocks: 3, statements: false },
      slowQueries: { available: false, reason: 'statements_off', error: 'off', items: [] },
    }
    const advice = { findings: [{ id: 'pg_dead_rows', severity: 'high', category: 'tables', params: {}, count: 1, items: [{ schema: 'shop', table: 'events', deadRows: 30000 }], truncated: false, suggestions: ['VACUUM (ANALYZE) "shop"."events"'] }], passed: [], sources: [], server: { engine: 'postgres', version: '17.2' }, recording: true, coverage: { samples: 3, since: 0 } }
    const recorded = { recording: true, workload: { samples: 3, enough: true, rates: { qps: 4.5 }, peak: { threadsConnected: 7, threadsRunning: 2 }, series: [], digests: [{ digest: 'q1', schema: null, text: 'SELECT * FROM t WHERE id = $1', calls: 10, avgMs: 1, share: 1, examinedPerSent: 3, noIndexCalls: 0 }], restarts: 0 } }
    const calls = respond(url => (url.includes('/health') ? [200, pgHealth] : url.includes('/overview') ? [200, pgOverview] : url.includes('/advisor') ? [200, advice] : url.includes('/workload') ? [200, recorded] : [200, {}]))
    const wrapper = mountView({ profileId: 'pg1', activeService: 'health' })
    await flushPromises()
    expect(wrapper.get('[data-test="mysql-server"]').text()).toBe('PostgreSQL 17.2')
    expect(wrapper.get('[data-test="mysql-card-deadlocks"]').text()).toContain('3')
    expect(wrapper.text()).toContain('pg_stat_statements is not installed')
    await wrapper.setProps({ activeService: 'advisor' })
    await flushPromises()
    expect(calls.some(call => call.url.includes('/advisor'))).toBe(true)
    expect(wrapper.get('[data-test="mysql-advisor-finding-pg_dead_rows"]').text()).toContain('Dead rows')
    expect(wrapper.text()).toContain('Transactions per second')
    expect(wrapper.get('[data-test="mysql-advisor-digests"]').text()).not.toContain('Calls without index')
    await wrapper.setProps({ activeService: 'changes' })
    await flushPromises()
    expect(wrapper.find('[data-test="mysql-changes-panel"]').exists()).toBe(true)
  })

  it('shows levels 2 and 3 as Pro on Free and keeps a level already saved (#558)', async () => {
    let planName = 'free'
    const planAnswer = () => ({ plan: planName, features: { agents: planName !== 'free' }, limits: {} })
    respond(url => {
      if (url.endsWith('/api/system/plan')) return [200, planAnswer()]
      if (url.includes('/overview')) return [200, { ...OVERVIEW, policy: policyOf(2) }]
      return [200, {}]
    })
    await usePlan().reload()
    const wrapper = mountView({ profileId: 'p1', activeService: 'overview' })
    await flushPromises()
    expect(wrapper.findAll('[data-test="mysql-level-pro"]')).toHaveLength(2)
    // The saved level 2 stays chosen; 3 cannot be chosen on Free.
    expect(wrapper.get('[data-test="mysql-level-2"] input').element.disabled).toBe(false)
    expect(wrapper.get('[data-test="mysql-level-3"] input').element.disabled).toBe(true)
    expect(wrapper.get('[data-test="plan-note"]').text()).toContain('Level 2 stays saved')

    planName = 'pro'
    await usePlan().reload()
    await flushPromises()
    expect(wrapper.findAll('[data-test="mysql-level-pro"]')).toHaveLength(0)
    expect(wrapper.get('[data-test="mysql-level-3"] input').element.disabled).toBe(false)
    expect(wrapper.find('[data-test="plan-note"]').exists()).toBe(false)
  })
})
