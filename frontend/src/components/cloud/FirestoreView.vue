<template>
  <div class="firestore-view" data-test="firestore-view">
    <div class="fs-toolbar">
      <h2>
        <i data-lucide="flame"></i>
        Firestore
        <small v-if="overview?.server" data-test="firestore-server">{{ serverLine }}</small>
      </h2>
      <span v-if="readAt" class="text-dim mono-xs">{{ t('mysql.readAt', { when: new Date(readAt).toLocaleTimeString() }) }}</span>
      <button class="btn sm" type="button" :disabled="loading" data-test="firestore-refresh" @click="refresh">
        <i data-lucide="refresh-cw"></i> {{ loading ? t('common.loading') : t('mysql.refresh') }}
      </button>
    </div>

    <div v-if="error" class="alert-error" role="alert" data-test="firestore-error">
      <strong>{{ t(`mysql.error.${errorCode}`) }}</strong>
      <span>{{ error }}</span>
    </div>

    <DatabaseOverviewTabs :active="activeService" @select="emit('navigate', $event)" />

    <!-- Overview -->
    <div v-show="activeService === 'overview'" class="tab-panel" data-test="firestore-overview">
      <template v-if="overview">
        <div class="fs-cards">
          <div class="fs-card" data-test="firestore-card-collections"><span>{{ t('databases.firestore.collections') }}</span><strong>{{ overview.totals.collections }}</strong><small v-if="overview.collections.truncated">{{ t('databases.dynamo.truncated') }}</small></div>
          <div class="fs-card" data-test="firestore-card-indexes"><span>{{ t('databases.firestore.indexes') }}</span><strong>{{ overview.indexes.available ? overview.totals.indexes : '—' }}</strong></div>
          <div class="fs-card"><span>{{ t('databases.firestore.ttl') }}</span><strong>{{ overview.ttl.available ? overview.totals.ttl : '—' }}</strong></div>
          <template v-if="overview.database.available">
            <div class="fs-card"><span>{{ t('databases.firestore.location') }}</span><strong class="fs-small">{{ overview.database.location || '—' }}</strong><small>{{ t(`databases.firestore.type.${overview.database.type}`) }} · {{ overview.database.edition }}</small></div>
            <div class="fs-card" :class="{ warn: !overview.database.pitr }" data-test="firestore-card-pitr"><span>PITR</span><strong class="fs-small">{{ onOff(overview.database.pitr) }}</strong></div>
            <div class="fs-card" :class="{ warn: !overview.database.deleteProtection }"><span>{{ t('databases.firestore.deleteProtection') }}</span><strong class="fs-small">{{ onOff(overview.database.deleteProtection) }}</strong></div>
          </template>
        </div>
        <p v-if="overview.mode === 'datastore'" class="text-dim fs-hint" data-test="firestore-datastore">{{ t('databases.firestore.datastoreHint') }}</p>
        <p v-if="!overview.database.available" class="fs-warn" data-test="firestore-admin-unavailable">{{ t('mysql.sectionUnavailable', { section: t('databases.firestore.settings'), reason: t(`mysql.error.${overview.database.reason || 'failed'}`) }) }}</p>
        <p class="text-dim fs-hint" data-test="firestore-cost">{{ overview.cached ? t('databases.firestore.costCached') : t('databases.firestore.costLine', { reads: overview.cost?.reads ?? 0, usd: usd(overview.cost?.usd) }) }}</p>
        <button v-if="overview.collections.items.length" class="btn sm" type="button" data-test="firestore-browse" @click="emit('navigate', 'collections')"><i data-lucide="folder-tree"></i> {{ t('databases.firestore.browse') }}</button>
      </template>

      <!-- What AI agents may do (#550). -->
      <section v-if="policy" class="fs-policy" data-test="firestore-policy">
        <h3>{{ t('mysql.policy.title') }}</h3>
        <div class="fs-levels" role="radiogroup" :aria-label="t('mysql.policy.title')">
          <label v-for="level in LEVELS" :key="level" :class="['fs-level', { active: policy.level === level, later: level > MAX_LEVEL }]" :data-test="`firestore-level-${level}`">
            <input type="radio" name="firestore-ai-level" :value="level" :checked="policy.level === level" :disabled="savingLevel || level > MAX_LEVEL" @change="setLevel(level)" />
            <strong>{{ level }} · {{ t(`databases.firestore.level.${level}`) }} <span v-if="level > MAX_LEVEL" class="fs-later">{{ t('databases.connect.soonShort') }}</span></strong>
            <small>{{ t(`databases.firestore.levelHint.${level}`) }}</small>
          </label>
        </div>
        <p v-if="policy.level === 3 && overview && !overview.hasWriter" class="text-dim fs-hint" data-test="firestore-no-writer">{{ t('databases.firestore.writerNeeded') }}</p>
        <p v-if="levelError" class="alert-error" role="alert">{{ levelError }}</p>
      </section>
      <details class="fs-grant">
        <summary>{{ t('databases.firestore.iamTitle') }}</summary>
        <p class="text-dim">{{ t('databases.firestore.iamHint') }}</p>
      </details>
    </div>

    <!-- Collections: the root collections and the indexes and TTL policies of one -->
    <div v-show="activeService === 'collections'" class="tab-panel" data-test="firestore-collections">
      <template v-if="overview">
        <div v-if="!overview.collections.items.length" class="empty-row">{{ t('databases.firestore.noCollections') }}</div>
        <table v-else class="cloud-table" data-test="firestore-collection-list">
          <thead><tr><th>{{ t('databases.firestore.collection') }}</th><th>{{ t('databases.firestore.indexes') }}</th><th>{{ t('databases.firestore.ttl') }}</th></tr></thead>
          <tbody>
            <tr v-for="collection in overview.collections.items" :key="collection.name" :class="['fs-row', { selected: selected === collection.name }]" :data-test="`firestore-collection-${collection.name}`" @click="select(collection.name)">
              <td class="mono-xs">{{ collection.name }}</td>
              <td>{{ overview.indexes.available ? collection.indexes : '—' }}</td>
              <td class="mono-xs">{{ overview.ttl.available ? (collection.ttl.join(', ') || '—') : '—' }}</td>
            </tr>
          </tbody>
        </table>

        <section v-if="selected" class="fs-detail" data-test="firestore-collection-detail">
          <h4>{{ selected }}</h4>
          <p v-if="!overview.indexes.available" class="fs-warn">{{ t('mysql.sectionUnavailable', { section: t('databases.firestore.indexes'), reason: t(`mysql.error.${overview.indexes.reason || 'failed'}`) }) }}</p>
          <div v-else-if="!currentIndexes.length" class="empty-row">{{ t('databases.firestore.noIndexes') }}</div>
          <table v-else class="cloud-table" data-test="firestore-indexes">
            <thead><tr><th>{{ t('databases.firestore.index') }}</th><th>{{ t('databases.firestore.scope') }}</th><th>{{ t('databases.firestore.fields') }}</th><th>{{ t('databases.firestore.state') }}</th></tr></thead>
            <tbody>
              <tr v-for="index in currentIndexes" :key="index.id">
                <td class="mono-xs">{{ index.id }}</td>
                <td>{{ t(`databases.firestore.scopeName.${index.scope}`) }}</td>
                <td class="mono-xs">{{ index.fields.map(field => `${field.field} ${field.kind}`).join(', ') }}</td>
                <td :class="{ 'fs-warn': index.state !== 'ready' }">{{ index.state || '—' }}</td>
              </tr>
            </tbody>
          </table>
          <button class="btn sm" type="button" data-test="firestore-view-data" @click="showData = !showData"><i data-lucide="table"></i> {{ t(showData ? 'databases.documents.hide' : 'databases.documents.show') }}</button>
          <DocumentViewer v-if="showData" :key="selected" :profile-id="profileId" engine="firestore" :mode="overview.mode || ''" :collection="current?.kind || selected" :namespace="current?.namespace || ''" />
          <p v-else class="text-dim fs-hint">{{ t('databases.firestore.noDocumentsHint') }}</p>
        </section>
      </template>
    </div>

    <!-- Health: the database's settings and the indexes that are not ready -->
    <div v-show="activeService === 'health'" class="tab-panel" data-test="firestore-health">
      <p v-if="healthError" class="alert-error" role="alert">{{ healthError }}</p>
      <template v-if="health">
        <div v-if="health.database.available" class="fs-facts" data-test="firestore-settings">
          <span>{{ t('databases.firestore.location') }}: <strong>{{ health.database.location || '—' }}</strong></span>
          <span>{{ t('databases.firestore.concurrency') }}: <strong>{{ health.database.concurrency || '—' }}</strong></span>
          <span>PITR: <strong>{{ onOff(health.database.pitr) }}</strong><template v-if="health.database.versionRetention"> ({{ health.database.versionRetention }})</template></span>
          <span>{{ t('databases.firestore.deleteProtection') }}: <strong>{{ onOff(health.database.deleteProtection) }}</strong></span>
        </div>
        <p v-else class="fs-warn">{{ t('mysql.sectionUnavailable', { section: t('databases.firestore.settings'), reason: t(`mysql.error.${health.database.reason || 'failed'}`) }) }}</p>
        <p v-if="health.indexes.available && !health.indexes.items.length" class="text-dim" data-test="firestore-indexes-ready">{{ t('databases.firestore.indexesReady') }}</p>
        <ul v-else-if="health.indexes.available" data-test="firestore-indexes-pending">
          <li v-for="index in health.indexes.items" :key="index.id" class="mono-xs">{{ index.group }} · {{ index.fields.map(field => field.field).join(', ') }} — <span class="fs-warn">{{ index.state }}</span></li>
        </ul>
      </template>
    </div>

    <div v-if="activeService === 'advisor'" class="tab-panel" data-test="firestore-advisor">
      <MysqlAdvisor :profile-id="profileId" engine="firestore" />
    </div>
  </div>
</template>

<script setup>
// The view of a Firestore connection (#550, epic #552): the database of a GCP profile (or the local
// emulator), its settings, root collections, composite indexes and TTL policies, and the advisor.
// Level 1 only: just the data the person asks to see reads documents. listCollectionIds is billed as one read per page,
// and the overview says what it cost.
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { useEnvStore } from '../../stores/useEnvStore'
import DocumentViewer from './DocumentViewer.vue'
import MysqlAdvisor from './MysqlAdvisor.vue'
import DatabaseOverviewTabs from './DatabaseOverviewTabs.vue'

const props = defineProps({
  profileId: { type: String, required: true },
  activeService: { type: String, default: 'overview' },
  // What the workspace opens it on (#560): a collection.
  focus: { type: Object, default: null },
})
const emit = defineEmits(['navigate'])

const { t } = useI18n()
const { apiFetch } = useApi()
const envStore = useEnvStore()

const LEVELS = [0, 1, 2, 3]
// Documents at level 2 (billed reads); approved writes at level 3 (#550).
const MAX_LEVEL = 3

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
  return [server.project, server.database, server.emulator ? t('databases.firestore.emulator') : null].filter(Boolean).join(' · ')
})
const currentIndexes = computed(() => (overview.value?.indexes?.items || []).filter(index => index.group === (current.value?.kind || selected.value)))
const current = computed(() => overview.value?.collections?.items.find(item => item.name === selected.value) || null)
const onOff = value => (value ? t('databases.dynamo.on') : t('databases.dynamo.off'))
const usd = value => `$${Number(value || 0).toFixed(7).replace(/0+$/, '').replace(/\.$/, '')}`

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
  if (props.focus?.collection) selected.value = props.focus.collection
  loadOverview()
  if (props.activeService === 'health') loadHealth()
})
defineExpose({ load: loadOverview })
</script>

<style scoped>
.firestore-view { padding: 16px; display: grid; gap: 12px; align-content: start; overflow: auto; }
.firestore-view .tab-panel { display: grid; gap: 12px; align-content: start; overflow: visible; }
.firestore-view .tab-panel > .btn { justify-self: start; }
.fs-toolbar { display: flex; align-items: center; gap: 12px; }
.fs-toolbar h2 { margin: 0; font-size: 16px; display: inline-flex; align-items: center; gap: 8px; margin-right: auto; }
.fs-toolbar h2 small { font-weight: 400; color: var(--text-dim); font-size: 12px; }
.fs-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.fs-card { background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; display: grid; gap: 2px; }
.fs-card span, .fs-card small { color: var(--text-dim); font-size: 12px; }
.fs-card strong { font-size: 20px; }
.fs-card strong.fs-small { font-size: 15px; }
.fs-card.warn { border-color: var(--yellow); }
.fs-hint { font-size: 12px; margin: 0; }
.fs-warn { color: var(--yellow); }
.fs-policy { border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: grid; gap: 8px; }
.fs-policy h3 { margin: 0; font-size: 14px; }
.fs-levels { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; }
.fs-level { display: grid; gap: 2px; padding: 8px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; font-size: 12px; }
.fs-level.active { border-color: var(--accent); }
.fs-level.later { opacity: 0.6; cursor: not-allowed; }
.fs-level input { justify-self: start; }
.fs-level small { color: var(--text-dim); }
.fs-later { font-size: 10px; padding: 0 4px; border: 1px solid var(--border); border-radius: 4px; }
.fs-row { cursor: pointer; }
.fs-row:hover, .fs-row.selected { background: var(--bg-hover, rgba(255, 255, 255, 0.04)); }
.fs-row.selected td:first-child { box-shadow: inset 2px 0 0 var(--accent); }
.fs-detail { display: grid; gap: 8px; border: 1px solid var(--border); border-radius: 8px; padding: 12px; }
.fs-detail h4 { margin: 0; font-size: 13px; }
.fs-facts { display: flex; flex-wrap: wrap; gap: 16px; font-size: 13px; }
</style>
