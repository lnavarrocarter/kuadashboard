import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import KUAppGithubCicd from '../components/kuapps/KUAppGithubCicd.vue'
import { settings } from '../composables/useSettings'

function respond(handler) {
  global.fetch = vi.fn((url, options = {}) => {
    const { status = 200, body } = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve('') })
  })
}

describe('KUApp GitHub sync option', () => {
  beforeEach(() => { settings.lang = 'en' })

  it('enables the sync and picks repositories using the gh CLI of this computer (#238)', async () => {
    let state = { enabled: false, repositories: [] }
    respond((url, options) => {
      const method = options.method || 'GET'
      if (url.includes('/github/connection')) return { body: { available: true, authenticated: true, login: 'octocat' } }
      if (url.endsWith('/github/owners')) return { body: { owners: ['octocat', 'acme'] } }
      if (url.includes('/github/repositories?q=')) return { body: { repositories: ['acme/api', 'acme/apollo'] } }
      if (url.includes('/github/repositories?owner=acme')) return { body: { repositories: ['acme/api', 'acme/web'] } }
      if (url.endsWith('/github/activity')) return { body: { errors: [], metrics: { days: 30, deploys: 2, perWeek: 0.5, leadTimeHours: 3 }, events: [{ id: 'e1', repository: 'acme/api', number: 7, name: 'Deploy', conclusion: 'success', actor: 'ana', at: '2026-10-08T08:05:00.000Z', url: 'https://github.com/acme/api/actions/runs/7' }] } }
      if (url.endsWith('/github') && method === 'PUT') { state = JSON.parse(options.body); return { body: state } }
      if (url.endsWith('/github')) return { body: state }
      return { body: {} }
    })
    const wrapper = mount(KUAppGithubCicd, { props: { applicationId: 'app-1' } })
    await flushPromises()
    expect(wrapper.get('[data-test="github-status"]').text()).toBe('Connected as octocat')
    expect(wrapper.find('input[type="password"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="github-repo-acme/api"]').exists()).toBe(false)

    await wrapper.get('[data-test="github-enabled"]').setValue(true)
    await flushPromises()
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/github/repositories'))).toBe(false)
    expect(wrapper.find('[data-test="github-browser"]').exists()).toBe(false)

    await wrapper.get('[data-test="github-manual"]').setValue('ac')
    expect(wrapper.find('[data-test="github-suggestions"]').exists()).toBe(false)
    await wrapper.get('[data-test="github-manual"]').setValue('acm')
    await new Promise(resolve => setTimeout(resolve, 320))
    await flushPromises()
    await wrapper.get('[data-test="github-suggest-acme/api"]').trigger('click')
    await flushPromises()
    expect(state).toEqual({ enabled: true, repositories: ['acme/api'], days: 7 })
    await wrapper.get('[data-test="github-days"]').setValue('30')
    await flushPromises()
    expect(state.days).toBe(30)
    expect(wrapper.find('[data-test="github-days"] option[value="90"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="github-selected"]').text()).toContain('acme/api')

    await wrapper.get('[data-test="github-browse"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="github-owner"]').setValue('acme')
    await flushPromises()
    await wrapper.get('[data-test="github-repo-acme/web"]').trigger('click')
    await flushPromises()
    expect(state.repositories).toEqual(['acme/api', 'acme/web'])
    await wrapper.get('[data-test="github-remove-acme/web"]').trigger('click')
    await flushPromises()
    expect(state.repositories).toEqual(['acme/api'])
    expect(wrapper.get('[data-test="github-metrics"]').text()).toContain('2 deploys (0.5/week) · lead time 3 h')
    expect(wrapper.text()).toContain('acme/api #7 · Deploy')
  })

  it('explains what to do when the gh CLI is missing or logged out', async () => {
    respond(url => (url.includes('/github/connection')
      ? { body: { available: false, authenticated: false, code: 'GH_NOT_INSTALLED' } }
      : { body: { enabled: false, repositories: [] } }))
    const wrapper = mount(KUAppGithubCicd, { props: { applicationId: 'app-1' } })
    await flushPromises()
    expect(wrapper.get('[data-test="github-unavailable"]').text()).toContain('gh auth login')
    expect(wrapper.find('[data-test="github-enabled"]').exists()).toBe(false)
  })

  it('shows the repositories declared by the workloads and keeps them apart from the picked ones (#238)', async () => {
    respond(url => {
      if (url.includes('/github/connection')) return { body: { available: true, authenticated: true, login: 'octocat' } }
      if (url.endsWith('/github/activity')) return { body: { errors: [], metrics: null, events: [] } }
      return { body: { enabled: true, repositories: ['acme/web'], discovered: [{ repository: 'acme/api', source: 'label', resources: 2 }] } }
    })
    const wrapper = mount(KUAppGithubCicd, { props: { applicationId: 'app-1' } })
    await flushPromises()
    expect(wrapper.get('[data-test="github-discovered-acme/api"]').text()).toContain('acme/api')
    expect(wrapper.get('[data-test="github-discovered-acme/api"]').text()).toContain('label')
    expect(wrapper.find('[data-test="github-remove-acme/api"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="github-remove-acme/web"]').exists()).toBe(true)
  })
})
