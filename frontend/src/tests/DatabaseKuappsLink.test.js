import { describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import KUAppResourceInspector from '../components/kuapps/KUAppResourceInspector.vue'
import { databaseConnectionsFor, refreshDatabaseEngines } from '../composables/useDatabaseEngines'
import { settings } from '../composables/useSettings'

const connections = [
  { id: 'c-shop', name: 'Shop (Aurora)', engine: 'postgres', cloudResources: ['arn:aws:rds:eu-west-1:123456789012:cluster:shop', 'arn:aws:rds:eu-west-1:123456789012:db:shop-1'] },
  { id: 'c-crm', name: 'CRM', engine: 'mysql', cloudResources: ['projects/acme/instances/crm'] },
  { id: 'c-local', name: 'Local', engine: 'mysql' },
]
const serve = () => {
  global.fetch = vi.fn(url => Promise.resolve({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: () => Promise.resolve(String(url).includes('/api/cloud/mysql/connections') ? { connections } : {}), text: () => Promise.resolve('') }))
}

describe('Database connections linked to KUApps resources (#551)', () => {
  it('a resource matches the connections imported from its ARN or its GCP key, and nothing else', async () => {
    serve()
    await refreshDatabaseEngines()
    expect(databaseConnectionsFor({ nativeIdentifier: 'arn:aws:rds:eu-west-1:123456789012:db:shop-1' }).map(item => item.id)).toEqual(['c-shop'])
    expect(databaseConnectionsFor({ key: 'projects/acme/instances/crm' }).map(item => item.id)).toEqual(['c-crm'])
    expect(databaseConnectionsFor({ nativeIdentifier: 'arn:aws:rds:eu-west-1:123456789012:db:other' })).toEqual([])
    expect(databaseConnectionsFor({})).toEqual([])
  })

  it('the inspector of a linked RDS instance opens its connection in Databases', async () => {
    settings.lang = 'en'
    serve()
    const wrapper = mount(KUAppResourceInspector, { props: { applicationId: 'a', resource: { id: 'r', provider: 'aws', resourceType: 'rds', displayName: 'shop-1', nativeIdentifier: 'arn:aws:rds:eu-west-1:123456789012:db:shop-1', signals: { state: 'unsupported' } } }, global: { stubs: { KUAppResourceSignals: true } } })
    await flushPromises()
    const button = wrapper.get('[data-test="inspector-database-c-shop"]')
    expect(button.text()).toContain('Open in Databases')
    expect(button.text()).toContain('Shop (Aurora)')
    await button.trigger('click')
    expect(wrapper.emitted('open-database')).toEqual([['c-shop']])
    wrapper.unmount()
  })
})
