import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import HelpModal from '../components/modals/HelpModal.vue'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

const BaseModalStub = {
  props: ['show', 'size'],
  template: '<section v-if="show"><header><slot name="title" /></header><main><slot /></main><footer><slot name="footer" /></footer></section>',
}

describe('HelpModal release history', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('summarizes release history and expands details on demand', async () => {
    const wrapper = mount(HelpModal, {
      props: { show: true },
      global: { stubs: { BaseModal: BaseModalStub } },
    })

    await wrapper.findAll('.help-nav-item')[1].trigger('click')
    const releases = wrapper.findAll('.release-block')
    expect(releases[0].text()).toContain('2.2.3')
    expect(releases[0].text()).toContain('MySQL advisor trends')
    expect(releases[1].text()).toContain('2.2.2')
    expect(releases[1].text()).toContain('Data viewer for DynamoDB and Firestore')
    expect(releases[2].text()).toContain('2.2.1')
    expect(releases[2].text()).toContain('SQL Server in Databases')
    expect(releases[3].text()).toContain('2.2.0')
    expect(releases[3].text()).toContain('Docker hosts')
    expect(releases[4].text()).toContain('2.1.2')
    expect(releases[4].text()).toContain('KUApps cache the logs of the resources you attach')
    expect(releases[5].text()).toContain('2.1.1')
    expect(releases[5].text()).toContain('Kubernetes and EKS resource lists work again')
    expect(releases[6].text()).toContain('2.1.0')
    expect(releases[6].text()).toContain('Local host agent and APM')
    expect(releases[7].text()).toContain('2.0.0')
    expect(releases[7].text()).toContain('Free plan limits apply from 2026-11-10')
    const firstRelease = releases[8]

    expect(firstRelease.text()).toContain('1.17.0')
    expect(firstRelease.findAll('.release-summary-pill').length).toBeGreaterThan(1)
    expect(firstRelease.findAll('.change-item')).toHaveLength(8)
    expect(firstRelease.get('.release-toggle').text()).toContain('Show')

    await firstRelease.get('.release-toggle').trigger('click')

    expect(wrapper.findAll('.release-block')[8].findAll('.change-item').length).toBeGreaterThan(8)
    expect(wrapper.findAll('.release-block')[8].get('.release-toggle').text()).toContain('fewer')
  })
})