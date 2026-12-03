import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

import KUAppDependencies from '../components/kuapps/KUAppDependencies.vue'
import { settings } from '../composables/useSettings'

const OBSERVED = {
  key: 'a'.repeat(32), projectId: 'p', sourceNodeId: 'api', targetNodeId: 'db', sourceName: 'shop-api', targetName: 'orders-db',
  relationType: 'queries', observedRelationType: 'queries', origin: 'trace', observed: true, state: 'observed', confidence: 0.9,
  factors: [{ factor: 'evidence_client_span', effect: 0.7 }, { factor: 'repeated_observations', effect: 0.1, count: 16 }, { factor: 'declared_in_architecture', effect: 0.05 }],
  conflicts: [], evidence: 'client_span', viaNodeIds: [], viaNames: [], firstSeen: '2026-12-01T10:00:00.000Z', lastSeen: '2026-12-02T10:00:00.000Z',
  freshness: { stale: false }, observations: 16, errors: 2, samples: [{ traceId: '1'.repeat(32) }], decision: null,
}
const HOSTED = { ...OBSERVED, key: 'd'.repeat(32), targetNodeId: 'vm', targetName: 'db-vm', hostedDatabase: { engine: 'postgresql', port: 5432, instance: 'orders' } }
const ON_VM = { ...OBSERVED, key: 'e'.repeat(32), targetNodeId: 'vm2', targetName: 'legacy-vm', hostedDatabase: { engine: 'mysql', unidentified: true } }
const DISMISSED = { ...OBSERVED, key: 'b'.repeat(32), sourceName: 'web', targetName: 'shop-api', relationType: 'calls', observedRelationType: 'calls',
  state: 'dismissed', conflicts: ['observed_after_dismissal'], viaNames: ['shop-alb'], decision: { decision: 'dismissed' } }
const INFERRED = { key: 'c'.repeat(32), projectId: 'p', sourceNodeId: 'api', targetNodeId: 'cache', sourceName: 'shop-api', targetName: 'cache',
  relationType: 'routes_to', origin: 'inference', observed: false, state: 'inferred', confidence: 0.4, evidence: ['shared_name_tokens'], decision: null }

function respond(handler) {
  global.fetch = vi.fn((url, options = {}) => {
    const { status = 200, body } = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve('') })
  })
}

describe('KUApp dependencies (#379)', () => {
  beforeEach(() => { settings.lang = 'en' })

  it('shows evidence, observation window, confidence factors and conflicts, and decides without touching evidence', async () => {
    let map = { applicationId: 'app-1', agentIds: ['agent-1'], projectIds: ['p'], refreshed: { pending: false }, relationships: [OBSERVED, DISMISSED, INFERRED, HOSTED, ON_VM] }
    respond((url, options) => {
      if (url.endsWith('/otlp/agents')) return { body: [{ id: 'agent-1', name: 'shop-host', status: 'active', capabilities: ['traces'] }, { id: 'agent-2', name: 'billing-host', status: 'active', capabilities: ['traces'] }] }
      if (url.includes('/decision')) return { body: { key: OBSERVED.key, decision: JSON.parse(options.body).decision } }
      if (url.endsWith('/dependencies/agents')) { map = { ...map, agentIds: JSON.parse(options.body).agentIds }; return { body: { agentIds: map.agentIds } } }
      return { body: map }
    })
    const wrapper = mount(KUAppDependencies, { props: { applicationId: 'app-1' } })
    await flushPromises()

    const db = wrapper.get('[data-test="dependency-shop-api-orders-db"]').text()
    expect(db).toContain('shop-api → orders-db')
    expect(db).toContain('queries')
    expect(db).toContain('Observed spans')
    expect(db).toContain('90%')
    expect(db).toContain('16 traces · 2 with errors')
    expect(db).toContain('Only the client span (the server is not instrumented)')
    expect(db).toContain('Seen in 16 traces')
    expect(wrapper.get('[data-test="dependency-shop-api-db-vm"]').text()).toContain('shop-api → PostgreSQL :5432 (orders) on db-vm')
    expect(wrapper.get('[data-test="dependency-shop-api-legacy-vm"]').text()).toContain('MySQL on legacy-vm (no database integration on this VM)')
    const web = wrapper.get('[data-test="dependency-web-shop-api"]').text()
    expect(web).toContain('through shop-alb (no spans)')
    expect(web).toContain('Dismissed, but traces showed it again afterwards.')
    const inferred = wrapper.get('[data-test="dependency-shop-api-cache"]').text()
    expect(inferred).toContain('Inference (no spans)')
    expect(inferred).toContain('routes to')
    expect(wrapper.find('[data-test="dependency-correct-shop-api-cache"]').exists()).toBe(false)

    await wrapper.get('[data-test="dependency-correct-shop-api-orders-db"]').setValue('sends_async')
    await flushPromises()
    const [, request] = global.fetch.mock.calls.find(([url]) => String(url).includes(`/dependencies/${OBSERVED.key}/decision`))
    expect(JSON.parse(request.body)).toEqual({ decision: 'corrected', relationType: 'sends_async' })

    await wrapper.get('[data-test="dependency-undo-web-shop-api"]').trigger('click')
    await flushPromises()
    const undo = global.fetch.mock.calls.filter(([url]) => String(url).includes(`/dependencies/${DISMISSED.key}/decision`)).pop()
    expect(JSON.parse(undo[1].body)).toEqual({ decision: null })

    expect(wrapper.get('[data-test="dependencies-agents-save"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="dependencies-agent-billing-host"]').setValue(true)
    await wrapper.get('[data-test="dependencies-agents-save"]').trigger('click')
    await flushPromises()
    const bind = global.fetch.mock.calls.find(([url, options]) => String(url).endsWith('/dependencies/agents') && options?.method === 'PUT')
    expect(JSON.parse(bind[1].body)).toEqual({ agentIds: ['agent-1', 'agent-2'] })
  })

  it('filters what needs review and explains an empty map', async () => {
    respond(url => (url.endsWith('/otlp/agents') ? { body: [] } : { body: { agentIds: [], projectIds: ['p'], relationships: [OBSERVED, DISMISSED, INFERRED] } }))
    const wrapper = mount(KUAppDependencies, { props: { applicationId: 'app-1' } })
    await flushPromises()
    expect(wrapper.text()).toContain('No host agent sends traces yet')
    const review = wrapper.findAll('.kdp-filters button').find(button => button.text().startsWith('To review'))
    expect(review.text()).toContain('2')
    await review.trigger('click')
    expect(wrapper.find('[data-test="dependency-shop-api-orders-db"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="dependency-shop-api-cache"]').exists()).toBe(true)

    respond(url => (url.endsWith('/otlp/agents') ? { body: [] } : { body: { agentIds: [], projectIds: [], relationships: [] } }))
    const empty = mount(KUAppDependencies, { props: { applicationId: 'app-2' } })
    await flushPromises()
    expect(empty.text()).toContain('Link an Architecture view to this application')
  })
})
