/**
 * Docker actions AI agents request (#198), shared by the Docker sidebar badge, the Requests section
 * and the system notifications. Polls the local API (no Docker call) while the Docker plugin is on.
 * A request that arrives while KUA is open raises one system notification.
 */
import { reactive } from 'vue'
import { api } from './useApi'

const POLL_MS = 30 * 1000

const state = reactive({ pending: [], loaded: false })
let timer = null
let notified = null
let context = { t: key => key, onOpen: () => {} }

/** One line for a request: "restart web" or "cleanup: 3 items". */
export function requestLabel(plan, t) {
  if (plan.action === 'cleanup') {
    const count = ['containers', 'images', 'volumes'].reduce((sum, kind) => sum + (plan.items?.[kind]?.length || 0), 0)
    return t('docker.actions.cleanupLine', { count })
  }
  return `${t(`docker.actions.verb.${plan.action}`)} ${plan.target?.name || ''}`
}

function notify(plans) {
  const fresh = notified ? plans.filter(plan => !notified.has(plan.id)) : []
  notified = new Set([...(notified || []), ...plans.map(plan => plan.id)])
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  for (const plan of fresh.slice(0, 3)) {
    try {
      const notification = new Notification(context.t('docker.requests.notifyTitle'), { body: `${plan.hostName}: ${requestLabel(plan, context.t)}`, tag: `kua-docker-action-${plan.id}` })
      notification.onclick = () => { window.focus(); context.onOpen(plan) }
    } catch { /* notifications unavailable */ }
  }
}

async function refresh() {
  try {
    const data = await api('GET', '/api/cloud/docker/actions?status=pending')
    state.pending = data.actions || []
    state.loaded = true
    notify(state.pending)
  } catch (err) {
    if (err.status === 404 || err.status === 403) stop()
  }
}

function stop() {
  clearInterval(timer)
  timer = null
  state.pending = []
}

function start(options = {}) {
  context = { ...context, ...options }
  if (timer) return refresh()
  timer = setInterval(refresh, POLL_MS)
  return refresh()
}

export function useDockerActions() {
  return { state, start, stop, refresh }
}
