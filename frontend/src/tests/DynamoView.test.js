import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import DynamoView from '../components/cloud/DynamoView.vue'
import DatabaseConnectModal from '../components/modals/DatabaseConnectModal.vue'
import { useEnvStore } from '../stores/useEnvStore'
import { settings } from '../composables/useSettings'

const table = (name, extra = {}) => ({
  name, status: 'ACTIVE', items: 1200, sizeBytes: 3 * 1024 * 1024, partition: { name: 'pk', type: 'S' }, sort: { name: 'sk', type: 'N' },
  capacity: { mode: 'on-demand', read: null, write: null }, tableClass: 'STANDARD', deletionProtection: false, stream: null, encryption: 'AWS_OWNED', replicas: [],
  globalIndexes: [{ name: 'by_status', kind: 'global', partition: { name: 'status', type: 'S' }, sort: null, projection: 'INCLUDE', included: ['total'], status: 'ACTIVE', items: 1200, sizeBytes: 1024 }],
  localIndexes: [], pitr: { available: true, enabled: false }, ttl: { available: true, enabled: true, attribute: 'expires' }, ...extra,
})
const OVERVIEW = {
  server: { engine: 'dynamodb', version: 'DynamoDB', region: 'eu-west-1', local: false, endpoint: null },
  tables: { available: true, truncated: false, items: [table('orders'), table('users', { capacity: { mode: 'provisioned', read: 5, write: 5 }, globalIndexes: [], pitr: { available: true, enabled: true } }), { name: 'secret', available: false, reason: 'forbidden' }] },
  totals: { tables: 3, items: 2400, sizeBytes: 6 * 1024 * 1024, onDemand: 1 },
  policy: { level: 1, id: 'structure', production: false, writeApproval: 'kua-ui' },
  readAt: '2026-12-25T12:00:00Z',
}
const HEALTH = { server: OVERVIEW.server, limits: { available: true, accountRead: 80000, accountWrite: 80000, tableRead: 40000, tableWrite: 40000 } }

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null })
    const [status, body] = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}

describe('DynamoDB tables (#550)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  it('the overview counts tables and those without PITR, offers agents every level and shows the IAM policy of free calls', async () => {
    respond(url => (url.includes('/overview') ? [200, OVERVIEW] : [200, {}]))
    const wrapper = mount(DynamoView, { props: { profileId: 'd1', activeService: 'overview' } })
    await flushPromises()
    expect(wrapper.get('[data-test="dynamo-server"]').text()).toBe('eu-west-1')
    expect(wrapper.get('[data-test="dynamo-card-tables"]').text()).toContain('3')
    expect(wrapper.get('[data-test="dynamo-card-ondemand"]').text()).toContain('1 provisioned')
    expect(wrapper.get('[data-test="dynamo-card-pitr"]').classes()).toContain('warn')
    expect(wrapper.get('[data-test="dynamo-card-pitr"]').text()).toContain('1')
    // Every level (#550): items at 2, approved changes at 3.
    expect(wrapper.findAll('[data-test^="dynamo-level-"] input').map(input => input.attributes('disabled') !== undefined)).toEqual([false, false, false, false])
    const iam = JSON.parse(wrapper.get('[data-test="dynamo-iam"]').text())
    expect(iam.Statement[0].Action.every(action => /^dynamodb:(List|Describe)/.test(action))).toBe(true)
  })

  it('the tables list keys, capacity, PITR and TTL; a table the profile may not describe says why; one opens with its indexes', async () => {
    respond(url => (url.includes('/overview') ? [200, OVERVIEW] : [200, {}]))
    const wrapper = mount(DynamoView, { props: { profileId: 'd1', activeService: 'tables' } })
    await flushPromises()
    const orders = wrapper.get('[data-test="dynamo-table-orders"]').text()
    expect(orders).toContain('pk (S) + sk (N)')
    expect(orders).toContain('on-demand')
    expect(orders).toContain('expires')
    expect(wrapper.get('[data-test="dynamo-table-users"]').text()).toContain('5 RCU · 5 WCU')
    expect(wrapper.get('[data-test="dynamo-table-secret"]').text()).toContain('secret')
    await wrapper.get('[data-test="dynamo-table-orders"]').trigger('click')
    expect(wrapper.get('[data-test="dynamo-indexes"]').text()).toContain('INCLUDE (total)')
  })

  it('health shows the account limits next to what is provisioned', async () => {
    respond(url => (url.includes('/overview') ? [200, OVERVIEW] : url.includes('/health') ? [200, HEALTH] : [200, {}]))
    const wrapper = mount(DynamoView, { props: { profileId: 'd1', activeService: 'health' } })
    await flushPromises()
    expect(wrapper.get('[data-test="dynamo-limits"]').text()).toContain('80,000')
    expect(wrapper.get('[data-test="dynamo-limits"]').text()).toContain('5 provisioned now')
  })

  it('the dialog picks an AWS profile KUA has, takes no tunnel or user, and a write profile for level 3', async () => {
    const calls = respond(url => (url === '/api/cloud/aws/local-profiles' ? [200, [{ name: 'dev' }]] : url === '/api/cloud/mysql/test' ? [200, { ok: true, version: 'DynamoDB', engine: 'dynamodb', latencyMs: 30, grants: ['region eu-west-1', 'AWS', 'ListTables, DescribeTable (no cost)'] }] : [200, {}]))
    useEnvStore().profiles = [{ id: 'aws-1', name: 'Prod account', provider: 'aws' }, { id: 'g1', name: 'GCP', provider: 'gcp' }]
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-name"]').setValue('Orders')
    await wrapper.get('[data-test="db-engine-dynamodb"]').trigger('click')
    await flushPromises()
    for (const hidden of ['db-host', 'db-user', 'db-use-string', 'db-tab-ssh', 'db-tab-socks', 'db-tab-http']) {
      expect(wrapper.find(`[data-test="${hidden}"]`).exists(), hidden).toBe(false)
    }
    expect(wrapper.findAll('[data-test="db-aws-profile"] option').map(option => option.text())).toEqual(['Choose a profile', 'Prod account', 'dev (~/.aws)'])
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="db-aws-profile"]').setValue('aws-1')
    await wrapper.get('[data-test="db-aws-region"]').setValue('eu-west-1')
    await wrapper.get('[data-test="db-tab-agents"]').trigger('click')
    expect(wrapper.find('[data-test="db-dynamo-levels"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="db-write-user"]').exists()).toBe(false)
    // Level 2 reads items and level 3 requests changes, billed by AWS (#550).
    expect(wrapper.findAll('[data-test="db-level"] option').map(option => option.attributes('disabled') !== undefined)).toEqual([false, false, false, false])
    expect(wrapper.get('[data-test="db-dynamo-levels"]').text()).toMatch(/billed/i)
    expect(wrapper.find('[data-test="db-mask-columns"]').exists()).toBe(true)
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    expect(calls.find(call => call.url === '/api/cloud/mysql/test').body.keys).toEqual({ DB_ENGINE: 'dynamodb', DB_AWS_PROFILE: 'aws-1', DB_AWS_REGION: 'eu-west-1', MYSQL_ENVIRONMENT: 'development', MYSQL_AI_LEVEL: '0' })
    // Level 3 runs with a write profile the person picks from the same AWS profiles.
    await wrapper.get('[data-test="db-dynamo-write-profile"]').setValue('aws-1')
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    expect(calls.filter(call => call.url === '/api/cloud/mysql/test').at(-1).body.keys.DB_DYNAMODB_WRITE_PROFILE).toBe('aws-1')
    expect(wrapper.text()).toContain('ListTables, DescribeTable (no cost)')
    wrapper.unmount()
  })
})
