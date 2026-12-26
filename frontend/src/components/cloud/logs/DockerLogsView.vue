<template>
  <div class="dlv" data-test="docker-logs">
    <header class="dlv-header">
      <div class="dlv-views" role="tablist">
        <button v-for="v in ['containers', 'cache']" :key="v" role="tab" :aria-selected="view === v" :class="['btn', 'sm', { accent: view === v }]" :data-test="`docker-logs-view-${v}`" @click="setView(v)">
          {{ t(`dockerLogs.view_${v}`) }}
          <span v-if="v === 'cache' && cache?.groups?.length" class="dlv-count">{{ cache.groups.length }}</span>
          <span v-if="v === 'cache' && activeScans" class="dlv-count dlv-scanning" :title="t('awsLogs.scan.activeHint', { n: activeScans })">⟳ {{ activeScans }}</span>
        </button>
      </div>
      <p class="text-dim dlv-hint">{{ t('dockerLogs.hint') }}</p>
    </header>
    <p v-if="error" class="activity-notice">{{ error }}</p>

    <LogScansPanel
      v-show="view === 'cache'"
      :profile-id="logProfile"
      :group-names="groupNames"
      :prefill="scanPrefill"
      :groups="cache?.groups || []"
      @changed="loadCache"
      @active="n => { activeScans = n }"
      @active-groups="groups => { scanningGroups = groups }"
      @refresh-changed="loadCache"
    />

    <!-- The host's containers -->
    <template v-if="view === 'containers'">
      <p v-if="loading && !containers.length" class="empty-row">{{ t('common.loading') }}</p>
      <p v-else-if="!visible.length" class="empty-row">{{ t('docker.empty.containers') }}</p>
      <table v-else class="data-table dlv-table" data-test="docker-logs-containers">
        <thead><tr><th>{{ t('docker.col.name') }}</th><th>{{ t('docker.col.image') }}</th><th>{{ t('docker.col.state') }}</th><th></th></tr></thead>
        <tbody>
          <template v-for="c in visible" :key="c.name">
            <tr>
              <td>
                <span class="dlv-name">{{ c.name }}</span>
                <span v-if="c.compose" class="msg-chip">{{ c.compose.project }}/{{ c.compose.service || '—' }}</span>
                <span v-if="c.cached" class="msg-chip ok">{{ t('kubeLogs.cached') }}</span>
              </td>
              <td class="mono-xs">{{ c.image }}</td>
              <td>{{ c.state }}</td>
              <td class="dlv-actions">
                <button v-if="!c.cached" class="btn sm" :disabled="busy === c.name" :data-test="`docker-logs-cache-${c.name}`" @click="enableCache(c)">{{ busy === c.name ? '…' : t('kubeLogs.cache') }}</button>
                <button v-else class="btn sm" @click="openIntelligence(c.name)">{{ t('awsLogs.intel.button') }}</button>
                <button class="btn sm" @click="queryGroup = queryGroup === c.name ? '' : c.name">{{ t('kubeLogs.query') }}</button>
                <button class="btn sm" :title="t('awsLogs.scan.rowHint')" @click="scan(c.name)">{{ t('awsLogs.scan.button') }}</button>
              </td>
            </tr>
            <tr v-if="queryGroup === c.name">
              <td colspan="4">
                <LogsQueryEditor :key="c.name" :group="{ name: c.name, cache: c.cached ? {} : null }" :profile-id="logProfile" @ingested="loadCache" />
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </template>

    <!-- Cached containers with their intelligence -->
    <template v-else>
      <div class="dlv-toolbar">
        <LogCacheBudget @changed="loadCache" />
        <button class="btn sm" :disabled="syncing || !cache?.groups?.length" data-test="docker-logs-sync-all" @click="sync()">{{ syncing ? t('kubeLogs.syncing') : t('kubeLogs.syncAll') }}</button>
      </div>
      <p v-if="!cache?.groups?.length" class="empty-row">{{ t('dockerLogs.noCache') }}</p>
      <table v-else class="data-table dlv-table" data-test="docker-logs-cache">
        <thead>
          <tr><th>{{ t('docker.col.name') }}</th><th>{{ t('kubeLogs.colEvents') }}</th><th>{{ t('kubeLogs.colSize') }}</th><th>{{ t('kubeLogs.colSynced') }}</th><th>{{ t('logRefresh.column') }}</th><th></th></tr>
        </thead>
        <tbody>
          <template v-for="c in cache.groups" :key="c.logGroup">
            <tr>
              <td class="dlv-name">
                {{ c.logGroup }}
                <span v-if="isGone(c.logGroup)" class="msg-chip warn" :title="t('dockerLogs.goneHint')" data-test="docker-logs-gone">{{ t('dockerLogs.gone') }}</span>
              </td>
              <td>{{ formatNumber(c.events || 0) }}</td>
              <td>{{ formatBytes(c.bytes) }}</td>
              <td class="text-dim">{{ c.lastSyncAt ? formatTime(c.lastSyncAt, settings.lang) : '—' }}<span v-if="c.lastSyncStatus === 'error'" class="msg-chip warn" :title="c.lastError">{{ t('kubeLogs.syncError') }}</span></td>
              <td><LogRefreshControl :group="c.logGroup" :profile-id="logProfile" :minutes="c.refreshMinutes" :last-sync-at="c.lastSyncAt" :pages-per-sync="1" @updated="loadCache" /></td>
              <td class="dlv-actions">
                <button class="btn sm" :class="{ accent: openGroup === c.logGroup }" :data-test="`docker-logs-intel-${c.logGroup}`" @click="openIntelligence(c.logGroup)">{{ t('awsLogs.intel.button') }}</button>
                <button class="btn sm" :disabled="syncing" @click="sync(c.logGroup)">{{ t('kubeLogs.sync') }}</button>
                <button class="btn sm" :title="t('awsLogs.scan.rowHint')" @click="scan(c.logGroup)">{{ t('awsLogs.scan.button') }}</button>
                <button class="btn sm" :title="t('kubeLogs.removeHint')" @click="remove(c.logGroup)">{{ t('kubeLogs.remove') }}</button>
              </td>
            </tr>
            <tr v-if="openGroup === c.logGroup">
              <td colspan="6">
                <LogIntelligencePanel :key="c.logGroup" :group="c.logGroup" :profile-id="logProfile" :revision="`${c.events ?? ''}|${c.newest ?? ''}|${c.lastSyncAt ?? ''}`" :scanning="scanningGroups.includes(c.logGroup)" />
              </td>
            </tr>
          </template>
        </tbody>
      </table>
    </template>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, onUpdated, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../../composables/useApi'
import { formatNumber, useI18n } from '../../../composables/useI18n'
import { useToast } from '../../../composables/useToast'
import { settings } from '../../../composables/useSettings'
import { formatBytes, formatTime } from '../../../lib/awsLogs'
import { DOCKER_LOG_API, provideLogApi } from './logApi'
import LogIntelligencePanel from './LogIntelligencePanel.vue'
import LogScansPanel from './LogScansPanel.vue'
import LogsQueryEditor from './LogsQueryEditor.vue'
import LogRefreshControl from './LogRefreshControl.vue'
import LogCacheBudget from './LogCacheBudget.vue'

// Container logs of a Docker host in log intelligence (#197): the shared panels (intelligence,
// scans, queries) talk to /api/cloud/docker/logs with the cache profile "docker:<host>".
provideLogApi(DOCKER_LOG_API)

const props = defineProps({
  profileId: { type: String, default: '' },
  filter: { type: String, default: '' },
})

const { t } = useI18n()
const { apiFetch } = useApi()
const { toast } = useToast()

const view = ref('containers')
const containers = ref([])
const containersLoaded = ref(false)
const cache = ref(null)
const loading = ref(false)
const syncing = ref(false)
const busy = ref('')
const error = ref('')
const openGroup = ref('')
const queryGroup = ref('')
const scanPrefill = ref(null)
const activeScans = ref(0)
const scanningGroups = ref([])

const logProfile = computed(() => `docker:${props.profileId}`)
const headers = (json = false) => ({ 'X-Profile-Id': logProfile.value, ...(json ? { 'Content-Type': 'application/json' } : {}) })
const visible = computed(() => containers.value.filter(c => !props.filter || `${c.name} ${c.image} ${c.compose?.project || ''}`.toLowerCase().includes(props.filter.toLowerCase())))
const groupNames = computed(() => [...new Set([...(cache.value?.groups || []).map(g => g.logGroup), ...containers.value.map(c => c.name)])])
// A cached container the host no longer has: its cache is history, not current logs.
const isGone = name => containersLoaded.value && !containers.value.some(c => c.name === name)

async function loadContainers() {
  if (!props.profileId) return
  loading.value = true
  error.value = ''
  try {
    containers.value = (await apiFetch('/api/cloud/docker/logs/containers', { headers: headers() })).containers || []
    containersLoaded.value = true
  } catch (err) { error.value = err.message; containersLoaded.value = false } finally { loading.value = false }
}

async function loadCache() {
  if (!props.profileId) return
  try {
    cache.value = await apiFetch('/api/cloud/docker/logs/log-cache', { headers: headers() })
    const cached = new Set(cache.value.groups.map(g => g.logGroup))
    containers.value = containers.value.map(c => ({ ...c, cached: cached.has(c.name) }))
  } catch (err) { error.value = err.message }
}

function refresh() { loadContainers(); loadCache() }

function setView(next) {
  view.value = next
  if (next === 'cache') loadCache()
}

async function enableCache(container) {
  busy.value = container.name
  try {
    const result = await apiFetch('/api/cloud/docker/logs/log-cache', { method: 'POST', headers: headers(true), body: JSON.stringify({ group: container.name, historyHours: 24 }) })
    toast(t('kubeLogs.cachedToast', { name: container.name, n: result.inserted ?? 0 }), 'success')
    await loadCache()
  } catch (err) { toast(err.message, 'error') } finally { busy.value = '' }
}

async function sync(group = null) {
  syncing.value = true
  try {
    const result = await apiFetch('/api/cloud/docker/logs/log-cache/sync', { method: 'POST', headers: headers(true), body: JSON.stringify(group ? { group } : {}) })
    const inserted = (result.results || []).reduce((sum, r) => sum + (r.inserted || 0), 0)
    toast(t('kubeLogs.syncedToast', { n: inserted }), 'success')
    cache.value = result
  } catch (err) { toast(err.message, 'error') } finally { syncing.value = false }
}

async function remove(group) {
  try {
    cache.value = await apiFetch(`/api/cloud/docker/logs/log-cache?group=${encodeURIComponent(group)}`, { method: 'DELETE', headers: headers() })
    if (openGroup.value === group) openGroup.value = ''
    await loadCache()
  } catch (err) { toast(err.message, 'error') }
}

function openIntelligence(group) {
  view.value = 'cache'
  openGroup.value = openGroup.value === group ? '' : group
  loadCache()
}

function scan(group) {
  view.value = 'cache'
  scanPrefill.value = { group, at: Date.now() }
}

watch(() => props.profileId, () => { openGroup.value = ''; queryGroup.value = ''; containers.value = []; cache.value = null; refresh() })

const refreshIcons = () => nextTick(() => createIcons({ icons }))
onMounted(() => { refresh(); refreshIcons() })
onUpdated(refreshIcons)
</script>

<style scoped>
.dlv { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
.dlv-header { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.dlv-views { display: flex; gap: 4px; }
.dlv-count { margin-left: 6px; font-size: 10px; opacity: .8; }
.dlv-scanning { color: var(--accent); opacity: 1; }
.dlv-hint { margin: 0; font-size: 12px; flex: 1 1 300px; }
.dlv-toolbar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dlv-table { width: 100%; }
.dlv-table td { vertical-align: top; white-space: normal; }
.dlv-name { font-family: monospace; font-size: 12px; overflow-wrap: anywhere; }
.dlv-actions { display: flex; gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
</style>
