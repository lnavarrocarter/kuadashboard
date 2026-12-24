import { afterEach, describe, expect, it, vi } from 'vitest'
import { defineComponent, h, nextTick, ref } from 'vue'
import { mount } from '@vue/test-utils'

import { pendingTotal, trackPendingChanges } from '../composables/usePendingChanges'
import { settings } from '../composables/useSettings'

describe('usePendingChanges (#565)', () => {
  afterEach(() => { delete window.kuaElectron })

  it('adds up the viewers, tells the desktop app, and forgets a viewer when it unmounts', async () => {
    const setPendingChanges = vi.fn()
    window.kuaElectron = { setPendingChanges }
    settings.lang = 'es'
    const first = ref(2)
    const second = ref(0)
    const Viewer = defineComponent({ props: ['count'], setup(props) { trackPendingChanges(() => props.count.value); return () => h('div') } })
    const a = mount(Viewer, { props: { count: first } })
    const b = mount(Viewer, { props: { count: second } })
    await nextTick()
    expect(pendingTotal.value).toBe(2)
    second.value = 3
    await nextTick()
    expect(pendingTotal.value).toBe(5)
    expect(setPendingChanges).toHaveBeenLastCalledWith(5, 'es')

    a.unmount()
    await nextTick()
    expect(setPendingChanges).toHaveBeenLastCalledWith(3, 'es')
    second.value = 0
    await nextTick()
    expect(setPendingChanges).toHaveBeenLastCalledWith(0, 'es')
    b.unmount()
    settings.lang = 'en'
  })

  it('in the browser build there is no desktop app and nothing breaks', async () => {
    const count = ref(1)
    const stop = trackPendingChanges(count)
    await nextTick()
    expect(pendingTotal.value).toBe(1)
    stop()
    expect(pendingTotal.value).toBe(0)
  })
})
