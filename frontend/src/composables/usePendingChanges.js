/**
 * Unsaved data-viewer changes across the app (#565). Each viewer reports how many it holds; the
 * total goes to the desktop app, so quitting KUA asks before it discards them. In the browser build
 * there is no desktop app and nothing is sent.
 */
import { computed, effectScope, getCurrentInstance, onBeforeUnmount, reactive, watch } from 'vue'
import { settings } from './useSettings'

const counts = reactive({})
let nextId = 0

export const pendingTotal = computed(() => Object.values(counts).reduce((sum, count) => sum + count, 0))

let reporting = false
function startReporting() {
  if (reporting) return
  reporting = true
  // Its own scope: the first viewer to unmount must not stop the reports for the rest.
  effectScope(true).run(() => {
    watch([pendingTotal, () => settings.lang], ([total, lang]) => {
      window.kuaElectron?.setPendingChanges?.(total, lang)
    }, { immediate: true })
  })
}

/** Counts a component's unsaved changes (a ref or getter) until it unmounts. */
export function trackPendingChanges(source) {
  const id = `viewer-${++nextId}`
  startReporting()
  const stop = watch(source, count => {
    const value = Number(count) || 0
    if (value > 0) counts[id] = value
    else delete counts[id]
  }, { immediate: true })
  if (getCurrentInstance()) {
    onBeforeUnmount(() => { stop(); delete counts[id] })
  }
  return () => { stop(); delete counts[id] }
}
