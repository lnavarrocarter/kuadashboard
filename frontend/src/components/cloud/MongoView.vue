<template>
  <div class="mongo-view" data-test="mongo-view">
    <div class="mg-toolbar">
      <h2>
        <i data-lucide="leaf"></i>
        {{ t(`databases.mongo.flavor.${overview?.server?.flavor || 'mongodb'}`) }}
        <small v-if="overview?.server" data-test="mongo-server">{{ serverLine }}</small>
      </h2>
      <span v-if="readAt" class="text-dim mono-xs">{{ t('mysql.readAt', { when: new Date(readAt).toLocaleTimeString() }) }}</span>
      <button class="btn sm" type="button" :disabled="loading" data-test="mongo-refresh" @click="refresh">
        <i data-lucide="refresh-cw"></i> {{ loading ? t('common.loading') : t('mysql.refresh') }}
      </button>
    </div>

    <div v-if="error" class="alert-error" role="alert" data-test="mongo-error">
      <strong>{{ t(`mysql.error.${errorCode}`) }}</strong>
      <span>{{ error }}</span>
    </div>

    <DatabaseOverviewTabs :active="activeService" @select="emit('navigate', $event)" />

    <!-- Overview -->
    <div v-show="activeService === 'overview'" class="tab-panel" data-test="mongo-overview">
      <template v-if="overview">
        <p v-if="overview.statusAvailable === false" class="mg-unavailable" data-test="mongo-status-forbidden">{{ t('databases.mongo.statusForbidden') }}</p>
        <div class="mg-cards">
          <div class="mg-card" :class="{ warn: connectionShare >= 0.8 }" data-test="mongo-card-connections">
            <span>{{ t('databases.mongo.connections') }}</span>
            <strong>{{ overview.connections?.current ?? '—' }}</strong>
            <small v-if="overview.connections?.available != null">{{ t('databases.mongo.available', { count: overview.connections.available.toLocaleString() }) }}</small>
          </div>
          <div class="mg-card" data-test="mongo-card-memory"><span>{{ t('databases.mongo.resident') }}</span><strong>{{ bytes(overview.memory?.residentBytes) }}</strong></div>
          <div class="mg-card" :class="{ warn: dirtyShare >= 0.2 }" data-test="mongo-card-cache">
            <span>{{ t('databases.mongo.cache') }}</span>
            <strong>{{ bytes(overview.cache?.usedBytes) }}</strong>
            <small v-if="overview.cache?.maxBytes">{{ t('databases.mongo.ofCache', { max: bytes(overview.cache.maxBytes), dirty: Math.round(dirtyShare * 100) }) }}</small>
          </div>
          <div class="mg-card" data-test="mongo-card-size"><span>{{ t('databases.mongo.dataSize') }}</span><strong>{{ bytes(overview.totalSizeBytes) }}</strong><small>{{ t('databases.mongo.databaseCount', { count: userDatabases.length }) }}</small></div>
          <div class="mg-card" :class="{ warn: queued >= 10 }" data-test="mongo-card-queue"><span>{{ t('databases.mongo.queue') }}</span><strong>{{ overview.queue ? queued : '—' }}</strong></div>
          <div class="mg-card"><span>{{ t('mysql.health.uptime') }}</span><strong>{{ duration(overview.server.uptimeSeconds) }}</strong></div>
        </div>

        <template v-if="overview.opcounters">
          <h4>{{ t('databases.mongo.operations') }}</h4>
          <div class="mg-counters" data-test="mongo-opcounters">
            <span v-for="(count, name) in overview.opcounters" :key="name"><small class="text-dim">{{ name }}</small> {{ count === null ? '—' : count.toLocaleString() }}</span>
          </div>
        </template>

        <template v-if="overview.replication">
          <h4>{{ t('databases.mongo.replicaSetOf', { name: overview.replication.setName || '' }) }}</h4>
          <p v-if="!overview.replication.available" class="mg-unavailable">{{ t('databases.mongo.forbidden', { section: 'replSetGetStatus' }) }}</p>
          <table v-else class="cloud-table" data-test="mongo-members">
            <thead><tr><th>{{ t('databases.mongo.member') }}</th><th>{{ t('databases.mongo.state') }}</th><th>{{ t('databases.mongo.lag') }}</th></tr></thead>
            <tbody>
              <tr v-for="member in overview.replication.members" :key="member.name" :class="{ 'mg-bad': member.health === 0 }">
                <td class="mono-xs">{{ member.name }}<small v-if="member.self" class="text-dim"> · {{ t('databases.mongo.self') }}</small></td>
                <td>{{ member.state || '—' }}</td>
                <td :class="{ 'mg-warn': member.lagSeconds >= 60 }">{{ member.lagSeconds == null ? '—' : `${member.lagSeconds} s` }}</td>
              </tr>
            </tbody>
          </table>
        </template>

        <h4>{{ t('databases.mongo.databases') }}</h4>
        <p v-if="overview.databasesReason" class="mg-unavailable">{{ t('databases.mongo.forbidden', { section: 'listDatabases' }) }}</p>
        <table class="cloud-table" data-test="mongo-databases">
          <thead><tr><th>{{ t('databases.mongo.database') }}</th><th>{{ t('databases.mongo.size') }}</th><th></th></tr></thead>
          <tbody>
            <tr v-for="db in overview.databases" :key="db.name">
              <td class="mono-xs">{{ db.name }}<small v-if="db.system" class="text-dim"> · {{ t('databases.mongo.system') }}</small></td>
              <td>{{ bytes(db.sizeOnDisk) }}</td>
              <td><button class="btn sm" type="button" :data-test="`mongo-browse-${db.name}`" @click="browse(db.name)">{{ t('databases.mongo.browse') }}</button></td>
            </tr>
            <tr v-if="!overview.databases.length"><td colspan="3" class="text-dim">{{ t('databases.mongo.noDatabases') }}</td></tr>
          </tbody>
        </table>
      </template>

      <section v-if="policy" class="mg-policy" data-test="mongo-policy">
        <h3>{{ t('mysql.policy.title') }}</h3>
        <div class="mg-levels" role="radiogroup" :aria-label="t('mysql.policy.title')">
          <label v-for="level in LEVELS" :key="level" :class="['mg-level', { active: policy.level === level, later: level > MAX_LEVEL }]" :data-test="`mongo-level-${level}`">
            <input type="radio" name="mongo-ai-level" :value="level" :checked="policy.level === level" :disabled="savingLevel || level > MAX_LEVEL" @change="setLevel(level)" />
            <strong>{{ level }} · {{ t(`databases.mongo.level.${level}`) }} <span v-if="level > MAX_LEVEL" class="mg-later">{{ t('databases.connect.soonShort') }}</span></strong>
            <small>{{ t(`databases.mongo.levelHint.${level}`) }}</small>
          </label>
        </div>
        <p v-if="policy.level === 3 && overview && !overview.hasWriter" class="text-dim mg-hint" data-test="mongo-no-writer">{{ t('databases.mongo.writerNeeded') }}</p>
        <p v-if="levelError" class="alert-error" role="alert">{{ levelError }}</p>
      </section>
      <details class="mg-grant">
        <summary>{{ t('databases.mongo.userTitle') }}</summary>
        <p class="text-dim">{{ t('databases.mongo.userHintLong') }}</p>
        <pre class="mono-xs" data-test="mongo-create-user">{{ CREATE_USER }}</pre>
        <p class="text-dim">{{ t('databases.mongo.profilerHint') }}</p>
        <pre class="mono-xs">{{ PROFILER }}</pre>
      </details>
    </div>

    <!-- Collections of one database: counts, sizes, indexes and the sampled field types, never values -->
    <div v-show="activeService === 'collections'" class="tab-panel" data-test="mongo-collections">
      <div class="mg-pick">
        <label class="field-label">
          <span>{{ t('databases.mongo.database') }}</span>
          <select v-model="database" class="ctrl-select" data-test="mongo-database-select" @change="loadDatabase()">
            <option value="" disabled>{{ t('databases.mongo.pickDatabase') }}</option>
            <option v-for="db in overview?.databases || []" :key="db.name" :value="db.name">{{ db.name }}</option>
          </select>
        </label>
        <span v-if="detailLoading" class="text-dim">{{ t('common.loading') }}</span>
      </div>
      <p v-if="detailError" class="alert-error" role="alert" data-test="mongo-database-error">{{ detailError }}</p>
      <template v-if="detail">
        <p v-if="detail.truncated" class="text-dim mg-hint">{{ t('databases.mongo.truncated', { shown: detail.collections.length, total: detail.totalCollections }) }}</p>
        <table class="cloud-table" data-test="mongo-collection-list">
          <thead><tr><th>{{ t('databases.mongo.collection') }}</th><th>{{ t('databases.mongo.documents') }}</th><th>{{ t('databases.mongo.size') }}</th><th>{{ t('databases.mongo.indexes') }}</th><th>{{ t('databases.mongo.indexSize') }}</th></tr></thead>
          <tbody>
            <tr v-for="item in detail.collections" :key="item.name" :class="['mg-row', { selected: selected === item.name }]" :data-test="`mongo-collection-${item.name}`" @click="selected = selected === item.name ? '' : item.name">
              <td class="mono-xs">{{ item.name }}<small v-if="item.type !== 'collection'" class="text-dim"> · {{ item.type }}<template v-if="item.viewOn"> → {{ item.viewOn }}</template></small><small v-if="item.capped" class="text-dim"> · capped</small></td>
              <td>{{ item.count == null ? '—' : item.count.toLocaleString() }}</td>
              <td>{{ bytes(item.sizeBytes) }}</td>
              <td>{{ item.indexes ? item.indexes.length : '—' }}</td>
              <td>{{ bytes(item.indexBytes) }}</td>
            </tr>
            <tr v-if="!detail.collections.length"><td colspan="5" class="text-dim">{{ t('databases.mongo.noCollections') }}</td></tr>
          </tbody>
        </table>

        <section v-if="current" class="mg-detail" data-test="mongo-collection-detail">
          <h4>{{ detail.database }}.{{ current.name }}</h4>
          <h5>{{ t('databases.mongo.indexes') }}</h5>
          <p v-if="current.indexUsage === 'unavailable'" class="text-dim mg-hint">{{ t('databases.mongo.noIndexUsage') }}</p>
          <table class="cloud-table" data-test="mongo-indexes">
            <thead><tr><th>{{ t('databases.mongo.index') }}</th><th>{{ t('databases.mongo.keys') }}</th><th>{{ t('databases.mongo.options') }}</th><th>{{ t('databases.mongo.uses') }}</th></tr></thead>
            <tbody>
              <tr v-for="index in current.indexes || []" :key="index.name">
                <td class="mono-xs">{{ index.name }}</td>
                <td class="mono-xs">{{ index.keys.map(key => `${key.field}: ${key.kind}`).join(', ') }}</td>
                <td>{{ indexOptions(index) }}</td>
                <td :class="{ 'mg-warn': index.ops === 0 && index.name !== '_id_' }">{{ index.ops == null ? '—' : index.ops.toLocaleString() }}<small v-if="index.since" class="text-dim"> · {{ t('databases.mongo.since', { when: new Date(index.since).toLocaleDateString() }) }}</small></td>
              </tr>
            </tbody>
          </table>
          <h5>{{ t('databases.mongo.structure') }}</h5>
          <p v-if="!current.structure" class="text-dim mg-hint">{{ t('databases.mongo.notSampled') }}</p>
          <p v-else-if="current.structure.reason" class="mg-unavailable">{{ t('databases.mongo.forbidden', { section: '$sample' }) }}</p>
          <template v-else>
            <p class="text-dim mg-hint">{{ t('databases.mongo.structureHint', { count: current.structure.sampled }) }}</p>
            <table class="cloud-table" data-test="mongo-structure">
              <thead><tr><th>{{ t('databases.mongo.field') }}</th><th>{{ t('databases.mongo.types') }}</th><th>{{ t('databases.mongo.present') }}</th></tr></thead>
              <tbody>
                <tr v-for="field in current.structure.fields" :key="field.path">
                  <td class="mono-xs" :style="{ paddingLeft: `${8 + depthOf(field.path) * 14}px` }">{{ leafOf(field.path) }}</td>
                  <td class="mono-xs">{{ typesOf(field) }}</td>
                  <td :class="{ 'text-dim': field.share < 1 }">{{ Math.round(field.share * 100) }} %</td>
                </tr>
              </tbody>
            </table>
          </template>
        </section>
      </template>
      <p v-else-if="!database" class="text-dim">{{ t('databases.mongo.pickDatabase') }}</p>
    </div>

    <!-- Health -->
    <div v-show="activeService === 'health'" class="tab-panel" data-test="mongo-health">
      <p v-if="healthError" class="alert-error" role="alert">{{ healthError }}</p>
      <template v-if="health">
        <div v-if="health.status" class="mg-cards">
          <div class="mg-card"><span>{{ t('databases.mongo.latency.reads') }}</span><strong>{{ usLabel(health.status.latencyUs?.reads) }}</strong></div>
          <div class="mg-card"><span>{{ t('databases.mongo.latency.writes') }}</span><strong>{{ usLabel(health.status.latencyUs?.writes) }}</strong></div>
          <div class="mg-card"><span>{{ t('databases.mongo.latency.commands') }}</span><strong>{{ usLabel(health.status.latencyUs?.commands) }}</strong></div>
          <div class="mg-card"><span>{{ t('databases.mongo.connections') }}</span><strong>{{ health.status.connections ?? '—' }}</strong></div>
        </div>

        <h4>{{ t('databases.mongo.currentOps') }}</h4>
        <p v-if="!health.operations.available" class="mg-unavailable">{{ t('databases.mongo.forbidden', { section: '$currentOp' }) }}</p>
        <template v-else>
          <p class="text-dim mg-hint" data-test="mongo-ops-summary">{{ t('databases.mongo.opsSummary', { total: health.operations.total, waiting: health.operations.waitingForLock, scans: health.operations.collscans }) }}</p>
          <table v-if="health.operations.longest.length" class="cloud-table" data-test="mongo-ops">
            <thead><tr><th>{{ t('databases.mongo.op') }}</th><th>{{ t('databases.mongo.namespace') }}</th><th>{{ t('databases.mongo.seconds') }}</th><th>{{ t('databases.mongo.plan') }}</th><th>{{ t('databases.mongo.app') }}</th></tr></thead>
            <tbody>
              <tr v-for="(op, index) in health.operations.longest" :key="index">
                <td>{{ op.op }}<small v-if="op.waitingForLock" class="mg-warn"> · {{ t('databases.mongo.waiting') }}</small></td><td class="mono-xs">{{ op.ns || '—' }}</td>
                <td :class="{ 'mg-warn': op.seconds >= 60 }">{{ op.seconds }}</td><td class="mono-xs">{{ op.planSummary || '—' }}</td><td class="mono-xs">{{ op.appName || '—' }}</td>
              </tr>
            </tbody>
          </table>
        </template>
        <p class="text-dim mg-hint">{{ t('databases.mongo.opsHint') }}</p>

        <h4>{{ t('databases.mongo.profiler') }}</h4>
        <p v-if="!health.profiler.available" class="mg-unavailable">{{ t('databases.mongo.forbidden', { section: 'profile' }) }}</p>
        <template v-else>
          <p class="text-dim mg-hint" data-test="mongo-profiler-levels">{{ profilerLevels }}</p>
          <table v-if="health.profiler.entries.length" class="cloud-table" data-test="mongo-profiler">
            <thead><tr><th>{{ t('databases.redis.when') }}</th><th>{{ t('databases.mongo.namespace') }}</th><th>{{ t('databases.mongo.op') }}</th><th>{{ t('databases.mongo.millis') }}</th><th>{{ t('databases.mongo.plan') }}</th><th>{{ t('databases.mongo.examined') }}</th><th>{{ t('databases.mongo.filterFields') }}</th></tr></thead>
            <tbody>
              <tr v-for="(entry, index) in health.profiler.entries.slice(0, 100)" :key="index">
                <td class="mono-xs">{{ entry.at ? new Date(entry.at).toLocaleString() : '—' }}</td><td class="mono-xs">{{ entry.ns || '—' }}</td><td>{{ entry.op }}</td>
                <td>{{ entry.millis ?? '—' }}</td><td :class="['mono-xs', { 'mg-warn': /COLLSCAN/.test(entry.planSummary || '') }]">{{ entry.planSummary || '—' }}</td>
                <td>{{ entry.docsExamined == null ? '—' : `${entry.docsExamined.toLocaleString()} → ${(entry.returned ?? 0).toLocaleString()}` }}</td>
                <td class="mono-xs">{{ entry.filterFields.join(', ') || '—' }}</td>
              </tr>
            </tbody>
          </table>
          <p v-else class="empty-row">{{ t('databases.mongo.profilerEmpty') }}</p>
        </template>
        <p class="text-dim mg-hint">{{ t('databases.mongo.profilerHint') }}</p>
        <pre class="mono-xs">{{ PROFILER }}</pre>
      </template>
    </div>

    <div v-if="activeService === 'advisor'" class="tab-panel" data-test="mongo-advisor">
      <MysqlAdvisor :profile-id="profileId" engine="mongo" />
    </div>

    <!-- Requests (#548, level 3): insertOne, updateOne and deleteOne agents asked for, approved in the desktop app -->
    <div v-if="activeService === 'changes'" class="tab-panel" data-test="mongo-changes">
      <MysqlChanges :profile-id="profileId" />
    </div>
  </div>
</template>

<script setup>
// The view of a MongoDB, Atlas or DocumentDB connection (#548, epic #552): the overview, the
// collections of a database with their indexes and sampled field types, health and the advisor.
// Nothing here reads a document's values; agents read them at level 2 and request changes at level 3,
// which the person approves under Requests.
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { useEnvStore } from '../../stores/useEnvStore'
import MysqlAdvisor from './MysqlAdvisor.vue'
import DatabaseOverviewTabs from './DatabaseOverviewTabs.vue'
import MysqlChanges from './MysqlChanges.vue'

const props = defineProps({
  profileId: { type: String, required: true },
  activeService: { type: String, default: 'overview' },
  // What the workspace opens it on (#560): a database and collection, a table or a Redis database.
  focus: { type: Object, default: null },
})
const emit = defineEmits(['navigate'])

const { t } = useI18n()
const { apiFetch } = useApi()
const envStore = useEnvStore()

const LEVELS = [0, 1, 2, 3]
// Every level: documents at level 2, approved changes at level 3 (#548).
const MAX_LEVEL = 3
const CREATE_USER = "db.getSiblingDB('admin').createUser({ user: 'kua_ro', pwd: passwordPrompt(), roles: ['clusterMonitor', 'readAnyDatabase'] })"
const PROFILER = "db.getSiblingDB('shop').setProfilingLevel(1, { slowms: 100 })"

const overview = ref(null)
const health = ref(null)
const policy = ref(null)
const loading = ref(false)
const error = ref('')
const errorCode = ref('unreachable')
const healthError = ref('')
const savingLevel = ref(false)
const levelError = ref('')
const database = ref('')
const detail = ref(null)
const detailLoading = ref(false)
const detailError = ref('')
const selected = ref('')
let sequence = 0
let detailSequence = 0

const headers = () => ({ headers: { 'X-Profile-Id': props.profileId } })
const readAt = computed(() => (props.activeService === 'health' ? health.value?.readAt : props.activeService === 'collections' ? detail.value?.readAt : overview.value?.readAt) || '')
const connectionShare = computed(() => {
  const connections = overview.value?.connections
  return connections?.current != null && connections?.available != null ? connections.current / Math.max(1, connections.current + connections.available) : 0
})
const dirtyShare = computed(() => (overview.value?.cache?.maxBytes ? (overview.value.cache.dirtyBytes || 0) / overview.value.cache.maxBytes : 0))
const queued = computed(() => (overview.value?.queue ? (overview.value.queue.readers || 0) + (overview.value.queue.writers || 0) : 0))
const userDatabases = computed(() => (overview.value?.databases || []).filter(db => !db.system))
const serverLine = computed(() => {
  const server = overview.value?.server
  if (!server) return ''
  const topology = [t(`databases.mongo.topology.${server.topology}`), server.setName].filter(Boolean).join(' ')
  return [server.version, topology, server.role].filter(Boolean).join(' · ')
})
const current = computed(() => detail.value?.collections.find(item => item.name === selected.value) || null)
const profilerLevels = computed(() => {
  const databases = health.value?.profiler?.databases || []
  if (!databases.length) return t('databases.mongo.profilerNone')
  return databases.map(db => `${db.name}: ${db.level == null ? '—' : t(`databases.mongo.profilerLevel.${db.level}`)}${db.level > 0 && db.slowMs != null ? ` (${db.slowMs} ms)` : ''}`).join(' · ')
})

function bytes(value) {
  if (value === null || value === undefined) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let size = Number(value)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
}
const usLabel = value => (value == null ? '—' : value >= 1000000 ? `${(value / 1000000).toFixed(2)} s` : value >= 1000 ? `${(value / 1000).toFixed(1)} ms` : `${value} µs`)
function duration(seconds) {
  if (!seconds) return '—'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  return days ? `${days} d ${hours} h` : `${hours} h ${Math.floor((seconds % 3600) / 60)} min`
}
const depthOf = path => path.split('.').length - 1
const leafOf = path => path.split('.').pop()
function typesOf(field) {
  const types = Object.entries(field.types).sort((a, b) => b[1] - a[1]).map(([type]) => (type === 'array' && field.arrayOf?.length ? `array<${field.arrayOf.join(' | ')}>` : type))
  return types.join(' | ')
}
function indexOptions(index) {
  return [
    index.unique ? 'unique' : null, index.sparse ? 'sparse' : null, index.hidden ? 'hidden' : null,
    index.partialFields ? `partial (${index.partialFields.join(', ')})` : null,
    index.ttlSeconds !== undefined ? `TTL ${index.ttlSeconds} s` : null,
  ].filter(Boolean).join(' · ') || '—'
}

async function loadOverview(refresh = false) {
  const now = ++sequence
  loading.value = true
  error.value = ''
  try {
    const result = await apiFetch(`/api/cloud/mysql/overview${refresh ? '?refresh=1' : ''}`, headers())
    if (now !== sequence) return
    overview.value = result
    policy.value = result.policy || null
  } catch (e) {
    if (now !== sequence) return
    overview.value = null
    error.value = e.message
    errorCode.value = e.details?.code || 'unreachable'
  } finally {
    if (now === sequence) loading.value = false
    nextTick(() => createIcons({ icons }))
  }
}

async function loadHealth(refresh = false) {
  healthError.value = ''
  const now = sequence
  try {
    const result = await apiFetch(`/api/cloud/mysql/health${refresh ? '?refresh=1' : ''}`, headers())
    if (now === sequence) health.value = result
  } catch (e) { if (now === sequence) healthError.value = e.message }
}

async function loadDatabase(refresh = false) {
  if (!database.value) return
  const now = ++detailSequence
  detailLoading.value = true
  detailError.value = ''
  if (!refresh) { detail.value = null; selected.value = '' }
  try {
    const result = await apiFetch(`/api/cloud/mysql/schemas/${encodeURIComponent(database.value)}${refresh ? '?refresh=1' : ''}`, headers())
    if (now === detailSequence) detail.value = result
  } catch (e) {
    if (now === detailSequence) detailError.value = e.message
  } finally {
    if (now === detailSequence) detailLoading.value = false
  }
}

function browse(name) {
  database.value = name
  emit('navigate', 'collections')
  loadDatabase()
}

async function setLevel(level) {
  if (savingLevel.value || level > MAX_LEVEL) return
  savingLevel.value = true
  levelError.value = ''
  try {
    const updated = await envStore.updateProfile(props.profileId, { keys: { MYSQL_AI_LEVEL: String(level) } })
    if (!updated) throw new Error(envStore.error || t('mysql.policy.saveFailed'))
    policy.value = (await apiFetch('/api/cloud/mysql/overview', headers())).policy
  } catch (e) {
    levelError.value = e.message
  } finally {
    savingLevel.value = false
  }
}

function refresh() {
  loadOverview(true)
  if (props.activeService === 'health' || health.value) loadHealth(true)
  if (props.activeService === 'collections' && database.value) loadDatabase(true)
}

function reset() {
  overview.value = null
  health.value = null
  policy.value = null
  database.value = ''
  detail.value = null
  selected.value = ''
  detailSequence += 1
}

// The first user database opens by itself in the collections section.
watch(userDatabases, list => {
  if (props.activeService === 'collections' && !database.value && list.length) { database.value = list[0].name; loadDatabase() }
})
watch(() => props.profileId, () => {
  reset()
  loadOverview()
  if (props.activeService === 'health') loadHealth()
})
watch(() => props.activeService, service => {
  if (service === 'health' && !health.value) loadHealth()
  if (service === 'collections' && !database.value && userDatabases.value.length) { database.value = userDatabases.value[0].name; loadDatabase() }
  nextTick(() => createIcons({ icons }))
})
onMounted(async () => {
  loadOverview()
  if (props.activeService === 'health') loadHealth()
  if (props.focus?.database) {
    database.value = props.focus.database
    await loadDatabase()
    if (props.focus.collection) selected.value = props.focus.collection
  }
})
defineExpose({ load: loadOverview })
</script>

<style scoped>
.mongo-view { padding: 16px; display: grid; gap: 12px; align-content: start; overflow: auto; }
.mongo-view .tab-panel { display: grid; gap: 12px; align-content: start; overflow: visible; }
.mongo-view .tab-panel > h4, .mg-detail h4 { margin: 8px 0 0; font-size: 13px; }
.mg-detail h5 { margin: 4px 0 0; font-size: 12px; color: var(--text-dim); }
.mg-toolbar { display: flex; align-items: center; gap: 12px; }
.mg-toolbar h2 { margin: 0; font-size: 16px; display: inline-flex; align-items: center; gap: 8px; margin-right: auto; }
.mg-toolbar h2 small { font-weight: 400; color: var(--text-dim); font-size: 12px; }
.mg-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.mg-card { background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; display: grid; gap: 2px; }
.mg-card span, .mg-card small { color: var(--text-dim); font-size: 12px; }
.mg-card strong { font-size: 20px; }
.mg-card.warn { border-color: var(--yellow); }
.mg-counters { display: flex; flex-wrap: wrap; gap: 16px; font-size: 13px; }
.mg-unavailable { margin: 0; color: var(--yellow); font-size: 13px; }
.mg-hint { font-size: 12px; margin: 0; }
.mg-warn { color: var(--yellow); }
.mg-bad td { color: var(--red, #ef4444); }
.mg-policy { border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: grid; gap: 8px; }
.mg-policy h3 { margin: 0; font-size: 14px; }
.mg-levels { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; }
.mg-level { display: grid; gap: 2px; padding: 8px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; font-size: 12px; }
.mg-level.active { border-color: var(--accent); }
.mg-level.later { opacity: 0.6; cursor: not-allowed; }
.mg-level input { justify-self: start; }
.mg-level small { color: var(--text-dim); }
.mg-later { font-size: 10px; padding: 0 4px; border: 1px solid var(--border); border-radius: 4px; }
.mg-grant pre { background: var(--bg-panel); padding: 8px; border-radius: 6px; overflow: auto; white-space: pre-wrap; }
.mg-pick { display: flex; gap: 12px; align-items: flex-end; }
.mg-row { cursor: pointer; }
.mg-row:hover, .mg-row.selected { background: var(--bg-hover, rgba(255, 255, 255, 0.04)); }
.mg-row.selected td:first-child { box-shadow: inset 2px 0 0 var(--accent); }
.mg-detail { display: grid; gap: 8px; border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
</style>
