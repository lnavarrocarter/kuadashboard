import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import DatabaseConnectModal from '../components/modals/DatabaseConnectModal.vue'
import { useEnvStore } from '../stores/useEnvStore'
import { settings } from '../composables/useSettings'

const LISTED = {
  region: 'eu-west-1',
  truncated: false,
  items: [
    { kind: 'cluster', id: 'shop', engine: 'postgres', rdsEngine: 'aurora-postgresql', version: '16.4', host: 'shop.cluster-x.eu-west-1.rds.amazonaws.com', port: 5432, database: 'shop', masterUser: 'admin', iamAuth: true, public: false, members: 2 },
    { kind: 'instance', id: 'reports', engine: null, rdsEngine: 'sqlserver-ex', version: '16', host: 'r', port: 1433, iamAuth: false, public: true },
  ],
}

function respond(handler) {
  const calls = []
  global.fetch = vi.fn((url, options = {}) => {
    calls.push({ url: String(url), method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null })
    const [status, body] = handler(String(url), options)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return calls
}

describe('Import from AWS and IAM sign-in (#551)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  it('lists an AWS profile\'s databases, fills the form from one, and turns IAM sign-in on when the database allows it', async () => {
    const calls = respond(url => (url.startsWith('/api/cloud/mysql/import/aws') ? [200, LISTED] : url === '/api/cloud/aws/local-profiles' ? [200, []] : url === '/api/cloud/mysql/test' ? [200, { ok: true, version: '16.4', engine: 'postgres', auth: 'aws-iam', grants: [] }] : [200, {}]))
    useEnvStore().profiles = [{ id: 'aws-1', name: 'Prod', provider: 'aws' }]
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-import-open"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="db-import-profile"]').setValue('aws-1')
    await wrapper.get('[data-test="db-import-region"]').setValue('eu-west-1')
    await wrapper.get('[data-test="db-import-list"]').trigger('click')
    await flushPromises()
    expect(calls.some(call => call.url === '/api/cloud/mysql/import/aws?profile=aws-1&region=eu-west-1')).toBe(true)
    // An engine KUA has no connection for cannot be chosen.
    expect(wrapper.get('[data-test="db-import-item-reports"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="db-import-item-shop"]').trigger('click')
    await flushPromises()
    expect(wrapper.vm.form).toMatchObject({ engine: 'postgres', host: 'shop.cluster-x.eu-west-1.rds.amazonaws.com', port: '5432', database: 'shop', user: 'admin', name: 'shop', group: 'AWS/Prod/eu-west-1', tls: 'verify', auth: 'aws-iam', awsProfile: 'aws-1', awsRegion: 'eu-west-1' })
    expect(wrapper.get('[data-test="db-import-done"]').text()).toContain('SSH tunnel')
    // IAM: no password field, TLS cannot be turned off, the CA hint for Amazon's certificates.
    expect(wrapper.find('[data-test="db-password"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="db-tls-off"]').attributes('disabled')).toBeDefined()
    expect(wrapper.find('[data-test="db-rds-ca-hint"]').exists()).toBe(true)
    expect(wrapper.get('[data-test="db-iam-hint"]').text()).toContain('GRANT rds_iam')
    await wrapper.get('[data-test="db-user"]').setValue('kua_ro')
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    const keys = calls.find(call => call.url === '/api/cloud/mysql/test').body.keys
    expect(keys).toMatchObject({ DB_ENGINE: 'postgres', MYSQL_HOST: 'shop.cluster-x.eu-west-1.rds.amazonaws.com', MYSQL_USER: 'kua_ro', MYSQL_TLS: 'verify', DB_AUTH: 'aws-iam', DB_AWS_PROFILE: 'aws-1', DB_AWS_REGION: 'eu-west-1' })
    expect(keys.MYSQL_PASSWORD).toBeUndefined()
    wrapper.unmount()
  })

  it('password sign-in sends no IAM keys, and IAM needs a profile before testing', async () => {
    const calls = respond(url => (url === '/api/cloud/aws/local-profiles' ? [200, [{ name: 'dev' }]] : url === '/api/cloud/mysql/test' ? [200, { ok: true, version: '8.0', engine: 'mysql', grants: [] }] : [200, {}]))
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-name"]').setValue('Legacy')
    await wrapper.get('[data-test="db-host"]').setValue('legacy.x.eu-west-1.rds.amazonaws.com')
    await wrapper.get('[data-test="db-user"]').setValue('kua_ro')
    await wrapper.get('[data-test="db-auth-aws-iam"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeDefined()
    expect(wrapper.findAll('[data-test="db-iam-profile"] option').map(option => option.text())).toContain('dev (~/.aws)')
    await wrapper.get('[data-test="db-auth-password"]').trigger('click')
    await wrapper.get('[data-test="db-password"]').setValue('s3cret')
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    const keys = calls.find(call => call.url === '/api/cloud/mysql/test').body.keys
    expect(keys.MYSQL_PASSWORD).toBe('s3cret')
    expect(Object.keys(keys).filter(key => key.startsWith('DB_A'))).toEqual([])
    wrapper.unmount()
  })
})

describe('SSM tunnel (#551)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  it('the SSM tab takes an instance and an AWS profile, needs both to test, and sends no proxy keys', async () => {
    const calls = respond(url => (url === '/api/cloud/aws/local-profiles' ? [200, []] : url === '/api/cloud/mysql/test' ? [200, { ok: true, version: '16.4', engine: 'postgres', transport: 'ssm', grants: [] }] : [200, {}]))
    useEnvStore().profiles = [{ id: 'aws-1', name: 'Prod', provider: 'aws' }]
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-engine-postgres"]').trigger('click')
    await wrapper.get('[data-test="db-name"]').setValue('Private')
    await wrapper.get('[data-test="db-host"]').setValue('shop.cluster-x.eu-west-1.rds.amazonaws.com')
    await wrapper.get('[data-test="db-user"]').setValue('kua_ro')
    await wrapper.get('[data-test="db-tab-ssm"]').trigger('click')
    await flushPromises()
    expect(wrapper.get('[data-test="db-ssm-target"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="db-use-ssm"]').setValue(true)
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="db-ssm-target"]').setValue('i-0123456789abcdef0')
    await wrapper.get('[data-test="db-ssm-profile"]').setValue('aws-1')
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeUndefined()
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    const keys = calls.find(call => call.url === '/api/cloud/mysql/test').body.keys
    expect(keys).toMatchObject({ DB_TRANSPORT: 'ssm', DB_SSM_TARGET: 'i-0123456789abcdef0', DB_AWS_PROFILE: 'aws-1' })
    expect(Object.keys(keys).filter(key => key.startsWith('DB_PROXY') || key.startsWith('DB_SSH'))).toEqual([])
    wrapper.unmount()
  })
})
