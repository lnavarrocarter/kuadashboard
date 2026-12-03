import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import AgentsView from '../components/AgentsView.vue'

const recent = seconds => new Date(Date.now() - seconds * 1000).toISOString()

function serve(agents) {
  const calls = []
  global.fetch = vi.fn(url => {
    calls.push(String(url))
    return Promise.resolve({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: () => Promise.resolve({ agents }), text: () => Promise.resolve('') })
  })
  return calls
}

const host = { cpuUtilization: 0.12, memoryUsage: 512 * 1024 * 1024, memoryLimit: 2 * 1024 * 1024 * 1024, uptimeSeconds: 7200, agentMemory: 12 * 1024 * 1024, bufferedBatches: 1, droppedBatches: 0, collectorErrors: [] }

describe('AgentsView (#376)', () => {
  let wrapper
  afterEach(() => wrapper?.unmount())

  it('shows each agent with freshness, host summary and the action for every integration that is not collecting', async () => {
    const calls = serve([
      { id: 'a1', name: 'web-01', version: '0.1.0', status: 'active', freshness: 'fresh', lastSeenAt: recent(20), hostType: 'linux', host,
        integrations: [
          { name: 'nginx', status: 'ok', summary: { requests: 1200, activeConnections: 3 } },
          { name: 'docker', status: 'forbidden', summary: {} },
        ] },
      { id: 'w1', name: 'iis-01', version: '0.1.0', status: 'active', freshness: 'delayed', lastSeenAt: recent(400), hostType: 'windows',
        host: { ...host, bufferedBatches: 4, droppedBatches: 2, collectorErrors: ['disk_unavailable'] },
        refusals: { codes: { STORAGE_LIMIT: 3 }, lastCode: 'STORAGE_LIMIT', lastAt: recent(30) },
        integrations: [{ name: 'iis', status: 'partial', summary: { sites: 0, appPools: { running: 2 } } }] },
    ])
    wrapper = mount(AgentsView)
    await flushPromises()
    expect(calls).toContain('/api/observability/otlp/agents/overview')

    const web = wrapper.get('[data-test="agent-a1"]')
    expect(web.text()).toContain('web-01')
    expect(web.text()).toContain('Linux')
    expect(web.get('[data-test="agent-freshness"]').text()).toBe('Reporting')
    expect(web.text()).toContain('12%')
    expect(web.text()).toContain('512 MB / 2.0 GB')
    expect(web.find('[data-test="agent-buffered"]').exists()).toBe(false)
    const nginx = web.get('[data-test="integration-nginx"]')
    expect(nginx.get('[data-test="integration-status"]').text()).toBe('Collecting')
    expect(nginx.text()).toContain('1200 requests')
    expect(nginx.find('[data-test="integration-action"]').exists()).toBe(false)
    const docker = web.get('[data-test="integration-docker"]')
    expect(docker.get('[data-test="integration-status"]').text()).toBe('Permission missing')
    expect(docker.get('[data-test="integration-action"]').text()).toContain('grant-docker')
    expect(docker.text()).not.toContain('containers running')

    const iis = wrapper.get('[data-test="agent-w1"]')
    expect(iis.get('[data-test="agent-freshness"]').text()).toBe('Delayed')
    expect(iis.get('[data-test="agent-buffered"]').text()).toContain('4 batches')
    expect(iis.get('[data-test="agent-collector-errors"]').text()).toContain('disk_unavailable')
    expect(iis.get('[data-test="agent-dropped"]').text()).toContain('2 batches')
    expect(iis.get('[data-test="agent-refusals"]').text()).toContain('STORAGE_LIMIT × 3')
    expect(web.find('[data-test="agent-refusals"]').exists()).toBe(false)
    expect(web.find('[data-test="agent-dropped"]').exists()).toBe(false)
    expect(iis.get('[data-test="integration-iis"]').text()).toContain('2 of 2 application pools running')
    expect(iis.get('[data-test="integration-action"]').text()).toContain('Performance Monitor Users')
  })

  it('shows each database instance with the exact privilege it is missing', async () => {
    serve([{ id: 'd', name: 'db-01', status: 'active', freshness: 'fresh', lastSeenAt: recent(10), hostType: 'linux', host,
      integrations: [
        { name: 'postgresql', instance: 'main-pg', status: 'partial', requirements: ['pg_monitor'], summary: { connections: 8, maxConnections: 100, databases: 3 } },
        { name: 'mysql', instance: 'shop', status: 'forbidden', requirements: ['authentication'], summary: {} },
        { name: 'mysql', instance: 'cache', status: 'unreachable', requirements: [], summary: {} },
      ] }])
    wrapper = mount(AgentsView)
    await flushPromises()
    const pg = wrapper.get('[data-test="integration-postgresql-main-pg"]')
    expect(pg.text()).toContain('PostgreSQL · main-pg')
    expect(pg.text()).toContain('8 of 100 connections · 3 databases')
    expect(pg.get('[data-test="integration-requirement"]').text()).toContain('GRANT pg_monitor')
    const shop = wrapper.get('[data-test="integration-mysql-shop"]')
    expect(shop.get('[data-test="integration-requirement"]').text()).toContain('unix_socket')
    expect(shop.text()).not.toContain('connections')
    expect(wrapper.get('[data-test="integration-mysql-cache"]').get('[data-test="integration-action"]').text()).toContain('did not answer')
  })

  it('shows the OTLP relay and the Java/Python processes it can instrument', async () => {
    serve([{ id: 'r', name: 'app-01', status: 'active', freshness: 'fresh', lastSeenAt: recent(10), hostType: 'linux',
      host: { ...host, runtimes: { java: 2, python: 0 } },
      integrations: [{ name: 'otlp_relay', status: 'forbidden', requirements: [], summary: { forwarded: 0, failed: 5 } }] }])
    wrapper = mount(AgentsView)
    await flushPromises()
    expect(wrapper.get('[data-test="agent-runtimes"]').text()).toContain('Java: 2')
    expect(wrapper.get('[data-test="agent-runtimes"]').text()).not.toContain('Python')
    expect(wrapper.get('[data-test="agent-runtimes"]').text()).toContain('kua-host instrument')
    const relay = wrapper.get('[data-test="integration-otlp_relay"]')
    expect(relay.text()).toContain('Application traces (OTLP relay)')
    expect(relay.get('[data-test="integration-action"]').text()).toContain('Enroll it again')
  })

  it('explains how to enroll when there are no agents, and what to enable when an agent has no integrations', async () => {
    serve([])
    wrapper = mount(AgentsView)
    await flushPromises()
    expect(wrapper.get('[data-test="agents-empty"]').text()).toContain('enroll')
    wrapper.unmount()

    serve([
      { id: 'b', name: 'bare', status: 'active', freshness: 'fresh', lastSeenAt: recent(5), hostType: 'linux', host, integrations: [] },
      { id: 'r', name: 'retired', status: 'revoked', freshness: 'revoked', lastSeenAt: recent(9000), hostType: null, host: null, integrations: [] },
    ])
    wrapper = mount(AgentsView)
    await flushPromises()
    expect(wrapper.get('[data-test="agent-b"]').get('[data-test="agent-no-integrations"]').text()).toContain('integrations')
    const revoked = wrapper.get('[data-test="agent-r"]')
    expect(revoked.get('[data-test="agent-freshness"]').text()).toBe('Revoked')
    expect(revoked.find('[data-test="agent-no-integrations"]').exists()).toBe(false)
    expect(revoked.find('[data-test="agent-no-samples"]').exists()).toBe(false)
  })

  it('refreshes on demand', async () => {
    const calls = serve([])
    wrapper = mount(AgentsView)
    await flushPromises()
    await wrapper.get('[data-test="agents-refresh"]').trigger('click')
    await flushPromises()
    expect(calls.filter(url => url.endsWith('/agents/overview'))).toHaveLength(2)
  })

  it('generates a one-use enrollment token, shows it once with its expiry and the enroll steps', async () => {
    const posts = []
    global.fetch = vi.fn((url, options = {}) => {
      const body = String(url).endsWith('/enrollment-token')
        ? (posts.push(options.method), { token: 'tok-123', expiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString() })
        : { agents: [] }
      return Promise.resolve({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve('') })
    })
    wrapper = mount(AgentsView)
    await flushPromises()
    expect(wrapper.find('[data-test="agents-token-issued"]').exists()).toBe(false)
    await wrapper.get('[data-test="agents-token"]').trigger('click')
    await flushPromises()
    expect(posts).toEqual(['POST'])
    expect(wrapper.get('[data-test="agents-token-value"]').element.value).toBe('tok-123')
    const issued = wrapper.get('[data-test="agents-token-issued"]').text()
    expect(issued).toMatch(/valid [45] min/)
    expect(issued).toContain('kua-host enroll -config config.json -state-dir state -token-file kua-enroll-token')
    expect(wrapper.get('[data-test="agents-add"]').find('a').attributes('href')).toContain('/features/host-agent.html')
  })
})
