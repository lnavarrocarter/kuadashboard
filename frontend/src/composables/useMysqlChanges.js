/**
 * MySQL changes AI agents propose (#534), shared by the MySQL sidebar badge, the Requests panel
 * and the system notifications. Polls the local API (no database call) while the MySQL plugin
 * is on. A request that arrives while KUA is open raises one system notification.
 */
import { reactive } from 'vue'
import { api } from './useApi'

const POLL_MS = 30 * 1000

const state = reactive({ pending: [], loaded: false })
let timer = null
let notified = null
let context = { t: key => key, onOpen: () => {} }

function notify(plans) {
  const fresh = notified ? plans.filter(plan => !notified.has(plan.id)) : []
  // The first read only remembers what was already waiting: the badge shows it.
  notified = new Set([...(notified || []), ...plans.map(plan => plan.id)])
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return
  for (const plan of fresh.slice(0, 3)) {
    try {
      const notification = new Notification(context.t('mysql.changes.notifyTitle'), {
        body: `${(plan.ddl || plan.kind).toUpperCase()} ${plan.table.schema}.${plan.table.name}`,
        tag: `kua-mysql-change-${plan.id}`,
      })
      notification.onclick = () => { window.focus(); context.onOpen(plan) }
    } catch { /* notifications unavailable */ }
  }
}

async function refresh() {
  try {
    const data = await api('GET', '/api/cloud/mysql/changes?status=pending')
    state.pending = data.changes || []
    state.loaded = true
    notify(state.pending)
  } catch (err) {
    // The plugin was turned off (404 PLUGIN_DISABLED): stop until it is on again.
    if (err.status === 404 || err.status === 403) stop()
  }
}

function stop() {
  clearInterval(timer)
  timer = null
  state.pending = []
}

/** Starts polling; `onOpen(plan)` takes the user to the Requests panel. */
function start(options = {}) {
  context = { ...context, ...options }
  if (timer) return refresh()
  timer = setInterval(refresh, POLL_MS)
  return refresh()
}

/** How many requests of a connection are waiting, read now: deleting it cancels them (#556). */
async function pendingFor(profileId) {
  try {
    const data = await api('GET', '/api/cloud/mysql/changes?status=pending')
    return (data.changes || []).filter(plan => plan.profileId === profileId).length
  } catch { return 0 }
}

export function useMysqlChanges() {
  return { state, start, stop, refresh, pendingFor }
}
