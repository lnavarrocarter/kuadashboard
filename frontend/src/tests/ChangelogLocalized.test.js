import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import HelpModal from '../components/modals/HelpModal.vue'
import { CHANGELOG, CHANGELOG_VERSION, localized } from '../composables/useChangelog.js'
import { settings } from '../composables/useSettings.js'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

const BaseModalStub = { props: ['show', 'size'], template: '<section v-if="show"><main><slot /></main></section>' }

describe('bilingual changelog', () => {
  beforeEach(() => setActivePinia(createPinia()))
  afterEach(() => { settings.lang = 'en' })

  it('reads { en, es } fields in the chosen language and keeps older plain strings', () => {
    expect(localized({ en: 'Hello', es: 'Hola' }, 'es')).toBe('Hola')
    expect(localized({ en: 'Hello' }, 'es')).toBe('Hello')
    expect(localized('Texto antiguo', 'en')).toBe('Texto antiguo')
    expect(CHANGELOG[0].version).toBe(CHANGELOG_VERSION)
    expect(CHANGELOG.every(release => release.items.every(item => item.text.en && item.text.es))).toBe(true)
  })

  it('every release has its date and items in English and Spanish', () => {
    const missing = CHANGELOG.filter(release =>
      !release.date?.en || !release.date?.es || release.items.some(item => !item.text?.en || !item.text?.es))
    expect(missing.map(release => release.version)).toEqual([])
  })

  it('the release history follows the interface language', async () => {
    settings.lang = 'en'
    const wrapper = mount(HelpModal, { props: { show: true }, global: { stubs: { BaseModal: BaseModalStub } } })
    await wrapper.findAll('.help-nav-item')[1].trigger('click')
    const releases = wrapper.findAll('.release-block')
    expect(releases[0].text()).toContain('2.2.3')
    expect(releases[0].text()).toContain('MySQL advisor trends')
    expect(releases[1].text()).toContain('2.2.2')
    expect(releases[1].text()).toContain('Data viewer for DynamoDB and Firestore')
    expect(releases[2].text()).toContain('2.2.1')
    expect(releases[2].text()).toContain('SQL Server in Databases')
    expect(releases[3].text()).toContain('2.2.0')
    expect(releases[3].text()).toContain('Databases tab')
    expect(releases[4].text()).toContain('2.1.2')
    expect(releases[4].text()).toContain('KUApps cache the logs of the resources you attach')
    expect(releases[5].text()).toContain('2.1.1')
    expect(releases[5].text()).toContain('Kubernetes and EKS resource lists work again')
    expect(releases[6].text()).toContain('2.1.0')
    expect(releases[7].text()).toContain('2.0.0')
    const currentRelease = releases[8]
    expect(currentRelease.text()).toContain('September 2026')
    expect(currentRelease.text()).toContain('AWS Overview: active account')
    settings.lang = 'es'
    await wrapper.vm.$nextTick()
    expect(releases[3].text()).toContain('Pestaña Databases')
    expect(releases[5].text()).toContain('Las listas de recursos de Kubernetes y EKS vuelven a funcionar')
    expect(currentRelease.text()).toContain('Septiembre 2026')
    expect(currentRelease.text()).toContain('Resumen de AWS: cuenta activa')
  })
})
