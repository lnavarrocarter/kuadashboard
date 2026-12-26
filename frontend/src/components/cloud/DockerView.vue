<template>
  <div class="docker-view" data-test="docker-view">
    <div v-if="!profileId" class="empty-row" data-test="docker-no-profile">
      <p>{{ t('docker.noProfile') }}</p>
      <button class="btn sm primary" type="button" @click="emit('add-connection')">{{ t('docker.addProfile') }}</button>
    </div>

    <template v-else>
      <div class="dk-toolbar">
        <h2>
          <i data-lucide="container"></i>
          {{ inventory?.server?.name || t('docker.title') }}
          <small v-if="inventory?.server">{{ inventory.server.engine === 'podman' ? 'Podman' : 'Docker' }} {{ inventory.server.version }}<template v-if="inventory.server.rootless"> · {{ t('docker.rootless') }}</template></small>
        </h2>
        <input v-if="['containers', 'images', 'volumes', 'networks', 'logs'].includes(activeService)" v-model="filter" class="ctrl-input dk-filter" :placeholder="t('docker.filter')" data-test="docker-filter" />
        <span v-if="inventory?.readAt" class="text-dim mono-xs" data-test="docker-read-at">{{ t('docker.readAt', { when: new Date(inventory.readAt).toLocaleTimeString() }) }}</span>
        <button class="btn sm" type="button" :disabled="loading" data-test="docker-refresh" @click="load(true)">
          <i data-lucide="refresh-cw"></i> {{ loading ? t('common.loading') : t('docker.refresh') }}
        </button>
      </div>

      <div v-if="error" class="alert-error" role="alert" data-test="docker-error">
        <strong>{{ t(`docker.error.${errorCode}`) }}</strong>
        <span>{{ error }}</span>
      </div>

      <template v-if="inventory">
        <!-- Overview -->
        <div v-show="activeService === 'overview'" class="tab-panel" data-test="docker-overview">
          <div class="dk-cards">
            <div v-for="card in cards" :key="card.key" class="dk-card" :class="{ warn: card.warn }" :data-test="`docker-card-${card.key}`">
              <span>{{ t(`docker.card.${card.key}`) }}</span>
              <strong>{{ card.value }}</strong>
              <small v-if="card.detail">{{ card.detail }}</small>
            </div>
          </div>
          <dl class="dk-host" data-test="docker-host">
            <div><dt>{{ t('docker.host.os') }}</dt><dd>{{ inventory.server.os || '—' }} <span class="text-dim">{{ inventory.server.arch }}</span></dd></div>
            <div><dt>{{ t('docker.host.kernel') }}</dt><dd>{{ inventory.server.kernel || '—' }}</dd></div>
            <div><dt>{{ t('docker.host.resources') }}</dt><dd>{{ inventory.server.cpus ?? '—' }} CPU · {{ bytes(inventory.server.memoryBytes) }}</dd></div>
            <div><dt>{{ t('docker.host.storage') }}</dt><dd>{{ inventory.server.storageDriver || '—' }}</dd></div>
            <div><dt>{{ t('docker.host.api') }}</dt><dd>{{ inventory.server.apiVersion || '—' }}</dd></div>
          </dl>
          <p v-for="name in unavailable" :key="name" class="dk-unavailable" data-test="docker-unavailable">{{ t('docker.sectionUnavailable', { section: t(`docker.section.${name}`), reason: t(`docker.error.${inventory[name].reason}`) }) }}</p>
          <div class="dk-cleanup-bar">
            <button class="btn sm" type="button" data-test="docker-cleanup" @click="openAction('cleanup')"><i data-lucide="eraser"></i> {{ t('docker.actions.cleanupButton') }}</button>
            <span class="text-dim dk-hint">{{ t('docker.actionsHint') }}</span>
          </div>
        </div>

        <!-- Containers -->
        <div v-show="activeService === 'containers'" class="tab-panel">
          <div v-if="!containers.length" class="empty-row">{{ t('docker.empty.containers') }}</div>
          <table v-else class="cloud-table" data-test="docker-containers">
            <thead><tr>
              <th>{{ t('docker.col.name') }}</th><th>{{ t('docker.col.image') }}</th><th>{{ t('docker.col.state') }}</th>
              <th>{{ t('docker.col.ports') }}</th><th>{{ t('docker.col.compose') }}</th><th>{{ t('docker.col.created') }}</th>
            </tr></thead>
            <tbody>
              <tr v-for="c in containers" :key="c.id" :class="['dk-row', { selected: selected?.id === c.id }]" data-test="docker-container-row" @click="select(c)">
                <td class="fw-medium">{{ c.name }} <small class="text-dim mono-xs">{{ c.shortId }}</small></td>
                <td class="mono-xs">{{ c.image }}</td>
                <td><span :class="['dk-state', c.state]">{{ c.state }}</span> <small class="text-dim">{{ c.status }}</small></td>
                <td class="mono-xs">{{ ports(c) }}</td>
                <td>{{ c.compose ? `${c.compose.project}/${c.compose.service || '—'}` : '—' }}</td>
                <td class="text-dim">{{ when(c.created) }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Compose -->
        <div v-show="activeService === 'compose'" class="tab-panel">
          <div v-if="!inventory.compose.length" class="empty-row">{{ t('docker.empty.compose') }}</div>
          <table v-else class="cloud-table" data-test="docker-compose">
            <thead><tr><th>{{ t('docker.col.project') }}</th><th>{{ t('docker.col.services') }}</th><th>{{ t('docker.col.running') }}</th></tr></thead>
            <tbody>
              <tr v-for="p in inventory.compose" :key="p.name">
                <td class="fw-medium">{{ p.name }}</td>
                <td>{{ p.services.join(', ') || '—' }}</td>
                <td :class="{ 'dk-warn': p.running < p.total }">{{ p.running }} / {{ p.total }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Images -->
        <div v-show="activeService === 'images'" class="tab-panel">
          <div v-if="!images.length" class="empty-row">{{ t('docker.empty.images') }}</div>
          <table v-else class="cloud-table" data-test="docker-images">
            <thead><tr><th>{{ t('docker.col.tags') }}</th><th>{{ t('docker.col.id') }}</th><th>{{ t('docker.col.size') }}</th><th>{{ t('docker.col.usedBy') }}</th><th>{{ t('docker.col.created') }}</th></tr></thead>
            <tbody>
              <tr v-for="i in images" :key="i.id">
                <td class="mono-xs">{{ i.tags.join(', ') || t('docker.dangling') }}</td>
                <td class="mono-xs text-dim">{{ i.shortId }}</td>
                <td>{{ bytes(i.sizeBytes) }}</td>
                <td :class="{ 'text-dim': !i.containers }">{{ i.containers }}</td>
                <td class="text-dim">{{ when(i.created) }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Volumes -->
        <div v-show="activeService === 'volumes'" class="tab-panel">
          <div v-if="!volumes.length" class="empty-row">{{ t('docker.empty.volumes') }}</div>
          <table v-else class="cloud-table" data-test="docker-volumes">
            <thead><tr><th>{{ t('docker.col.name') }}</th><th>{{ t('docker.col.driver') }}</th><th>{{ t('docker.col.compose') }}</th><th>{{ t('docker.col.inUse') }}</th></tr></thead>
            <tbody>
              <tr v-for="v in volumes" :key="v.name">
                <td class="mono-xs">{{ v.name }}</td><td>{{ v.driver }}</td><td>{{ v.compose || '—' }}</td>
                <td :class="{ 'dk-warn': !v.inUse }">{{ v.inUse ? t('docker.yes') : t('docker.unused') }}</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Networks -->
        <div v-show="activeService === 'networks'" class="tab-panel">
          <div v-if="!networks.length" class="empty-row">{{ t('docker.empty.networks') }}</div>
          <table v-else class="cloud-table" data-test="docker-networks">
            <thead><tr><th>{{ t('docker.col.name') }}</th><th>{{ t('docker.col.driver') }}</th><th>{{ t('docker.col.subnets') }}</th><th>{{ t('docker.col.containers') }}</th></tr></thead>
            <tbody>
              <tr v-for="n in networks" :key="n.id">
                <td class="fw-medium">{{ n.name }} <small v-if="n.internal" class="text-dim">{{ t('docker.internal') }}</small></td>
                <td>{{ n.driver }}</td><td class="mono-xs">{{ n.subnets.join(', ') || '—' }}</td><td>{{ n.containers }}</td>
              </tr>
            </tbody>
          </table>
        </div>
      </template>

      <!-- Container logs in log intelligence (#197) -->
      <div v-if="activeService === 'logs'" class="tab-panel">
        <DockerLogsView :profile-id="profileId" :filter="filter" />
      </div>

      <!-- Advisor (#198) -->
      <div v-if="activeService === 'advisor'" class="tab-panel" data-test="docker-advisor">
        <AdvisorPanel
          :report="advisor"
          :loading="advisorLoading"
          :error="advisorError"
          refreshable
          storage-key="advisor.docker"
          :brief-context="{ [t('docker.title')]: inventory?.server?.name || '' }"
          @refresh="loadAdvisor(true)"
          @posture-changed="loadAdvisor(false)"
        />
      </div>

      <!-- Requests AI agents made (#198) -->
      <div v-if="activeService === 'requests'" class="tab-panel dk-requests" data-test="docker-requests">
        <div class="dk-requests-bar">
          <label class="text-dim"><input v-model="allRequests" type="checkbox" data-test="docker-requests-all" /> {{ t('docker.requests.showAll') }}</label>
          <span class="text-dim dk-hint">{{ t('docker.requests.hint') }}</span>
        </div>
        <p v-if="requestsError" class="alert-error" role="alert">{{ requestsError }}</p>
        <div v-if="!shownRequests.length" class="empty-row">{{ t('docker.requests.empty') }}</div>
        <table v-else class="cloud-table">
          <thead><tr><th>{{ t('docker.requests.action') }}</th><th>{{ t('docker.requests.reason') }}</th><th>{{ t('docker.requests.status') }}</th><th>{{ t('docker.requests.when') }}</th><th></th></tr></thead>
          <tbody>
            <tr v-for="r in shownRequests" :key="r.id" data-test="docker-request-row">
              <td class="fw-medium">{{ requestLabel(r, t) }}</td>
              <td class="text-dim">{{ r.reason }}</td>
              <td :class="`dk-status-${r.status}`">{{ t(`docker.requests.state.${r.status}`) }}</td>
              <td class="text-dim">{{ when(r.createdAt) }}</td>
              <td><button class="btn sm" :class="{ primary: r.status === 'pending' }" type="button" data-test="docker-request-open" @click="openRequest(r)">{{ r.status === 'pending' ? t('docker.requests.review') : t('docker.requests.details') }}</button></td>
            </tr>
          </tbody>
        </table>
      </div>

      <DockerActionDialog
        :show="Boolean(dialog)"
        :profile-id="profileId"
        :action="dialog?.action || ''"
        :container="dialog?.container || null"
        :request="dialog?.request || null"
        @close="dialog = null"
        @done="actionDone"
      />

      <!-- A container: configuration, logs, stats -->
      <aside v-if="selected && activeService === 'containers'" class="dk-detail" data-test="docker-detail">
        <header>
          <strong>{{ selected.name }}</strong>
          <span :class="['dk-state', selected.state]">{{ selected.state }}</span>
          <div class="dk-container-actions" data-test="docker-container-actions">
            <button v-for="a in containerActions" :key="a" class="btn sm" :class="{ danger: a === 'remove' }" type="button" :title="t(`docker.actions.title.${a}`)" :data-test="`docker-action-${a}`" @click="openAction(a, selected)">{{ t(`docker.actions.verb.${a}`) }}</button>
            <button v-if="selected.state === 'running'" class="btn sm" type="button" :title="t('docker.exec.title')" data-test="docker-exec" @click="openShell(selected)"><i data-lucide="terminal"></i> {{ t('docker.exec.button') }}</button>
          </div>
          <div class="dk-tabs">
            <button v-for="tab in ['config', 'logs', 'stats']" :key="tab" type="button" :class="['btn', 'sm', { primary: detailTab === tab }]" :data-test="`docker-detail-${tab}`" @click="openTab(tab)">{{ t(`docker.detail.${tab}`) }}</button>
          </div>
          <button class="btn-close" type="button" :aria-label="t('docker.detail.close')" @click="selected = null">✕</button>
        </header>
        <div v-if="detailError" class="alert-error" role="alert">{{ detailError }}</div>

        <div v-if="detailTab === 'config' && detail" class="dk-config" data-test="docker-config">
          <dl>
            <div><dt>{{ t('docker.col.image') }}</dt><dd class="mono-xs">{{ detail.image }}</dd></div>
            <div><dt>{{ t('docker.detail.command') }}</dt><dd class="mono-xs">{{ detail.command || '—' }}</dd></div>
            <div><dt>{{ t('docker.detail.restart') }}</dt><dd>{{ detail.restartPolicy || '—' }} <span class="text-dim">({{ t('docker.detail.restarts', { count: detail.state.restarts }) }})</span></dd></div>
            <div><dt>{{ t('docker.detail.health') }}</dt><dd>{{ detail.state.health || (detail.healthcheck ? '—' : t('docker.detail.noHealthcheck')) }}</dd></div>
            <div><dt>{{ t('docker.detail.user') }}</dt><dd>{{ detail.user || 'root' }}<span v-if="detail.privileged" class="dk-warn"> · {{ t('docker.detail.privileged') }}</span></dd></div>
            <div><dt>{{ t('docker.detail.limits') }}</dt><dd>{{ detail.memoryLimitBytes ? bytes(detail.memoryLimitBytes) : t('docker.detail.noLimit') }} · {{ detail.cpuLimit ? `${detail.cpuLimit} CPU` : t('docker.detail.noLimit') }}</dd></div>
            <div v-if="detail.state.exitCode !== null && !detail.state.running"><dt>{{ t('docker.detail.exitCode') }}</dt><dd>{{ detail.state.exitCode }}<span v-if="detail.state.oomKilled" class="dk-warn"> · OOM</span></dd></div>
          </dl>
          <h4>{{ t('docker.col.ports') }}</h4>
          <p class="mono-xs">{{ detail.ports.map(p => `${p.bindings.join(', ') || '—'} → ${p.containerPort}`).join(' · ') || '—' }}</p>
          <h4>{{ t('docker.detail.mounts') }}</h4>
          <p v-for="m in detail.mounts" :key="m.destination" class="mono-xs">{{ m.type }} {{ m.source }} → {{ m.destination }}<span v-if="!m.rw" class="text-dim"> (ro)</span></p>
          <p v-if="!detail.mounts.length" class="text-dim">—</p>
          <h4>{{ t('docker.detail.env') }}</h4>
          <table class="cloud-table dk-env"><tbody>
            <tr v-for="e in detail.env" :key="e.name"><td class="mono-xs">{{ e.name }}</td><td :class="['mono-xs', { 'text-dim': e.value === '[masked]' }]">{{ e.value }}</td></tr>
          </tbody></table>
        </div>

        <div v-if="detailTab === 'logs'" class="dk-logs-panel">
          <div class="dk-logs-bar">
            <label class="text-dim">{{ t('docker.logs.tail') }}
              <select v-model.number="logTail" class="ctrl-select" @change="loadLogs"><option v-for="n in [100, 200, 500, 1000, 5000]" :key="n" :value="n">{{ n }}</option></select>
            </label>
            <label class="text-dim"><input v-model="follow" type="checkbox" data-test="docker-follow" /> {{ t('docker.logs.follow') }}</label>
            <input v-model="logFilter" class="ctrl-input dk-filter" :placeholder="t('docker.logs.filter')" />
          </div>
          <pre ref="logBox" class="dk-logs" data-test="docker-logs"><template v-for="(line, index) in shownLogs" :key="index"><span :class="['dk-line', line.stream]"><span v-if="line.at" class="text-dim">{{ line.at.slice(11, 19) }} </span>{{ line.text }}</span>
</template><span v-if="!shownLogs.length" class="text-dim">{{ logs ? t('docker.logs.empty') : t('common.loading') }}</span></pre>
        </div>

        <div v-if="detailTab === 'stats'" class="dk-cards" data-test="docker-stats">
          <template v-if="stats">
            <div class="dk-card"><span>CPU</span><strong>{{ stats.cpuPercent === null ? '—' : `${stats.cpuPercent}%` }}</strong></div>
            <div class="dk-card"><span>{{ t('docker.stats.memory') }}</span><strong>{{ bytes(stats.memoryBytes) }}</strong><small>{{ t('docker.stats.of', { limit: bytes(stats.memoryLimitBytes) }) }}</small></div>
            <div class="dk-card"><span>{{ t('docker.stats.network') }}</span><strong>↓ {{ bytes(stats.network.rxBytes) }}</strong><small>↑ {{ bytes(stats.network.txBytes) }}</small></div>
            <div class="dk-card"><span>{{ t('docker.stats.disk') }}</span><strong>{{ bytes(stats.blockIo.readBytes) }}</strong><small>{{ t('docker.stats.written', { size: bytes(stats.blockIo.writeBytes) }) }}</small></div>
            <div class="dk-card"><span>PIDs</span><strong>{{ stats.pids ?? '—' }}</strong></div>
          </template>
          <span v-else-if="selected.state !== 'running'" class="text-dim">{{ t('docker.stats.notRunning') }}</span>
          <span v-else class="text-dim">{{ t('common.loading') }}</span>
        </div>
      </aside>
    </template>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import AdvisorPanel from '../advisor/AdvisorPanel.vue'
import DockerActionDialog from '../modals/DockerActionDialog.vue'
import DockerLogsView from './logs/DockerLogsView.vue'
import { useTerminalStore } from '../../stores/useTerminalStore'
import { useTerminalStreams } from '../../composables/useTerminalStreams'
import { requestLabel, useDockerActions } from '../../composables/useDockerActions'

// Docker hosts (#197): the inventory of the selected host, read-only, and one container's
// configuration, logs and stats on demand. Logs are followed by reading the new lines every 3 s.
const props = defineProps({
  profileId: { type: String, default: '' },
  activeService: { type: String, default: 'overview' },
  // A container to open once the inventory is read (from Architecture or KUApps, #197).
  focusContainer: { type: String, default: '' },
})
const emit = defineEmits(['add-connection'])

const { t } = useI18n()
// A shell in the container at KUA's terminal (#197): a console ticket of this window, never an agent.
function openShell(container) {
  const { startDockerExecStream } = useTerminalStreams()
  const tab = useTerminalStore().openCloudTab('docker-exec', container.name, {
    profileId: props.profileId,
    target: { name: container.id, container: container.name, host: inventory.value?.server?.name || undefined },
  })
  if (!tab.ws) startDockerExecStream(tab)
}
const { apiFetch } = useApi()
const FOLLOW_MS = 3000
const STATS_MS = 5000
const inventory = ref(null)
const loading = ref(false)
const error = ref('')
const errorCode = ref('failed')
const filter = ref('')
const selected = ref(null)
const detailTab = ref('config')
const detail = ref(null)
const detailError = ref('')
const logs = ref(null)
const logTail = ref(200)
const logFilter = ref('')
const follow = ref(false)
const stats = ref(null)
const logBox = ref(null)
const advisor = ref(null)
const advisorLoading = ref(false)
const advisorError = ref('')
let advisorFor = ''
const shared = useDockerActions()
const dialog = ref(null)
const requests = ref([])
const requestsError = ref('')
const allRequests = ref(false)
const shownRequests = computed(() => requests.value.filter(r => allRequests.value || r.status === 'pending'))
// What a container's state allows: the server checks it again before running.
const containerActions = computed(() => {
  const state = selected.value?.state
  if (state === 'running') return ['stop', 'restart']
  return ['start', 'restart', 'remove']
})
let sequence = 0
let timer = null

const headers = () => ({ 'X-Profile-Id': props.profileId })
const matches = (...values) => !filter.value || values.some(value => String(value ?? '').toLowerCase().includes(filter.value.toLowerCase()))
const containers = computed(() => (inventory.value?.containers.items || []).filter(c => matches(c.name, c.image, c.compose?.project, c.state)))
const images = computed(() => (inventory.value?.images.items || []).filter(i => matches(...i.tags, i.shortId)))
const volumes = computed(() => (inventory.value?.volumes.items || []).filter(v => matches(v.name, v.compose)))
const networks = computed(() => (inventory.value?.networks.items || []).filter(n => matches(n.name, n.driver)))
const unavailable = computed(() => ['containers', 'images', 'volumes', 'networks'].filter(name => inventory.value?.[name] && !inventory.value[name].available))
const shownLogs = computed(() => (logs.value?.lines || []).filter(line => !logFilter.value || line.text.toLowerCase().includes(logFilter.value.toLowerCase())))
const cards = computed(() => {
  const totals = inventory.value?.totals || {}
  return [
    { key: 'running', value: totals.running, detail: t('docker.of', { total: totals.containers }) },
    { key: 'stopped', value: totals.stopped, warn: false },
    { key: 'compose', value: inventory.value?.compose.length || 0 },
    { key: 'images', value: totals.images, detail: bytes(totals.imageBytes) },
    { key: 'dangling', value: totals.danglingImages, warn: totals.danglingImages > 0 },
    { key: 'volumes', value: totals.volumes, detail: t('docker.unusedCount', { count: totals.unusedVolumes }) },
    { key: 'networks', value: totals.networks },
  ]
})

function bytes(value) {
  if (value === null || value === undefined) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let size = Number(value)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
}
const when = iso => (iso ? new Date(iso).toLocaleString() : '—')
const ports = c => c.ports.filter(p => p.public).map(p => `${p.ip && p.ip !== '0.0.0.0' ? `${p.ip}:` : ''}${p.public}→${p.private}`).join(', ') || '—'

async function load(refresh = false) {
  if (!props.profileId) { inventory.value = null; return }
  const current = ++sequence
  loading.value = true
  error.value = ''
  try {
    const data = await apiFetch(`/api/cloud/docker/inventory${refresh ? '?refresh=1' : ''}`, { headers: headers() })
    if (current !== sequence) return
    inventory.value = data
    if (selected.value) selected.value = data.containers.items.find(c => c.id === selected.value.id) || null
    focus()
  } catch (e) {
    if (current !== sequence) return
    inventory.value = null
    error.value = e.message
    errorCode.value = e.details?.code || 'failed'
  } finally {
    if (current === sequence) loading.value = false
    nextTick(() => createIcons({ icons }))
  }
}

async function loadAdvisor(refresh = false) {
  if (!props.profileId) return
  const profile = props.profileId
  advisorLoading.value = true
  advisorError.value = ''
  try {
    const report = await apiFetch(`/api/cloud/docker/advisor${refresh ? '?refresh=1' : ''}`, { headers: headers() })
    if (profile !== props.profileId) return
    advisor.value = report
    advisorFor = profile
  } catch (e) {
    if (profile === props.profileId) advisorError.value = e.message
  } finally {
    if (profile === props.profileId) advisorLoading.value = false
  }
}

async function loadRequests() {
  if (!props.profileId) return
  requestsError.value = ''
  try {
    requests.value = (await apiFetch(`/api/cloud/docker/actions?host=${encodeURIComponent(props.profileId)}`)).actions || []
  } catch (e) { requestsError.value = e.message }
}

function openAction(action, container = null) { dialog.value = { action, container } }
function openRequest(request) { dialog.value = { request } }

function actionDone(plan) {
  shared.refresh()
  if (dialog.value?.request) dialog.value = { request: plan }
  loadRequests()
  load(true)
}

function stopTimer() { if (timer) { clearInterval(timer); timer = null } }

async function loadDetail() {
  detail.value = null
  try { detail.value = await apiFetch(`/api/cloud/docker/containers/${encodeURIComponent(selected.value.id)}`, { headers: headers() }) } catch (e) { detailError.value = e.message }
}

async function loadLogs() {
  if (!selected.value) return
  try {
    const id = selected.value.id
    const data = await apiFetch(`/api/cloud/docker/containers/${encodeURIComponent(id)}/logs?tail=${logTail.value}`, { headers: headers() })
    if (selected.value?.id !== id) return
    const box = logBox.value
    const atEnd = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 40
    logs.value = data
    if (atEnd) nextTick(() => { if (logBox.value) logBox.value.scrollTop = logBox.value.scrollHeight })
  } catch (e) { detailError.value = e.message; follow.value = false }
}

async function loadStats() {
  if (!selected.value || selected.value.state !== 'running') return
  try { stats.value = await apiFetch(`/api/cloud/docker/containers/${encodeURIComponent(selected.value.id)}/stats`, { headers: headers() }) } catch (e) { detailError.value = e.message; stopTimer() }
}

function openTab(tab) {
  detailTab.value = tab
  detailError.value = ''
  stopTimer()
  if (tab === 'config') loadDetail()
  if (tab === 'logs') { logs.value = null; loadLogs(); if (follow.value) timer = setInterval(loadLogs, FOLLOW_MS) }
  if (tab === 'stats') { stats.value = null; loadStats(); timer = setInterval(loadStats, STATS_MS) }
}

function focus() {
  const wanted = props.focusContainer && inventory.value?.containers.items.find(c => c.name === props.focusContainer || c.id === props.focusContainer)
  if (wanted && selected.value?.id !== wanted.id) select(wanted)
}
watch(() => props.focusContainer, focus)

function select(container) {
  selected.value = container
  openTab(detailTab.value)
}

watch(follow, on => { if (detailTab.value !== 'logs') return; stopTimer(); if (on) timer = setInterval(loadLogs, FOLLOW_MS) })
watch(selected, value => { if (!value) stopTimer() })
watch(() => props.profileId, () => { selected.value = null; inventory.value = null; advisor.value = null; requests.value = []; load(); if (props.activeService === 'advisor') loadAdvisor(); if (props.activeService === 'requests') loadRequests() })
// New requests arrive through the shared poll.
watch(() => shared.state.pending.map(plan => plan.id).join(), () => { if (props.activeService === 'requests') loadRequests() })
watch(() => props.activeService, service => {
  filter.value = ''
  if (service === 'advisor' && advisorFor !== props.profileId) loadAdvisor()
  if (service === 'requests') loadRequests()
  nextTick(() => createIcons({ icons }))
})
onMounted(() => { load(); if (props.activeService === 'advisor') loadAdvisor(); if (props.activeService === 'requests') loadRequests() })
defineExpose({ openRequest })
onBeforeUnmount(stopTimer)
</script>

<style scoped>
.docker-view { padding: 16px; display: grid; gap: 12px; align-content: start; overflow: auto; }
.dk-toolbar { display: flex; align-items: center; gap: 12px; }
.dk-toolbar h2 { margin: 0; font-size: 16px; display: inline-flex; align-items: center; gap: 8px; margin-right: auto; }
.dk-toolbar h2 small { font-weight: 400; color: var(--text-dim); font-size: 12px; }
.dk-filter { max-width: 220px; }
.dk-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.dk-card { background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; display: grid; gap: 2px; }
.dk-card span, .dk-card small { color: var(--text-dim); font-size: 12px; }
.dk-card strong { font-size: 20px; }
.dk-card.warn { border-color: var(--yellow); }
.dk-host { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 8px; margin: 0; }
.dk-host dt, .dk-config dt { color: var(--text-dim); font-size: 12px; }
.dk-host dd, .dk-config dd { margin: 0; }
.dk-unavailable { margin: 0; color: var(--yellow); font-size: 13px; }
.dk-hint { font-size: 12px; margin: 0; }
.dk-row { cursor: pointer; }
.dk-row.selected { background: var(--surface-raised); }
.dk-state.running { color: var(--green); }
.dk-state.exited, .dk-state.dead { color: var(--red); }
.dk-state.paused, .dk-state.restarting, .dk-warn { color: var(--yellow); }
.dk-detail { border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: grid; gap: 10px; background: var(--bg-panel); }
.dk-detail header { display: flex; align-items: center; gap: 10px; }
.dk-tabs { display: flex; gap: 6px; margin-left: auto; }
.dk-config dl { display: grid; grid-template-columns: repeat(auto-fill, minmax(220px, 1fr)); gap: 8px; margin: 0; }
.dk-config h4 { margin: 8px 0 2px; font-size: 13px; }
.dk-config p { margin: 0; }
.dk-env td:first-child { width: 35%; }
.dk-logs-bar { display: flex; gap: 12px; align-items: center; margin-bottom: 6px; }
.dk-logs { margin: 0; max-height: 420px; overflow: auto; font-size: 12px; line-height: 1.45; background: var(--bg); border: 1px solid var(--border); border-radius: 6px; padding: 8px; white-space: pre-wrap; word-break: break-word; }
.dk-line.stderr { color: var(--yellow); }
.alert-error { display: grid; gap: 4px; }
.dk-cleanup-bar, .dk-requests-bar { display: flex; gap: 12px; align-items: center; }
.dk-container-actions { display: flex; gap: 6px; }
.dk-status-applied { color: var(--green); }
.dk-status-partial, .dk-status-pending { color: var(--yellow); }
.dk-status-failed, .dk-status-rejected { color: var(--red); }
</style>
