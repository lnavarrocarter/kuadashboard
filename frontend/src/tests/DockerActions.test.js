import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import DockerView from '../components/cloud/DockerView.vue'
import DockerActionDialog from '../components/modals/DockerActionDialog.vue'

const list = items => ({ available: true, reason: null, items })
const INVENTORY = {
  server: { engine: 'docker', version: '27.3.1', name: 'build-01' },
  containers: list([{ id: 'c-old', shortId: 'c-old', name: 'old-job', image: 'busybox', state: 'exited', status: 'Exited (0)', ports: [], networks: [], mounts: [], compose: null, created: null }]),
  images: list([]), volumes: list([]), networks: list([]), compose: [],
  totals: { containers: 1, running: 0, stopped: 1, images: 0, imageBytes: 0, danglingImages: 0, volumes: 0, unusedVolumes: 0, networks: 0 },
  readAt: '2026-12-26T12:00:00Z',
}
const CANDIDATES = {
  containers: [{ id: 'c-old', name: 'old-job', image: 'busybox', status: 'Exited (0)', sizeBytes: 4096 }],
  images: [{ id: 'sha256:aaa', shortId: 'aaa', sizeBytes: 3 * 1024 * 1024 }],
  volumes: [{ name: 'pgdata', driver: 'local', sizeBytes: 1024 * 1024 }],
  bytes: 3 * 1024 * 1024 + 1024 * 1024 + 4096,
}
const REQUEST = { id: 'r1', profileId: 'h1', hostName: 'build-01', action: 'restart', target: { id: 'c-web', name: 'web', image: 'nginx' }, reason: 'worker stuck since 10:02', requestedBy: 'mcp', status: 'pending', createdAt: '2026-12-26T12:00:00Z' }

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', headers: options.headers || {}, body: options.body ? JSON.parse(options.body) : null })
    const [status, body] = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve('') })
  })
  return calls
}
const modal = () => document.body.querySelector('[data-test="docker-action"]')
const click = selector => { modal().querySelector(selector).click() }

beforeEach(() => { window.kuaElectron = { desktopToken: () => Promise.resolve('t'.repeat(40)) } })
afterEach(() => { delete window.kuaElectron; document.body.innerHTML = '' })

describe('Docker actions (#198)', () => {
  it('removing a container needs its name typed, then runs it on the host', async () => {
    const calls = respond(() => [200, { action: 'remove', target: { id: 'c-old', name: 'old-job' }, outcome: { status: 'applied', state: 'removed' } }])
    const wrapper = mount(DockerActionDialog, { props: { show: true, profileId: 'h1', action: 'remove', container: { id: 'c-old', name: 'old-job' } }, attachTo: document.body })
    await flushPromises()
    const run = modal().querySelector('[data-test="docker-action-run"]')
    expect(run.disabled).toBe(true)
    const input = modal().querySelector('[data-test="docker-action-confirm"]')
    input.value = 'old-job'; input.dispatchEvent(new Event('input'))
    await flushPromises()
    expect(run.disabled).toBe(false)
    run.click()
    await flushPromises()
    const call = calls.find(item => item.url === '/api/cloud/docker/actions/run')
    expect(call.headers['X-Profile-Id']).toBe('h1')
    expect(call.body).toEqual({ action: 'remove', container: 'c-old', confirm: 'old-job' })
    expect(modal().querySelector('[data-test="docker-action-result"]').textContent).toContain('removed')
    expect(wrapper.emitted('done')).toHaveLength(1)
    wrapper.unmount()
  })

  it('a cleanup lists what it removes and the space; volumes are never chosen by default', async () => {
    const calls = respond(url => (url.includes('/preview') ? [200, { action: 'cleanup', items: CANDIDATES }] : [200, { outcome: { status: 'applied', removed: [{}, {}], skipped: [], freedBytes: 3149824 } }]))
    const wrapper = mount(DockerActionDialog, { props: { show: false, profileId: 'h1', action: 'cleanup' }, attachTo: document.body })
    await wrapper.setProps({ show: true })
    await flushPromises()
    expect(modal().querySelector('[data-test="docker-cleanup-volumes"]').textContent).toContain('pgdata')
    expect(modal().querySelector('[data-test="docker-cleanup-total"]').textContent).toContain('3.0 MiB')
    click('[data-test="docker-action-run"]')
    await flushPromises()
    expect(calls.at(-1).body).toEqual({ action: 'cleanup', items: { containers: ['c-old'], images: ['sha256:aaa'], volumes: [] } })
    wrapper.unmount()
  })

  it('outside the desktop app actions cannot run, but a request can still be rejected', async () => {
    delete window.kuaElectron
    const calls = respond(() => [200, { ...REQUEST, status: 'rejected' }])
    const wrapper = mount(DockerActionDialog, { props: { show: true, request: REQUEST }, attachTo: document.body })
    await flushPromises()
    expect(modal().querySelector('[data-test="docker-action-reason"]').textContent).toContain('worker stuck')
    expect(modal().querySelector('[data-test="docker-action-run"]').disabled).toBe(true)
    expect(modal().querySelector('[data-test="docker-action-desktop-only"]')).not.toBeNull()
    click('[data-test="docker-action-reject"]')
    await flushPromises()
    expect(calls[0].url).toBe('/api/cloud/docker/actions/r1/reject')
    expect(wrapper.emitted('done')[0][0].status).toBe('rejected')
    wrapper.unmount()
  })

  it('the Requests section lists agents\' requests and approves one in the desktop app', async () => {
    const calls = respond((url, options) => {
      if (url.includes('/approve')) return [200, { ...REQUEST, status: 'applied', outcome: { status: 'applied', state: 'running' } }]
      if (url.startsWith('/api/cloud/docker/actions')) return [200, { actions: [REQUEST, { ...REQUEST, id: 'r0', status: 'rejected' }] }]
      return [200, INVENTORY]
    })
    const wrapper = mount(DockerView, { props: { profileId: 'h1', activeService: 'requests' }, attachTo: document.body })
    await flushPromises()
    expect(calls.find(call => call.url.startsWith('/api/cloud/docker/actions?host=h1'))).toBeTruthy()
    expect(wrapper.findAll('[data-test="docker-request-row"]')).toHaveLength(1)
    await wrapper.get('[data-test="docker-requests-all"]').setValue(true)
    expect(wrapper.findAll('[data-test="docker-request-row"]')).toHaveLength(2)
    await wrapper.get('[data-test="docker-request-open"]').trigger('click')
    await flushPromises()
    click('[data-test="docker-action-run"]')
    await flushPromises()
    expect(calls.find(call => call.url === '/api/cloud/docker/actions/r1/approve').method).toBe('POST')
    expect(modal().querySelector('[data-test="docker-action-result"]').textContent).toContain('Done')
    wrapper.unmount()
  })

  it('a container offers what its state allows', async () => {
    respond(url => (url.includes('/containers/') ? [200, { id: 'c-old', name: 'old-job', image: 'busybox', state: { running: false, restarts: 0, exitCode: 0 }, env: [], ports: [], mounts: [] }] : [200, INVENTORY]))
    const wrapper = mount(DockerView, { props: { profileId: 'h1', activeService: 'containers' } })
    await flushPromises()
    await wrapper.get('[data-test="docker-container-row"]').trigger('click')
    await flushPromises()
    const offered = wrapper.findAll('[data-test="docker-container-actions"] button').map(button => button.attributes('data-test'))
    expect(offered).toEqual(['docker-action-start', 'docker-action-restart', 'docker-action-remove'])
    wrapper.unmount()
  })
})
