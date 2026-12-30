<template>
  <div class="dynamo-view" data-test="dynamo-view">
    <div class="dy-toolbar">
      <h2>
        <i data-lucide="table"></i>
        DynamoDB
        <small v-if="overview?.server" data-test="dynamo-server">{{ serverLine }}</small>
      </h2>
      <span v-if="readAt" class="text-dim mono-xs">{{ t('mysql.readAt', { when: new Date(readAt).toLocaleTimeString() }) }}</span>
      <button class="btn sm" type="button" :disabled="loading" data-test="dynamo-refresh" @click="refresh">
        <i data-lucide="refresh-cw"></i> {{ loading ? t('common.loading') : t('mysql.refresh') }}
      </button>
    </div>

    <div v-if="error" class="alert-error" role="alert" data-test="dynamo-error">
      <strong>{{ t(`mysql.error.${errorCode}`) }}</strong>
      <span>{{ error }}</span>
    </div>

    <DatabaseOverviewTabs :active="activeService" @select="emit('navigate', $event)" />

    <!-- Overview -->
    <div v-show="activeService === 'overview'" class="tab-panel" data-test="dynamo-overview">
      <template v-if="overview">
        <div class="dy-cards">
          <div class="dy-card" data-test="dynamo-card-tables"><span>{{ t('databases.dynamo.tables') }}</span><strong>{{ overview.totals.tables }}</strong><small v-if="overview.tables.truncated">{{ t('databases.dynamo.truncated') }}</small></div>
          <div class="dy-card" data-test="dynamo-card-items"><span>{{ t('databases.dynamo.items') }}</span><strong>{{ overview.totals.items.toLocaleString() }}</strong></div>
          <div class="dy-card" data-test="dynamo-card-size"><span>{{ t('databases.dynamo.size') }}</span><strong>{{ bytes(overview.totals.sizeBytes) }}</strong></div>
          <div class="dy-card" data-test="dynamo-card-ondemand"><span>{{ t('databases.dynamo.onDemand') }}</span><strong>{{ overview.totals.onDemand }}</strong><small>{{ t('databases.dynamo.provisioned', { count: overview.totals.tables - overview.totals.onDemand - hiddenCount }) }}</small></div>
          <div class="dy-card" :class="{ warn: noPitr > 0 }" data-test="dynamo-card-pitr"><span>{{ t('databases.dynamo.withoutPitr') }}</span><strong>{{ pitrKnown ? noPitr : '—' }}</strong></div>
        </div>
        <p class="text-dim dy-hint">{{ t('databases.dynamo.countsHint') }}</p>
        <button v-if="overview.tables.items.length" class="btn sm" type="button" data-test="dynamo-browse" @click="emit('navigate', 'tables')"><i data-lucide="table"></i> {{ t('databases.dynamo.browse') }}</button>
      </template>

      <!-- What AI agents may do: level 1 for now (#550). -->
      <section v-if="policy" class="dy-policy" data-test="dynamo-policy">
        <h3>{{ t('mysql.policy.title') }}</h3>
        <div class="dy-levels" role="radiogroup" :aria-label="t('mysql.policy.title')">
          <label v-for="level in LEVELS" :key="level" :class="['dy-level', { active: policy.level === level, later: level > MAX_LEVEL }]" :data-test="`dynamo-level-${level}`">
            <input type="radio" name="dynamo-ai-level" :value="level" :checked="policy.level === level" :disabled="savingLevel || level > MAX_LEVEL" @change="setLevel(level)" />
            <strong>{{ level }} · {{ t(`databases.dynamo.level.${level}`) }} <span v-if="level > MAX_LEVEL" class="dy-later">{{ t('databases.connect.soonShort') }}</span></strong>
            <small>{{ t(`databases.dynamo.levelHint.${level}`) }}</small>
          </label>
        </div>
        <p class="text-dim dy-hint">{{ t('databases.dynamo.costHint') }}</p>
        <p v-if="policy.level === 3 && overview && !overview.hasWriter" class="text-dim dy-hint" data-test="dynamo-no-writer">{{ t('databases.dynamo.writerNeeded') }}</p>
        <p v-if="levelError" class="alert-error" role="alert">{{ levelError }}</p>
      </section>
      <details class="dy-grant">
        <summary>{{ t('databases.dynamo.iamTitle') }}</summary>
        <p class="text-dim">{{ t('databases.dynamo.iamHint') }}</p>
        <pre class="mono-xs" data-test="dynamo-iam">{{ IAM_POLICY }}</pre>
      </details>
    </div>

    <!-- Tables: the list and the detail of one -->
    <div v-show="activeService === 'tables'" class="tab-panel" data-test="dynamo-tables">
      <template v-if="overview">
        <div v-if="!overview.tables.items.length" class="empty-row">{{ t('databases.dynamo.noTables') }}</div>
        <table v-else class="cloud-table" data-test="dynamo-table-list">
          <thead><tr><th>{{ t('databases.dynamo.table') }}</th><th>{{ t('databases.dynamo.key') }}</th><th>{{ t('databases.dynamo.capacity') }}</th><th>{{ t('databases.dynamo.items') }}</th><th>{{ t('databases.dynamo.size') }}</th><th>{{ t('databases.dynamo.indexes') }}</th><th>PITR</th><th>TTL</th></tr></thead>
          <tbody>
            <tr v-for="table in overview.tables.items" :key="table.name" :class="['dy-row', { selected: selected === table.name }]" :data-test="`dynamo-table-${table.name}`" @click="select(table.name)">
              <td class="mono-xs">{{ table.name }} <span v-if="table.status && table.status !== 'ACTIVE'" class="dy-warn">· {{ table.status }}</span></td>
              <template v-if="table.available === false"><td colspan="7" class="dy-warn">{{ t(`mysql.error.${table.reason}`) }}</td></template>
              <template v-else>
                <td class="mono-xs">{{ keyText(table) }}</td>
                <td>{{ capacityText(table.capacity) }}</td>
                <td>{{ table.items?.toLocaleString() ?? '—' }}</td>
                <td>{{ bytes(table.sizeBytes) }}</td>
                <td>{{ table.globalIndexes.length + table.localIndexes.length }}</td>
                <td :class="{ 'dy-warn': table.pitr?.available && !table.pitr.enabled }">{{ onOff(table.pitr) }}</td>
                <td>{{ table.ttl?.available ? (table.ttl.enabled ? table.ttl.attribute : t('databases.dynamo.off')) : '—' }}</td>
              </template>
            </tr>
          </tbody>
        </table>

        <section v-if="current" class="dy-detail" data-test="dynamo-table-detail">
          <h4>{{ current.name }}</h4>
          <div class="dy-facts">
            <span>{{ t('databases.dynamo.tableClass') }}: <strong>{{ current.tableClass }}</strong></span>
            <span>{{ t('databases.dynamo.deletionProtection') }}: <strong>{{ current.deletionProtection ? t('databases.dynamo.on') : t('databases.dynamo.off') }}</strong></span>
            <span>{{ t('databases.dynamo.stream') }}: <strong>{{ current.stream || t('databases.dynamo.off') }}</strong></span>
            <span>{{ t('databases.dynamo.encryption') }}: <strong>{{ current.encryption }}</strong></span>
            <span v-if="current.replicas.length">{{ t('databases.dynamo.replicas') }}: <strong>{{ current.replicas.join(', ') }}</strong></span>
            <span v-if="current.createdAt">{{ t('databases.dynamo.created') }}: <strong>{{ new Date(current.createdAt).toLocaleDateString() }}</strong></span>
          </div>
          <h5>{{ t('databases.dynamo.indexes') }}</h5>
          <div v-if="!current.globalIndexes.length && !current.localIndexes.length" class="empty-row">{{ t('databases.dynamo.noIndexes') }}</div>
          <table v-else class="cloud-table" data-test="dynamo-indexes">
            <thead><tr><th>{{ t('databases.dynamo.index') }}</th><th>{{ t('databases.dynamo.kind') }}</th><th>{{ t('databases.dynamo.key') }}</th><th>{{ t('databases.dynamo.projection') }}</th><th>{{ t('databases.dynamo.items') }}</th><th>{{ t('databases.dynamo.size') }}</th></tr></thead>
            <tbody>
              <tr v-for="index in [...current.globalIndexes, ...current.localIndexes]" :key="index.name">
                <td class="mono-xs">{{ index.name }} <span v-if="index.status && index.status !== 'ACTIVE'" class="dy-warn">· {{ index.status }}</span></td>
                <td>{{ t(`databases.dynamo.indexKind.${index.kind}`) }}</td>
                <td class="mono-xs">{{ keyText(index) }}</td>
                <td>{{ index.projection }}<template v-if="index.included"> ({{ index.included.join(', ') }})</template></td>
                <td>{{ index.items?.toLocaleString() ?? '—' }}</td>
                <td>{{ bytes(index.sizeBytes) }}</td>
              </tr>
            </tbody>
          </table>
          <button class="btn sm" type="button" data-test="dynamo-view-data" @click="showData = !showData"><i data-lucide="table"></i> {{ t(showData ? 'databases.documents.hide' : 'databases.documents.show') }}</button>
          <DocumentViewer v-if="showData" :key="current.name" :profile-id="profileId" engine="dynamodb" :collection="current.name" />
          <p v-else class="text-dim dy-hint">{{ t('databases.dynamo.noItemsHint') }}</p>
        </section>
      </template>
    </div>

    <!-- Health: the account's limits in the region -->
    <div v-show="activeService === 'health'" class="tab-panel" data-test="dynamo-health">
      <p v-if="healthError" class="alert-error" role="alert">{{ healthError }}</p>
      <template v-if="health">
        <div v-if="health.limits.available" class="dy-cards" data-test="dynamo-limits">
          <div class="dy-card"><span>{{ t('databases.dynamo.accountRead') }}</span><strong>{{ health.limits.accountRead?.toLocaleString() ?? '—' }}</strong><small>{{ t('databases.dynamo.provisionedNow', { count: provisioned.read.toLocaleString() }) }}</small></div>
          <div class="dy-card"><span>{{ t('databases.dynamo.accountWrite') }}</span><strong>{{ health.limits.accountWrite?.toLocaleString() ?? '—' }}</strong><small>{{ t('databases.dynamo.provisionedNow', { count: provisioned.write.toLocaleString() }) }}</small></div>
          <div class="dy-card"><span>{{ t('databases.dynamo.tableRead') }}</span><strong>{{ health.limits.tableRead?.toLocaleString() ?? '—' }}</strong></div>
          <div class="dy-card"><span>{{ t('databases.dynamo.tableWrite') }}</span><strong>{{ health.limits.tableWrite?.toLocaleString() ?? '—' }}</strong></div>
        </div>
        <p v-else class="dy-warn" data-test="dynamo-limits-unavailable">{{ t('mysql.sectionUnavailable', { section: t('databases.dynamo.limits'), reason: t(`mysql.error.${health.limits.reason || 'failed'}`) }) }}</p>
        <p class="text-dim dy-hint">{{ t('databases.dynamo.healthHint') }}</p>
      </template>
    </div>

    <div v-if="activeService === 'advisor'" class="tab-panel" data-test="dynamo-advisor">
      <MysqlAdvisor :profile-id="profileId" engine="dynamodb" />
    </div>

    <!-- Requests (#550, level 3): putItem, updateItem and deleteItem agents asked for, approved in the desktop app -->
    <div v-if="activeService === 'changes'" class="tab-panel" data-test="dynamo-changes">
      <MysqlChanges :profile-id="profileId" />
    </div>
  </div>
</template>

<script setup>
// The view of a DynamoDB connection (#550, epic #552): the tables of an AWS profile in one region,
// their keys, indexes, capacity and protection, the account's limits and the advisor. Level 1
// only, from calls DynamoDB does not bill: only the data the person asks to see reads items.
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { useEnvStore } from '../../stores/useEnvStore'
import DocumentViewer from './DocumentViewer.vue'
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
// Every level: items at level 2, approved item changes at level 3 (#550).
const MAX_LEVEL = 3
const IAM_POLICY = JSON.stringify({
  Version: '2012-10-17',
  Statement: [{ Effect: 'Allow', Action: ['dynamodb:ListTables', 'dynamodb:DescribeTable', 'dynamodb:DescribeContinuousBackups', 'dynamodb:DescribeTimeToLive', 'dynamodb:DescribeLimits'], Resource: '*' }],
}, null, 2)

const overview = ref(null)
const health = ref(null)
const policy = ref(null)
const loading = ref(false)
const error = ref('')
const errorCode = ref('unreachable')
const healthError = ref('')
const savingLevel = ref(false)
const levelError = ref('')
const selected = ref('')
const showData = ref(false)
let sequence = 0

const headers = () => ({ headers: { 'X-Profile-Id': props.profileId } })
const readAt = computed(() => (props.activeService === 'health' ? health.value?.readAt : overview.value?.readAt) || '')
const serverLine = computed(() => {
  const server = overview.value?.server
  if (!server) return ''
  return [server.region, server.local ? t('databases.dynamo.local') : server.endpoint].filter(Boolean).join(' · ')
})
const described = computed(() => (overview.value?.tables?.items || []).filter(table => table.available !== false))
const hiddenCount = computed(() => (overview.value?.tables?.items || []).length - described.value.length)
const pitrKnown = computed(() => described.value.some(table => table.pitr?.available))
const noPitr = computed(() => described.value.filter(table => table.pitr?.available && !table.pitr.enabled).length)
const current = computed(() => described.value.find(table => table.name === selected.value) || null)
const provisioned = computed(() => described.value.filter(table => table.capacity.mode === 'provisioned').reduce((sum, table) => ({
  read: sum.read + (table.capacity.read || 0) + table.globalIndexes.reduce((more, index) => more + (index.capacity?.read || 0), 0),
  write: sum.write + (table.capacity.write || 0) + table.globalIndexes.reduce((more, index) => more + (index.capacity?.write || 0), 0),
}), { read: 0, write: 0 }))

function bytes(value) {
  if (value === null || value === undefined) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let size = Number(value)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
}
const keyText = item => [item.partition, item.sort].filter(Boolean).map(key => `${key.name} (${key.type || '?'})`).join(' + ') || '—'
const capacityText = capacity => (capacity.mode === 'on-demand' ? t('databases.dynamo.onDemandShort') : t('databases.dynamo.provisionedShort', { read: capacity.read ?? '—', write: capacity.write ?? '—' }))
const onOff = state => (!state?.available ? '—' : state.enabled ? t('databases.dynamo.on') : t('databases.dynamo.off'))

function select(name) {
  selected.value = selected.value === name ? '' : name
  showData.value = false
  nextTick(() => createIcons({ icons }))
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
}

watch(() => props.profileId, () => {
  overview.value = null
  health.value = null
  policy.value = null
  selected.value = ''
  loadOverview()
  if (props.activeService === 'health') loadHealth()
})
watch(() => props.activeService, service => {
  if (service === 'health' && !health.value) loadHealth()
  nextTick(() => createIcons({ icons }))
})
onMounted(() => {
  if (props.focus?.table) selected.value = props.focus.table
  loadOverview()
  if (props.activeService === 'health') loadHealth()
})
defineExpose({ load: loadOverview })
</script>

<style scoped>
.dynamo-view { padding: 16px; display: grid; gap: 12px; align-content: start; overflow: auto; }
.dynamo-view .tab-panel { display: grid; gap: 12px; align-content: start; overflow: visible; }
.dy-toolbar { display: flex; align-items: center; gap: 12px; }
.dy-toolbar h2 { margin: 0; font-size: 16px; display: inline-flex; align-items: center; gap: 8px; margin-right: auto; }
.dy-toolbar h2 small { font-weight: 400; color: var(--text-dim); font-size: 12px; }
.dy-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.dy-card { background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; display: grid; gap: 2px; }
.dy-card span, .dy-card small { color: var(--text-dim); font-size: 12px; }
.dy-card strong { font-size: 20px; }
.dy-card.warn { border-color: var(--yellow); }
.dy-hint { font-size: 12px; margin: 0; }
.dynamo-view .tab-panel > .btn { justify-self: start; }
.dy-warn { color: var(--yellow); }
.dy-policy { border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: grid; gap: 8px; }
.dy-policy h3 { margin: 0; font-size: 14px; }
.dy-levels { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; }
.dy-level { display: grid; gap: 2px; padding: 8px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; font-size: 12px; }
.dy-level.active { border-color: var(--accent); }
.dy-level.later { opacity: 0.6; cursor: not-allowed; }
.dy-level input { justify-self: start; }
.dy-level small { color: var(--text-dim); }
.dy-later { font-size: 10px; padding: 0 4px; border: 1px solid var(--border); border-radius: 4px; }
.dy-grant pre { background: var(--bg-panel); padding: 8px; border-radius: 6px; overflow: auto; white-space: pre-wrap; }
.dy-row { cursor: pointer; }
.dy-row:hover, .dy-row.selected { background: var(--bg-hover, rgba(255, 255, 255, 0.04)); }
.dy-row.selected td:first-child { box-shadow: inset 2px 0 0 var(--accent); }
.dy-detail { display: grid; gap: 8px; border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
.dy-detail h4 { margin: 0; font-size: 13px; }
.dy-detail h5 { margin: 4px 0 0; font-size: 12px; color: var(--text-dim); }
.dy-facts { display: flex; flex-wrap: wrap; gap: 16px; font-size: 13px; }
</style>
