import { afterEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import { createPinia, setActivePinia } from 'pinia'
import DockerView from '../components/cloud/DockerView.vue'
import { useTerminalStore } from '../stores/useTerminalStore'
import DockerConnectModal from '../components/modals/DockerConnectModal.vue'

const list = items => ({ available: true, reason: null, items })
const INVENTORY = {
  server: { engine: 'podman', version: '6.2.1', apiVersion: '1.44', os: 'omarchy', arch: 'amd64', kernel: '7.3', name: 'laptop', cpus: 20, memoryBytes: 4e10, storageDriver: 'overlay', rootless: true, swarm: false },
  containers: list([
    { id: 'c1', shortId: 'c1', name: 'shop-web-1', image: 'nginx:1.27', state: 'running', status: 'Up 2 hours', ports: [{ ip: '0.0.0.0', private: 80, public: 8080, type: 'tcp' }], networks: [], mounts: [], compose: { project: 'shop', service: 'web' }, created: null },
    { id: 'c2', shortId: 'c2', name: 'old-job', image: 'busybox', state: 'exited', status: 'Exited (0)', ports: [], networks: [], mounts: [], compose: null, created: null },
  ]),
  images: list([{ id: 'i1', shortId: 'i1', tags: [], sizeBytes: 1024, containers: 0, dangling: true }]),
  volumes: { available: false, reason: 'forbidden', items: [] },
  networks: list([]),
  compose: [{ name: 'shop', services: ['web'], running: 1, total: 1 }],
  totals: { containers: 2, running: 1, stopped: 1, paused: 0, images: 1, imageBytes: 1024, danglingImages: 1, volumes: 0, unusedVolumes: 0, networks: 0 },
  readAt: '2026-12-26T12:00:00Z',
}
const DETAIL = { id: 'c1', name: 'shop-web-1', image: 'nginx:1.27', state: { running: true, restarts: 0, health: null, exitCode: 0 }, command: 'nginx', env: [{ name: 'API_TOKEN', value: '[masked]' }, { name: 'PORT', value: '80' }], ports: [], mounts: [], restartPolicy: 'always', privileged: false, memoryLimitBytes: null, cpuLimit: null, healthcheck: null, user: null }

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', headers: options.headers || {}, body: options.body ? JSON.parse(options.body) : null })
    const [status, body] = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve('') })
  })
  return calls
}

afterEach(() => { vi.useRealTimers() })

describe('DockerView (#197)', () => {
  it('asks for a host when there is none', async () => {
    const calls = respond(() => [200, INVENTORY])
    const wrapper = mount(DockerView, { props: { profileId: '' } })
    await flushPromises()
    await wrapper.get('[data-test="docker-no-profile"] button').trigger('click')
    expect(wrapper.emitted('add-connection')).toHaveLength(1)
    expect(calls).toHaveLength(0)
  })

  it('shows the host, says which lists could not be read, and filters containers', async () => {
    const calls = respond(() => [200, INVENTORY])
    const wrapper = mount(DockerView, { props: { profileId: 'p1', activeService: 'overview' } })
    await flushPromises()
    expect(calls[0].headers['X-Profile-Id']).toBe('p1')
    expect(wrapper.text()).toContain('Podman 6.2.1')
    expect(wrapper.get('[data-test="docker-card-running"]').text()).toContain('1')
    expect(wrapper.get('[data-test="docker-unavailable"]').text()).toMatch(/Volumes/)
    await wrapper.setProps({ activeService: 'containers' })
    expect(wrapper.findAll('[data-test="docker-container-row"]')).toHaveLength(2)
    expect(wrapper.get('[data-test="docker-containers"]').text()).toContain('8080→80')
    await wrapper.get('[data-test="docker-filter"]').setValue('shop')
    expect(wrapper.findAll('[data-test="docker-container-row"]')).toHaveLength(1)
  })

  it('opens a container: masked configuration, then its logs', async () => {
    const calls = respond(url => {
      if (url.includes('/logs')) return [200, { id: 'c1', lines: [{ stream: 'stdout', at: '2026-12-26T01:00:00Z', text: 'ready' }, { stream: 'stderr', at: null, text: 'warn: slow' }] }]
      if (url.includes('/containers/c1')) return [200, DETAIL]
      return [200, INVENTORY]
    })
    const wrapper = mount(DockerView, { props: { profileId: 'p1', activeService: 'containers' } })
    await flushPromises()
    await wrapper.findAll('[data-test="docker-container-row"]')[0].trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="docker-config"]').text()).toContain('[masked]')
    await wrapper.get('[data-test="docker-detail-logs"]').trigger('click')
    await flushPromises()
    expect(calls.some(call => call.url.endsWith('/api/cloud/docker/containers/c1/logs?tail=200'))).toBe(true)
    expect(wrapper.get('[data-test="docker-logs"]').text()).toContain('warn: slow')
    expect(wrapper.find('.dk-line.stderr').exists()).toBe(true)
  })

  it('a running container opens a shell tab in the terminal; a stopped one offers none', async () => {
    setActivePinia(createPinia())
    respond(url => (url.includes('/containers/c1') ? [200, DETAIL] : url.includes('/containers/c2') ? [200, { ...DETAIL, id: 'c2', state: { running: false } }] : [200, INVENTORY]))
    global.WebSocket = vi.fn(() => ({ addEventListener: vi.fn(), send: vi.fn(), close: vi.fn() }))
    const wrapper = mount(DockerView, { props: { profileId: 'p1', activeService: 'containers' } })
    await flushPromises()
    await wrapper.findAll('[data-test="docker-container-row"]')[0].trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="docker-exec"]').trigger('click')
    await flushPromises()
    const tab = useTerminalStore().tabs.find(t => t.type === 'docker-exec')
    expect(tab).toMatchObject({ provider: 'docker', transport: 'exec', profileId: 'p1', target: { name: 'c1', container: 'shop-web-1' } })
    await wrapper.findAll('[data-test="docker-container-row"]')[1].trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="docker-exec"]').exists()).toBe(false)
  })

  it('the Advisor section reads the host\'s findings and shows them', async () => {
    const report = {
      generatedAt: '2026-12-26T12:00:00Z', categories: ['security', 'infrastructure', 'architecture', 'development'], unavailable: [], fromCache: false,
      summary: { security: { high: 1, medium: 0, low: 0, findings: 1, passed: 7, checks: 8 }, infrastructure: { high: 0, medium: 0, low: 0, findings: 0, passed: 8, checks: 8 }, architecture: { high: 0, medium: 0, low: 0, findings: 0, passed: 1, checks: 1 }, development: { high: 0, medium: 0, low: 0, findings: 0, passed: 3, checks: 3 } },
      findings: [{ id: 'docker.socket_mounted', category: 'security', severity: 'high', count: 1, params: {}, docs: null, resources: [{ kind: 'container', name: 'portainer' }], truncated: false }],
    }
    const calls = respond(url => (url.includes('/advisor') ? [200, report] : [200, INVENTORY]))
    const wrapper = mount(DockerView, { props: { profileId: 'p1', activeService: 'overview' } })
    await flushPromises()
    expect(calls.some(call => call.url.includes('/advisor'))).toBe(false)
    await wrapper.setProps({ activeService: 'advisor' })
    await flushPromises()
    expect(calls.find(call => call.url.includes('/api/cloud/docker/advisor')).headers['X-Profile-Id']).toBe('p1')
    expect(wrapper.get('[data-test="docker-advisor"]').text()).toContain('mount the Docker socket')
  })

  it('an error says why the host could not be read', async () => {
    respond(() => [403, { error: 'KUA may not open /var/run/docker.sock', code: 'forbidden' }])
    const wrapper = mount(DockerView, { props: { profileId: 'p1' } })
    await flushPromises()
    expect(wrapper.get('[data-test="docker-error"]').text()).toContain('Access denied')
  })
})

describe('DockerConnectModal (#197)', () => {
  it('detects local sockets, tests over SSH, pins the host key and saves only that transport\'s keys', async () => {
    let pinned = false
    const calls = respond((url, options) => {
      if (url.endsWith('/detect')) return [200, { sockets: [{ socket: '/var/run/docker.sock', state: 'denied' }, { socket: '/run/user/1000/podman/podman.sock', state: 'ok', engine: 'podman', version: '6.2.1' }, { socket: '/home/u/.colima/default/docker.sock', state: 'missing' }] }]
      const body = JSON.parse(options.body)
      pinned = body.keys.DOCKER_SSH_HOST_KEY === 'SHA256:abc'
      return pinned ? [200, { ok: true, engine: 'docker', version: '27.3.1', latencyMs: 12 }] : [409, { error: 'The SSH host key of pve is not pinned yet', code: 'host_key_unknown', fingerprint: 'SHA256:abc' }]
    })
    const wrapper = mount(DockerConnectModal, { props: { show: true }, attachTo: document.body })
    await flushPromises()
    const modal = document.body.querySelector('[data-test="docker-connect"]')
    expect(modal.querySelector('[data-test="docker-sockets"]').textContent).toContain('podman.sock')
    expect(modal.querySelector('[data-test="docker-sockets"]').textContent).not.toContain('colima')
    modal.querySelector('[data-test="docker-transport-ssh"]').click()
    await flushPromises()
    const set = (selector, value) => { const input = modal.querySelector(selector); input.value = value; input.dispatchEvent(new Event('input')) }
    set('[data-test="docker-name"]', 'pve-docker')
    set('[data-test="docker-ssh-host"]', 'pve')
    set('[data-test="docker-ssh-user"]', 'kua')
    set('[data-test="docker-ssh-key"]', '-----BEGIN OPENSSH PRIVATE KEY-----')
    modal.querySelector('[data-test="docker-test"]').click()
    await flushPromises()
    expect(modal.querySelector('[data-test="docker-test-error"]').textContent).toContain('SHA256:abc')
    modal.querySelector('[data-test="docker-pin"]').click()
    await flushPromises()
    expect(pinned).toBe(true)
    expect(modal.querySelector('[data-test="docker-test-ok"]').textContent).toContain('Docker 27.3.1')
    modal.querySelector('[data-test="docker-save"]').click()
    const [saved] = wrapper.emitted('save')[0]
    expect(saved).toMatchObject({ name: 'pve-docker', provider: 'docker' })
    expect(saved.keys).toEqual({ DOCKER_TRANSPORT: 'ssh', DOCKER_AI_ACCESS: 'inventory', DOCKER_SSH_HOST: 'pve', DOCKER_SSH_USER: 'kua', DOCKER_SSH_PRIVATE_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----', DOCKER_SSH_HOST_KEY: 'SHA256:abc' })
    expect(calls.filter(call => call.method === 'POST').every(call => call.url.endsWith('/api/cloud/docker/test'))).toBe(true)
    wrapper.unmount()
  })

  it('a refused socket shows its group and the commands to copy, during detection and after a test (#619)', async () => {
    const access = { socket: '/var/run/docker.sock', group: 'docker', fixes: [
      { kind: 'group', command: 'sudo usermod -aG docker $USER' },
      { kind: 'podman', command: 'systemctl --user enable --now podman.socket' },
    ] }
    respond((url) => url.endsWith('/detect')
      ? [200, { sockets: [{ socket: '/var/run/docker.sock', state: 'denied', access }] }]
      : [403, { error: 'KUA may not open /var/run/docker.sock (group docker)', code: 'forbidden', access }])
    const writeText = vi.fn(() => Promise.resolve())
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    const wrapper = mount(DockerConnectModal, { props: { show: true }, attachTo: document.body })
    await flushPromises()
    const modal = document.body.querySelector('[data-test="docker-connect"]')
    const help = () => [...modal.querySelectorAll('[data-test="docker-access"]')]
    expect(help()).toHaveLength(1)
    expect(help()[0].textContent).toContain('/var/run/docker.sock')
    expect(help()[0].textContent).toContain('docker group')
    expect(help()[0].textContent).toContain('sudo usermod -aG docker $USER')
    expect(help()[0].textContent).toContain('systemctl --user enable --now podman.socket')
    expect(help()[0].textContent).toContain('KUA never runs these commands')
    modal.querySelector('[data-test="docker-access-copy-group"]').click()
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith('sudo usermod -aG docker $USER')
    expect(modal.querySelector('[data-test="docker-access-copy-group"]').textContent).toContain('Copied')
    modal.querySelector('[data-test="docker-test"]').click()
    await flushPromises()
    // The test's error carries the help; it is not shown twice.
    expect(help()).toHaveLength(1)
    expect(modal.querySelector('[data-test="docker-test-error"] [data-test="docker-access"]')).not.toBeNull()
    wrapper.unmount()
  })

  it('edits a stored host: loads its settings without secrets, tests with the stored ones, saves the agent access', async () => {
    const calls = respond((url) => {
      if (url.endsWith('/connection')) return [200, { settings: { DOCKER_TRANSPORT: 'ssh', DOCKER_SSH_HOST: 'pve', DOCKER_SSH_USER: 'kua', DOCKER_SSH_HOST_KEY: 'SHA256:abc', DOCKER_AI_ACCESS: 'inventory' }, secrets: ['DOCKER_SSH_PASSWORD'] }]
      return [200, { ok: true, engine: 'docker', version: '27.3.1', latencyMs: 9 }]
    })
    const wrapper = mount(DockerConnectModal, { props: { show: false, profileId: 'h1', profileName: 'pve-docker' }, attachTo: document.body })
    await wrapper.setProps({ show: true })
    await flushPromises()
    const modal = document.body.querySelector('[data-test="docker-connect"]')
    expect(modal.querySelector('[data-test="docker-name"]').value).toBe('pve-docker')
    expect(modal.querySelector('[data-test="docker-ssh-host"]').value).toBe('pve')
    expect(modal.querySelector('[data-test="docker-ssh-password"]').getAttribute('placeholder')).toContain('keep')
    const select = modal.querySelector('[data-test="docker-ai-access"]')
    select.value = 'logs'; select.dispatchEvent(new Event('change'))
    modal.querySelector('[data-test="docker-test"]').click()
    await flushPromises()
    expect(calls.find(call => call.method === 'POST').body.profileId).toBe('h1')
    modal.querySelector('[data-test="docker-save"]').click()
    const [saved] = wrapper.emitted('save')[0]
    expect(saved.id).toBe('h1')
    expect(saved.keys).toEqual({ DOCKER_TRANSPORT: 'ssh', DOCKER_AI_ACCESS: 'logs', DOCKER_SSH_HOST: 'pve', DOCKER_SSH_USER: 'kua', DOCKER_SSH_HOST_KEY: 'SHA256:abc' })
    wrapper.unmount()
  })
})
