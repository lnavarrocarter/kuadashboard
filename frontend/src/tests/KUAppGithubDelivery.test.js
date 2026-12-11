import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import KUAppGithubDelivery from '../components/kuapps/KUAppGithubDelivery.vue'
import { settings } from '../composables/useSettings'

const ana = { login: 'ana', bot: false }
const full = {
  enabled: true, repositories: ['acme/api', 'acme/web'], days: 30, repository: null, retrievedAt: '2026-12-11T12:00:00.000Z',
  summary: { deploys: 4, failedDeploys: 1, deployFailurePercent: 20, deploysPerWeek: 0.9, leadTimeHours: 3, workflowRuns: 10, workflowSuccessPercent: 90, openPullRequests: 1, mergedPullRequests: 0, mergeHours: null, firstReviewHours: null, reviewedPercent: null },
  environments: [{ repository: 'acme/api', name: 'production', source: 'deployment', deploys: 5, failures: 1, latest: { state: 'failure', title: 'Release', actor: ana, at: '2026-12-10T12:00:00.000Z', url: 'https://github.com/acme/api/commit/b' } }],
  deploys: [], withoutDeploys: ['acme/web'],
  workflows: [{ repository: 'acme/api', name: 'CI', runs: 10, successPercent: 90, medianMinutes: 5, last: { state: 'running', at: '2026-12-10T12:00:00.000Z', url: null }, recent: [{ state: 'failure', number: 9, at: '2026-12-10T12:00:00.000Z', url: 'https://github.com/acme/api/actions/runs/9' }] }],
  pullRequests: { open: [{ repository: 'acme/api', number: 7, title: 'Add orders', url: 'https://github.com/acme/api/pull/7', draft: false, author: ana, createdAt: '2026-12-09T12:00:00.000Z', additions: 10, deletions: 2, decision: 'changes_requested', checks: 'failure', reviewers: ['bob'], approvals: 0 }], merged: [] },
  scanning: [{ repository: 'acme/api', state: 'ok', open: 2, more: false, counts: { critical: 1, high: 1, medium: 0, low: 0, other: 0 }, url: 'https://github.com/acme/api/security/code-scanning' }, { repository: 'acme/web', state: 'not_enabled' }],
  coverage: [{ repository: 'acme/api', percent: 81.5, source: 'codecov/project', url: 'https://codecov.io/x', sha: 'abcdef123', at: '2026-12-10T12:00:00.000Z' }, { repository: 'acme/web', percent: null }],
  people: [{ ...ana, opened: 1, merged: 0, reviewed: 0, deploys: 4, lastAt: '2026-12-10T12:00:00.000Z' }],
  errors: [], truncated: [{ repository: 'acme/api', section: 'workflows' }],
}
const respond = handler => {
  global.fetch = vi.fn(url => {
    const { status = 200, body } = handler(String(url))
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve('') })
  })
}
const open = async () => { const wrapper = mount(KUAppGithubDelivery, { props: { applicationId: 'app-1' } }); await flushPromises(); return wrapper }

describe('KUApp GitHub tab', () => {
  beforeEach(() => { settings.lang = 'en' })

  it('shows deploys, pull requests, quality, workflows and people, and what is missing', async () => {
    respond(() => ({ body: full }))
    const wrapper = await open()
    const text = name => wrapper.get(`[data-test="delivery-${name}"]`).text()
    expect(text('tile-deploys')).toContain('0.9 per week · 3 h from commit to deploy')
    expect(text('tile-reviews')).toContain('—')
    expect(text('pulls')).toContain('#7 Add orders')
    expect(text('pulls')).toContain('Changes requested')
    expect(text('pulls')).toContain('Failed')
    expect(text('pulls')).toContain('2 d')
    expect(text('environments')).toContain('acme/web: no deploys in this period.')
    expect(text('quality')).toContain('81.5 %')
    expect(text('quality')).toContain('Not published')
    expect(text('quality')).toContain('1 critical · 1 high')
    expect(text('quality')).toContain('Not enabled')
    expect(wrapper.get('[data-test="delivery-workflows"] .kgd-runs a').attributes('aria-label')).toContain('#9 · Failed')
    expect(text('people')).toContain('@ana')
    expect(text('warnings')).toContain('more workflows in this period')
    await wrapper.get('[data-test="delivery-pulls-merged"]').trigger('click')
    expect(text('pulls')).toContain('No pull requests merged in this period.')
    expect(wrapper.text()).not.toContain('kuapps.githubTab')
  })

  it('filters by repository, reads the period of the settings, and an error does not leave the previous figures', async () => {
    respond(url => (url.includes('refresh=true') ? { status: 502, body: { error: 'GitHub could not be reached' } } : { body: full }))
    const wrapper = await open()
    await wrapper.get('[data-test="delivery-repository"]').setValue('acme/web')
    await flushPromises()
    expect(fetch.mock.calls.at(-1)[0]).toMatch(/delivery\?repository=acme%2Fweb$/)
    expect(wrapper.get('[data-test="delivery-period"]').text()).toBe('Last 30 days')
    await wrapper.get('[data-test="delivery-change-period"]').trigger('click')
    expect(wrapper.emitted('configure')).toHaveLength(1)
    await wrapper.get('[data-test="delivery-refresh"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[role="alert"]').text()).toContain('GitHub could not be reached')
    expect(wrapper.find('[data-test="delivery-tile-deploys"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="delivery-repository"]').exists()).toBe(true)
  })

  it('leads to the settings when the application has no repositories', async () => {
    respond(() => ({ body: { enabled: false, repositories: [], days: 30, repository: null, retrievedAt: null } }))
    const wrapper = await open()
    await wrapper.get('[data-test="delivery-configure"]').trigger('click')
    expect(wrapper.emitted('configure')).toHaveLength(1)
  })
})
