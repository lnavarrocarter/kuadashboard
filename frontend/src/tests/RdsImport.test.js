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

describe('Cloud SQL import and IAM (#551)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  it('lists a GCP project\'s Cloud SQL instances, fills the address and its own CA, and signs in with GCP IAM', async () => {
    const listed = { project: 'acme', items: [{ kind: 'instance', id: 'shop', engine: 'postgres', version: 'POSTGRES_16', region: 'europe-west1', host: '34.1.2.3', port: 5432, public: true, iamAuth: true, ca: '-----BEGIN CERTIFICATE-----\nSHOP\n-----END CERTIFICATE-----' }] }
    const calls = respond(url => (url === '/api/cloud/gcp/gcloud-configs' ? [200, [{ name: 'dev', project: 'acme' }]] : url.startsWith('/api/cloud/mysql/import/gcp') ? [200, listed] : url === '/api/cloud/mysql/test' ? [200, { ok: true, version: '16.4', engine: 'postgres', auth: 'gcp-iam', grants: [] }] : [200, {}]))
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-import-open-gcp"]').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('[data-test="db-import-profile"] option').map(option => option.text())).toContain('dev (gcloud)')
    await wrapper.get('[data-test="db-import-profile"]').setValue('local:dev')
    await wrapper.get('[data-test="db-import-list"]').trigger('click')
    await flushPromises()
    expect(calls.some(call => call.url === '/api/cloud/mysql/import/gcp?profile=local%3Adev')).toBe(true)
    await wrapper.get('[data-test="db-import-item-shop"]').trigger('click')
    await flushPromises()
    expect(wrapper.vm.form).toMatchObject({ engine: 'postgres', host: '34.1.2.3', port: '5432', name: 'shop', group: 'GCP/acme/europe-west1', tls: 'verify-ca', auth: 'gcp-iam', gcpProfile: 'local:dev' })
    expect(wrapper.vm.form.ca).toContain('SHOP')
    expect(wrapper.find('[data-test="db-password"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="db-gcp-iam-hint"]').text()).toContain('roles/cloudsql.instanceUser')
    await wrapper.get('[data-test="db-user"]').setValue('kua@acme.iam')
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    const keys = calls.find(call => call.url === '/api/cloud/mysql/test').body.keys
    expect(keys).toMatchObject({ DB_ENGINE: 'postgres', MYSQL_TLS: 'verify-ca', DB_AUTH: 'gcp-iam', DB_GCP_PROFILE: 'local:dev' })
    expect(keys.DB_AWS_PROFILE).toBeUndefined()
    wrapper.unmount()
  })

  it('MariaDB offers no GCP IAM, since Cloud SQL has no MariaDB', async () => {
    respond(() => [200, []])
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-engine-mariadb"]').trigger('click')
    expect(wrapper.find('[data-test="db-auth-gcp-iam"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="db-import-open-gcp"]').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('Managed caches import (#551)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  it('a Redis connection imports an ElastiCache cluster: configuration endpoint, cluster mode, TLS, and asks for the ACL user', async () => {
    const listed = { region: 'eu-west-1', skipped: [], items: [{ kind: 'elasticache', id: 'carts', arn: 'arn:aws:elasticache:eu-west-1:1:replicationgroup:carts', engine: 'redis', flavor: 'valkey', version: null, host: 'carts.abc.clustercfg.euw1.cache.amazonaws.com', port: 6379, mode: 'cluster', tls: true, auth: 'acl', public: false }] }
    const calls = respond(url => (url.startsWith('/api/cloud/mysql/import/aws') ? [200, listed] : url === '/api/cloud/aws/local-profiles' ? [200, []] : [200, {}]))
    useEnvStore().profiles = [{ id: 'aws-1', name: 'Prod', provider: 'aws' }]
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-engine-redis"]').trigger('click')
    await wrapper.get('[data-test="db-import-open"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="db-import-profile"]').setValue('aws-1')
    await wrapper.get('[data-test="db-import-list"]').trigger('click')
    await flushPromises()
    expect(calls.some(call => call.url === '/api/cloud/mysql/import/aws?profile=aws-1&what=caches')).toBe(true)
    expect(wrapper.get('[data-test="db-import-item-carts"]').text()).toContain('ACL users')
    await wrapper.get('[data-test="db-import-item-carts"]').trigger('click')
    await flushPromises()
    expect(wrapper.vm.form).toMatchObject({ engine: 'redis', host: 'carts.abc.clustercfg.euw1.cache.amazonaws.com', port: '6379', redisMode: 'cluster', tls: 'verify', name: 'carts', group: 'AWS/eu-west-1' })
    expect(wrapper.get('[data-test="db-import-done"]').text()).toContain('ACL users')
    // Imported, it is linked to its KUApps resource; the person can unlink it.
    expect(wrapper.vm.form.cloudResource).toBe('arn:aws:elasticache:eu-west-1:1:replicationgroup:carts')
    await wrapper.get('[data-test="db-unlink"]').trigger('click')
    expect(wrapper.vm.form.cloudResource).toBe('')
    wrapper.unmount()
  })

  it('an imported ElastiCache cache signs in with AWS IAM: the cache name and kind, a user, a profile, no password', async () => {
    const listed = { region: 'eu-west-1', skipped: [], items: [{ kind: 'serverless', id: 'Sessions', arn: 'arn:aws:elasticache:eu-west-1:1:serverlesscache:sessions', engine: 'redis', flavor: 'valkey', version: '8', host: 'sessions-abc.serverless.euw1.cache.amazonaws.com', port: 6379, mode: 'cluster', tls: true, auth: 'acl', public: false }] }
    const calls = respond(url => (url.startsWith('/api/cloud/mysql/import/aws') ? [200, listed] : url === '/api/cloud/aws/local-profiles' ? [200, []] : url === '/api/cloud/mysql/test' ? [200, { ok: true, version: '8.0', engine: 'valkey', grants: [] }] : [200, {}]))
    useEnvStore().profiles = [{ id: 'aws-1', name: 'Prod', provider: 'aws' }]
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-engine-redis"]').trigger('click')
    await wrapper.get('[data-test="db-import-open"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="db-import-profile"]').setValue('aws-1')
    await wrapper.get('[data-test="db-import-list"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="db-import-item-Sessions"]').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('[data-test="db-auth-modes"] button').map(button => button.attributes('data-test'))).toEqual(['db-auth-password', 'db-auth-aws-iam'])
    await wrapper.get('[data-test="db-auth-aws-iam"]').trigger('click')
    await flushPromises()
    expect(wrapper.vm.form).toMatchObject({ cacheName: 'Sessions', cacheKind: 'serverless', awsProfile: 'aws-1', awsRegion: 'eu-west-1' })
    expect(wrapper.find('[data-test="db-password"]').exists()).toBe(false)
    expect(wrapper.get('[data-test="db-iam-hint"]').text()).toContain('elasticache:Connect')
    // The IAM user is required.
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="db-user"]').setValue('kua-reader')
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    const keys = calls.find(call => call.url === '/api/cloud/mysql/test').body.keys
    expect(keys).toMatchObject({ DB_ENGINE: 'redis', MYSQL_USER: 'kua-reader', MYSQL_TLS: 'verify', DB_AUTH: 'aws-iam', DB_AWS_PROFILE: 'aws-1', DB_AWS_REGION: 'eu-west-1', DB_CACHE_NAME: 'Sessions', DB_CACHE_KIND: 'serverless', DB_REDIS_MODE: 'cluster' })
    expect(keys.MYSQL_PASSWORD).toBeUndefined()
    wrapper.unmount()
  })

  it('Memorystore fills its private IP and verifies the chain against the instance\'s CA', async () => {
    const listed = { project: 'acme', items: [{ kind: 'memorystore', id: 'cache', engine: 'redis', flavor: 'redis', version: 'REDIS_7_2', region: 'europe-west1-b', host: '10.1.0.3', port: 6378, mode: 'standalone', tls: true, auth: 'token', ca: 'CA-PEM', public: false }] }
    respond(url => (url === '/api/cloud/gcp/gcloud-configs' ? [200, [{ name: 'dev' }]] : url.startsWith('/api/cloud/mysql/import/gcp') ? [200, listed] : [200, {}]))
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-engine-redis"]').trigger('click')
    await wrapper.get('[data-test="db-import-open-gcp"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="db-import-profile"]').setValue('local:dev')
    await wrapper.get('[data-test="db-import-list"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="db-import-item-cache"]').trigger('click')
    await flushPromises()
    expect(wrapper.vm.form).toMatchObject({ host: '10.1.0.3', port: '6378', redisMode: 'standalone', tls: 'verify-ca', ca: 'CA-PEM', group: 'GCP/acme/europe-west1-b' })
    expect(wrapper.get('[data-test="db-import-done"]').text()).toContain('AUTH token')
    wrapper.unmount()
  })
})

describe('Cloud SQL Auth Proxy (#551)', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })

  it('the proxy tab takes the connection name and a GCP profile, needs no host or TLS, and with GCP IAM sends no password', async () => {
    const calls = respond(url => (url === '/api/cloud/gcp/gcloud-configs' ? [200, [{ name: 'dev' }]] : url === '/api/cloud/mysql/test' ? [200, { ok: true, version: '16.4', engine: 'postgres', transport: 'cloudsql-proxy', grants: [] }] : [200, {}]))
    const wrapper = mount(DatabaseConnectModal, { props: { show: true }, attachTo: document.body, global: { stubs: { Teleport: true } } })
    await flushPromises()
    await wrapper.get('[data-test="db-engine-postgres"]').trigger('click')
    await wrapper.get('[data-test="db-name"]').setValue('Shop')
    await wrapper.get('[data-test="db-user"]').setValue('kua@acme.iam')
    await wrapper.get('[data-test="db-auth-gcp-iam"]').trigger('click')
    await wrapper.get('[data-test="db-tab-cloudsql-proxy"]').trigger('click')
    await flushPromises()
    await wrapper.get('[data-test="db-use-cloudsql-proxy"]').setValue(true)
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeDefined()
    await wrapper.get('[data-test="db-cloudsql-instance"]').setValue('acme-prod:europe-west1:shop')
    await wrapper.get('[data-test="db-cloudsql-profile"]').setValue('local:dev')
    await wrapper.get('[data-test="db-cloudsql-private-ip"]').setValue(true)
    expect(wrapper.get('[data-test="db-test"]').attributes('disabled')).toBeUndefined()
    await wrapper.get('[data-test="db-tab-main"]').trigger('click')
    expect(wrapper.find('[data-test="db-tls-modes"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="db-tls-proxy"]').exists()).toBe(true)
    await wrapper.get('[data-test="db-test"]').trigger('click')
    await flushPromises()
    const keys = calls.find(call => call.url === '/api/cloud/mysql/test').body.keys
    expect(keys).toMatchObject({ DB_TRANSPORT: 'cloudsql-proxy', DB_CLOUDSQL_INSTANCE: 'acme-prod:europe-west1:shop', DB_CLOUDSQL_PRIVATE_IP: 'true', DB_GCP_PROFILE: 'local:dev', DB_AUTH: 'gcp-iam' })
    expect(keys.MYSQL_HOST).toBeUndefined()
    expect(keys.MYSQL_PASSWORD).toBeUndefined()
    wrapper.unmount()
  })
})
