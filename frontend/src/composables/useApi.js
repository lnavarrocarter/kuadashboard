import { noteReadOnlyRefusal } from './useReadOnly'
import { showBlockedNotice } from './useBlockedNotice'
import { useI18n } from './useI18n'
import { PROVIDERS } from '../lib/providers'

const { t } = useI18n()
// Areas read-only mode guards: every provider of the catalog, plus Helm.
const READ_ONLY_AREAS = { ...Object.fromEntries(PROVIDERS.map(provider => [provider.id, provider.label])), helm: 'Helm' }

// Error with the server message; `status` and the JSON body (`details`) are
// kept so callers can react to structured errors (e.g. AWS access requests).
export async function responseError(res, ct) {
  const body = ct.includes('json') ? await res.json().catch(() => null) : null
  let message = body ? body.error : await res.text().catch(() => '')
  // Read-only mode refused a change: say it in the UI language, whatever the view shows.
  if (body?.code === 'READ_ONLY') {
    noteReadOnlyRefusal()
    message = t(body.area === 'console' ? 'readOnly.refusedTerminal' : 'readOnly.refused', { area: READ_ONLY_AREAS[body.area] || body.area })
  }
  // Read-only mode or the plan: one notice says why and offers the way out.
  showBlockedNotice(body || {})
  return Object.assign(new Error(message || `HTTP ${res.status}`), { status: res.status, details: body })
}

// The desktop app's token (#539): actions that widen what AI agents may do, or export secrets, need
// it. Outside the desktop app there is none and the server refuses them (DESKTOP_REQUIRED).
// Synchronous outside the desktop app and once known, so requests keep their timing.
let desktopKnown = null
let desktopPending = null
export function desktopHeaders() {
  if (desktopKnown) return desktopKnown
  const ask = typeof window !== 'undefined' ? window.kuaElectron?.desktopToken : null
  if (typeof ask !== 'function') return {}
  desktopPending ||= Promise.resolve(ask()).then(token => token, () => null).then(token => {
    desktopKnown = token ? { 'X-KUA-Desktop-Token': token } : {}
    return desktopKnown
  })
  return desktopPending
}


// The token goes only to the KUA server: a path on it, never another address.
const localPath = path => typeof path === 'string' && path.startsWith('/') && !path.startsWith('//')

// Thin wrapper around fetch — throws Error with server message on failure.
// options.headers and options.signal (abortable reads of the task coordinator, #326) are optional.
export async function api(method, path, body, { headers, signal } = {}) {
  const extra = localPath(path) ? desktopHeaders() : {}
  const opts = { method, headers: { ...(extra instanceof Promise ? await extra : extra), ...headers } }
  if (signal) opts.signal = signal
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json'
    opts.body = JSON.stringify(body)
  }
  const res = await fetch(path, opts)
  const ct = res.headers.get('content-type') || ''
  if (!res.ok) throw await responseError(res, ct)
  return ct.includes('json') ? res.json() : res.text()
}

/**
 * Composable that returns `apiFetch` — a fetch-compatible helper that:
 *   - Defaults to GET
 *   - Throws on non-ok responses (with server error message)
 *   - Supports extra headers (e.g. X-Profile-Id for cloud routes)
 *
 * Desktop-ready: swap this implementation for Electron IPC in the future
 * without changing any store or component code.
 */
export function useApi() {
  const stableResponses = new Map()

  async function apiFetch(path, options = {}) {
    const { method = 'GET', headers = {}, body, background = false, stabilize = false, signal } = options
    const extra = localPath(path) ? desktopHeaders() : {}
    const requestHeaders = { ...(extra instanceof Promise ? await extra : extra), ...headers }
    if (background) requestHeaders['X-KUA-Background'] = '1'
    const res = await fetch(path, { method, headers: requestHeaders, body, ...(signal ? { signal } : {}) })
    const ct  = res.headers.get('content-type') || ''
    if (!res.ok) throw await responseError(res, ct)
    const result = ct.includes('json') ? await res.json() : await res.text()
    const isList = Array.isArray(result) || Array.isArray(result?.items)
    if (method === 'GET' && stabilize && isList) {
      const profileId = requestHeaders['X-Profile-Id'] || ''
      const key = `${profileId}\u0000${path}`
      const serialized = JSON.stringify(result)
      const previous = stableResponses.get(key)
      if (previous?.serialized === serialized) return previous.value
      stableResponses.set(key, { serialized, value: result })
    }
    return result
  }
  return { apiFetch }
}
