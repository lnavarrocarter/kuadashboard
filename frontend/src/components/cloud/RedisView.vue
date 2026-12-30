<template>
  <div class="redis-view" data-test="redis-view">
    <div class="rd-toolbar">
      <h2>
        <i data-lucide="layers"></i>
        {{ overview?.server?.engine === 'valkey' ? 'Valkey' : t('databases.redis.title') }}
        <small v-if="overview?.server" data-test="redis-server">{{ overview.server.version }} · {{ overview.server.mode }}<template v-if="overview.server.role"> · {{ overview.server.role }}</template><template v-if="overview.server.sentinel"> · {{ t('databases.redis.viaSentinel', { name: overview.server.sentinel }) }}</template><template v-if="overview.server.masters"> · {{ t('databases.redis.clusterOf', { n: overview.server.masters }) }}</template></small>
      </h2>
      <span v-if="readAt" class="text-dim mono-xs">{{ t('mysql.readAt', { when: new Date(readAt).toLocaleTimeString() }) }}</span>
      <button class="btn sm" type="button" :disabled="loading" data-test="redis-refresh" @click="refresh">
        <i data-lucide="refresh-cw"></i> {{ loading ? t('common.loading') : t('mysql.refresh') }}
      </button>
    </div>

    <div v-if="error" class="alert-error" role="alert" data-test="redis-error">
      <strong>{{ t(`mysql.error.${errorCode}`) }}</strong>
      <span>{{ error }}</span>
    </div>

    <DatabaseOverviewTabs :active="activeService" @select="emit('navigate', $event)" />

    <!-- Overview -->
    <div v-show="activeService === 'overview'" class="tab-panel" data-test="redis-overview">
      <template v-if="overview">
        <div class="rd-cards">
          <div class="rd-card" :class="{ warn: memoryShare >= 0.9 }" data-test="redis-card-memory">
            <span>{{ t('databases.redis.memory') }}</span>
            <strong>{{ bytes(overview.memory.usedBytes) }}</strong>
            <small>{{ overview.memory.maxBytes ? t('databases.redis.ofMax', { max: bytes(overview.memory.maxBytes), share: Math.round(memoryShare * 100) }) : t('databases.redis.noMax') }}</small>
          </div>
          <div class="rd-card" data-test="redis-card-keys"><span>{{ t('databases.redis.keys') }}</span><strong>{{ totalKeys.toLocaleString() }}</strong><small>{{ t('databases.redis.withTtl', { count: totalExpires.toLocaleString() }) }}</small></div>
          <div class="rd-card" data-test="redis-card-clients"><span>{{ t('databases.redis.clients') }}</span><strong>{{ overview.clients.connected ?? '—' }}</strong><small v-if="overview.clients.max">{{ t('databases.redis.ofMaxClients', { max: overview.clients.max }) }}</small></div>
          <div class="rd-card" data-test="redis-card-ops"><span>{{ t('databases.redis.ops') }}</span><strong>{{ overview.stats.opsPerSecond ?? '—' }}</strong></div>
          <div class="rd-card" :class="{ warn: overview.stats.hitRate !== null && overview.stats.hitRate < 0.8 }" data-test="redis-card-hits"><span>{{ t('databases.redis.hitRate') }}</span><strong>{{ overview.stats.hitRate === null ? '—' : `${(overview.stats.hitRate * 100).toFixed(1)} %` }}</strong></div>
          <div class="rd-card" :class="{ warn: overview.stats.evictedKeys > 0 }" data-test="redis-card-evicted"><span>{{ t('databases.redis.evicted') }}</span><strong>{{ (overview.stats.evictedKeys ?? 0).toLocaleString() }}</strong><small>{{ overview.memory.policy || '—' }}</small></div>
          <div class="rd-card"><span>{{ t('mysql.health.uptime') }}</span><strong>{{ duration(overview.server.uptimeSeconds) }}</strong></div>
          <div class="rd-card" :class="{ warn: overview.persistence.rdbLastStatus === 'err' || overview.persistence.aofLastStatus === 'err' }" data-test="redis-card-persistence">
            <span>{{ t('databases.redis.persistence') }}</span>
            <strong>{{ persistenceLabel }}</strong>
            <small v-if="overview.persistence.rdbLastSaveAt">{{ t('databases.redis.lastSave', { when: new Date(overview.persistence.rdbLastSaveAt).toLocaleString() }) }}</small>
          </div>
        </div>
        <table class="cloud-table" data-test="redis-keyspace">
          <thead><tr><th>{{ t('databases.redis.database') }}</th><th>{{ t('databases.redis.keys') }}</th><th>{{ t('databases.redis.expires') }}</th><th>{{ t('databases.redis.avgTtl') }}</th><th></th></tr></thead>
          <tbody>
            <tr v-for="db in overview.keyspace" :key="db.db">
              <td class="mono-xs">db{{ db.db }}</td><td>{{ db.keys.toLocaleString() }}</td><td>{{ db.expires.toLocaleString() }}</td><td>{{ db.avgTtlMs ? msLabel(db.avgTtlMs) : '—' }}</td>
              <td><button class="btn sm" type="button" :data-test="`redis-browse-db${db.db}`" @click="browse(db.db)">{{ t('databases.redis.browse') }}</button></td>
            </tr>
            <tr v-if="!overview.keyspace.length"><td colspan="5" class="text-dim">{{ t('databases.redis.emptyKeyspace') }}</td></tr>
          </tbody>
        </table>
        <template v-if="overview.nodes?.length">
          <h4>{{ t('databases.redis.nodes') }}</h4>
          <table class="cloud-table" data-test="redis-nodes">
            <thead><tr><th>{{ t('databases.redis.node') }}</th><th>{{ t('databases.redis.slots') }}</th><th>{{ t('databases.redis.keys') }}</th><th>{{ t('databases.redis.memory') }}</th><th>{{ t('databases.redis.clients') }}</th><th>{{ t('databases.redis.replicas') }}</th></tr></thead>
            <tbody>
              <tr v-for="node in overview.nodes" :key="node.address">
                <td class="mono-xs">{{ node.address }}</td><td>{{ node.slots.toLocaleString() }}</td><td>{{ node.keys.toLocaleString() }}</td>
                <td>{{ bytes(node.usedBytes) }}<template v-if="node.maxBytes"> / {{ bytes(node.maxBytes) }}</template></td><td>{{ node.clients ?? '—' }}</td><td>{{ node.connectedReplicas ?? '—' }}</td>
              </tr>
            </tbody>
          </table>
        </template>
      </template>

      <section v-if="policy" class="rd-policy" data-test="redis-policy">
        <h3>{{ t('mysql.policy.title') }}</h3>
        <div class="rd-levels" role="radiogroup" :aria-label="t('mysql.policy.title')">
          <label v-for="level in LEVELS" :key="level" :class="['rd-level', { active: policy.level === level, locked: levelLocked(level) }]" :data-test="`redis-level-${level}`">
            <input type="radio" name="redis-ai-level" :value="level" :checked="policy.level === level" :disabled="savingLevel || (levelLocked(level) && policy.level !== level)" @change="setLevel(level)" />
            <strong>{{ level }} · {{ t(`databases.redis.level.${level}`) }} <span v-if="levelLocked(level)" class="rd-pro" data-test="redis-level-pro">Pro</span></strong>
            <small>{{ t(`databases.redis.levelHint.${level}`) }}</small>
          </label>
        </div>
        <PlanNote v-if="policy.level > 1" feature="agents" :text="t('databases.plan.limited', { level: policy.level })" />
        <p v-if="policy.level === 3 && overview && !overview.hasWriter" class="text-dim rd-hint" data-test="redis-no-writer">{{ t('databases.redis.writerNeeded') }}</p>
        <p v-if="levelError" class="alert-error" role="alert">{{ levelError }}</p>
      </section>
      <details class="rd-grant">
        <summary>{{ t('databases.redis.aclTitle') }}</summary>
        <p class="text-dim">{{ t('databases.redis.aclHint') }}</p>
        <pre class="mono-xs" data-test="redis-acl">{{ ACL }}</pre>
        <p class="text-dim">{{ t('databases.redis.aclLevel2') }}</p>
      </details>
    </div>

    <!-- Keys: SCAN pages, never KEYS, never values -->
    <div v-show="activeService === 'keys'" class="tab-panel" data-test="redis-keys">
      <form class="rd-scan" @submit.prevent="scan(true)">
        <label class="field-label">
          <span>{{ t('databases.redis.database') }}</span>
          <select v-model.number="scanDb" class="ctrl-select" data-test="redis-scan-db">
            <option v-for="db in dbChoices" :key="db" :value="db">db{{ db }}</option>
          </select>
        </label>
        <label class="field-label rd-grow">
          <span>{{ t('databases.redis.match') }}</span>
          <input v-model="scanMatch" class="ctrl-input code-input" placeholder="user:*" maxlength="256" data-test="redis-scan-match" />
        </label>
        <button class="btn sm primary" type="submit" :disabled="scanning" data-test="redis-scan">{{ scanning ? t('common.loading') : t('databases.redis.scan') }}</button>
      </form>
      <p class="text-dim rd-hint">{{ t('databases.redis.scanHint') }} {{ t('databases.redis.keysHint') }}</p>
      <p v-if="scanError" class="alert-error" role="alert" data-test="redis-scan-error">{{ scanError }}</p>
      <div :class="['rd-split', { open: Boolean(valueKey) }]">
      <div class="rd-list">
      <table v-if="keys.length" class="cloud-table" data-test="redis-key-list">
        <thead><tr><th>{{ t('databases.redis.key') }}</th><th>{{ t('databases.redis.type') }}</th><th>TTL</th><th>{{ t('databases.redis.size') }}</th></tr></thead>
        <tbody>
          <tr v-for="key in keys" :key="key.name" :class="['rd-key-row', { selected: valueKey === key.name }]" tabindex="0" :data-test="`redis-key-${key.name}`" @click="openValue(key.name)" @keydown.enter="openValue(key.name)">
            <td class="mono-xs rd-key">{{ key.name }}</td>
            <td><span class="badge">{{ key.type }}</span></td>
            <td :class="{ 'text-dim': key.ttlMs === -1 }">{{ key.ttlMs === -1 ? t('databases.redis.noTtl') : msLabel(key.ttlMs) }}</td>
            <td>{{ bytes(key.bytes) }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else-if="scanned && !scanning" class="empty-row" data-test="redis-no-keys">{{ t('databases.redis.noKeys') }}</p>
      <div v-if="scanned" class="rd-more">
        <span class="text-dim" data-test="redis-scan-count">{{ t(scanDone ? 'databases.redis.scanDone' : 'databases.redis.scanPartial', { count: keys.length }) }}</span>
        <button v-if="!scanDone" class="btn sm" type="button" :disabled="scanning" data-test="redis-scan-more" @click="scan(false)">{{ t('databases.redis.more') }}</button>
      </div>
      </div>

      <!-- The value of one key (#547, level 2): the person, in the desktop app, a page at a time -->
      <aside v-if="valueKey" class="rd-value" data-test="redis-value">
        <header class="rd-value-head">
          <strong class="mono-xs rd-key">{{ valueKey }}</strong>
          <button class="btn btn-icon sm" type="button" :title="t('mysql.refresh')" :disabled="valueLoading" data-test="redis-value-refresh" @click="openValue(valueKey, true)"><i data-lucide="refresh-cw"></i></button>
          <button class="btn btn-icon sm" type="button" :title="t('databases.redis.value.close')" data-test="redis-value-close" @click="closeValue"><i data-lucide="x"></i></button>
        </header>
        <p v-if="valueNeedsDesktop" class="gcloud-info-box" data-test="redis-value-desktop">{{ t('databases.redis.value.desktopOnly') }}</p>
        <p v-else-if="valueError" class="alert-error" role="alert" data-test="redis-value-error">{{ valueError }}</p>
        <p v-else-if="valueLoading && !value" class="text-dim">{{ t('common.loading') }}</p>
        <template v-if="value && !valueNeedsDesktop">
          <div class="rd-value-meta">
            <span class="badge">{{ value.type }}</span>
            <span>TTL {{ value.ttlMs === -1 ? t('databases.redis.noTtl') : msLabel(value.ttlMs) }}</span>
            <span v-if="value.bytes">{{ bytes(value.bytes) }}</span>
            <span v-if="value.length !== undefined" data-test="redis-value-length">{{ t(value.type === 'string' ? 'databases.redis.value.lengthBytes' : 'databases.redis.value.lengthItems', { count: Number(value.length).toLocaleString() }) }}</span>
          </div>
          <p v-if="value.writer" class="text-dim rd-hint">{{ t('databases.redis.value.writer', { user: value.writer }) }}</p>

          <template v-if="value.type === 'string'">
            <p v-if="value.encoding === 'base64'" class="text-dim rd-hint" data-test="redis-value-binary">{{ t('databases.redis.value.binary') }}</p>
            <pre class="rd-pre" data-test="redis-value-string">{{ stringShown }}</pre>
            <p v-if="value.cut" class="text-dim rd-hint" data-test="redis-value-cut">{{ t('databases.redis.value.cut', { shown: bytes(LIMIT_BYTES), total: bytes(value.length) }) }}</p>
          </template>

          <table v-else-if="value.type === 'hash'" class="cloud-table" data-test="redis-value-items">
            <thead><tr><th>{{ t('databases.redis.value.field') }}</th><th>{{ t('databases.redis.value.value') }}</th></tr></thead>
            <tbody><tr v-for="(item, index) in value.items" :key="index"><td class="mono-xs rd-key">{{ item.field }}</td><td class="mono-xs rd-cell">{{ itemText(item) }}</td></tr></tbody>
          </table>

          <table v-else-if="['list', 'set', 'zset'].includes(value.type)" class="cloud-table" data-test="redis-value-items">
            <thead><tr><th v-if="value.type !== 'set'">#</th><th>{{ t(value.type === 'list' ? 'databases.redis.value.value' : 'databases.redis.value.member') }}</th><th v-if="value.type === 'zset'">{{ t('databases.redis.value.score') }}</th></tr></thead>
            <tbody><tr v-for="(item, index) in value.items" :key="index"><td v-if="value.type !== 'set'" class="text-dim">{{ item.index }}</td><td class="mono-xs rd-cell">{{ itemText(item) }}</td><td v-if="value.type === 'zset'">{{ item.score }}</td></tr></tbody>
          </table>

          <table v-else-if="value.type === 'stream'" class="cloud-table" data-test="redis-value-items">
            <thead><tr><th>ID</th><th>{{ t('databases.redis.value.fields') }}</th></tr></thead>
            <tbody><tr v-for="entry in value.items" :key="entry.id"><td class="mono-xs">{{ entry.id }}</td><td class="mono-xs rd-cell"><div v-for="(field, index) in entry.fields" :key="index"><span class="text-dim">{{ field.field }}</span> {{ itemText(field) }}</div></td></tr></tbody>
          </table>

          <p v-else-if="value.supported === false" class="rd-unavailable" data-test="redis-value-unsupported">{{ t('databases.redis.value.unsupported', { type: value.type }) }}</p>

          <div v-if="value.items && value.type !== 'string'" class="rd-more">
            <span class="text-dim" data-test="redis-value-count">{{ t(value.done ? 'databases.redis.value.allShown' : 'databases.redis.value.someShown', { count: value.items.length.toLocaleString() }) }}</span>
            <button v-if="!value.done" class="btn sm" type="button" :disabled="valueLoading" data-test="redis-value-more" @click="moreValue">{{ t('databases.redis.more') }}</button>
          </div>
        </template>
      </aside>
      </div>
    </div>

    <!-- Health -->
    <div v-show="activeService === 'health'" class="tab-panel" data-test="redis-health">
      <p v-if="healthError" class="alert-error" role="alert">{{ healthError }}</p>
      <template v-if="health">
        <h4>{{ t('databases.redis.slowlog') }}</h4>
        <p v-if="!health.slowlog.available" class="rd-unavailable">{{ t('databases.redis.forbidden', { section: 'SLOWLOG' }) }}</p>
        <table v-else-if="health.slowlog.items.length" class="cloud-table" data-test="redis-slowlog">
          <thead><tr><th>{{ t('databases.redis.when') }}</th><th>{{ t('databases.redis.command') }}</th><th>{{ t('databases.redis.args') }}</th><th>{{ t('databases.redis.duration') }}</th><th>{{ t('databases.redis.clientName') }}</th></tr></thead>
          <tbody>
            <tr v-for="entry in health.slowlog.items" :key="`${entry.node || ''}-${entry.id}`">
              <td class="mono-xs">{{ new Date(entry.at).toLocaleString() }}<small v-if="entry.node" class="text-dim"> · {{ entry.node }}</small></td><td class="mono-xs">{{ entry.command }}</td><td>{{ entry.args }}</td><td>{{ usLabel(entry.durationUs) }}</td><td class="mono-xs">{{ entry.client || '—' }}</td>
            </tr>
          </tbody>
        </table>
        <p v-else class="empty-row">{{ t('databases.redis.slowlogEmpty') }}</p>
        <p class="text-dim rd-hint">{{ t('databases.redis.slowlogHint') }}</p>

        <h4>{{ t('databases.redis.clients') }}</h4>
        <p v-if="!health.clients.available" class="rd-unavailable">{{ t('databases.redis.forbidden', { section: 'CLIENT LIST' }) }}</p>
        <template v-else>
          <div class="rd-cards">
            <div class="rd-card"><span>{{ t('databases.redis.clients') }}</span><strong>{{ health.clients.total }}</strong></div>
            <div class="rd-card" :class="{ warn: health.clients.blocked > 0 }"><span>{{ t('databases.redis.blocked') }}</span><strong>{{ health.clients.blocked }}</strong></div>
            <div class="rd-card"><span>{{ t('databases.redis.idleHour') }}</span><strong>{{ health.clients.idleOverHour }}</strong></div>
          </div>
          <table class="cloud-table" data-test="redis-clients">
            <thead><tr><th>{{ t('databases.redis.lastCommand') }}</th><th>{{ t('databases.redis.count') }}</th></tr></thead>
            <tbody><tr v-for="item in health.clients.byCommand" :key="item.name"><td class="mono-xs">{{ item.name }}</td><td>{{ item.count }}</td></tr></tbody>
          </table>
        </template>

        <h4>{{ t('databases.redis.latency') }}</h4>
        <p v-if="!health.latency.available" class="rd-unavailable">{{ t('databases.redis.forbidden', { section: 'LATENCY' }) }}</p>
        <table v-else-if="health.latency.items.length" class="cloud-table">
          <thead><tr><th>{{ t('databases.redis.event') }}</th><th>{{ t('databases.redis.latest') }}</th><th>{{ t('databases.redis.max') }}</th></tr></thead>
          <tbody><tr v-for="item in health.latency.items" :key="item.event"><td class="mono-xs">{{ item.event }}</td><td>{{ item.latestMs }} ms</td><td>{{ item.maxMs }} ms</td></tr></tbody>
        </table>
        <p v-else class="empty-row">{{ t('databases.redis.latencyEmpty') }}</p>
      </template>
    </div>

    <div v-if="activeService === 'advisor'" class="tab-panel" data-test="redis-advisor">
      <MysqlAdvisor :profile-id="profileId" engine="redis" />
    </div>

    <!-- Requests (#547, level 3): SET, DEL and EXPIRE agents asked for, approved in the desktop app -->
    <div v-if="activeService === 'changes'" class="tab-panel" data-test="redis-changes">
      <MysqlChanges :profile-id="profileId" />
    </div>
  </div>
</template>

<script setup>
// Redis and Valkey (#547): server metrics, key names and health of the selected connection, and the
// value of one key for the person in the desktop app (level 2 is what agents may read).
import { computed, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { useEnvStore } from '../../stores/useEnvStore'
import MysqlAdvisor from './MysqlAdvisor.vue'
import DatabaseOverviewTabs from './DatabaseOverviewTabs.vue'
import MysqlChanges from './MysqlChanges.vue'
import PlanNote from '../PlanNote.vue'
import { usePlan } from '../../composables/usePlan'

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
// Plans (#558): Free keeps agents at level 1; levels 2 and 3 are Pro. A stored higher level stays.
const planRef = shallowRef(null)
const levelLocked = level => level > 1 && planRef.value?.value?.features?.agents === false
// The person's viewer cuts a string at this size (lib/redis/values.js LIMITS.person).
const LIMIT_BYTES = 512 * 1024

const ACL = 'ACL SETUSER kua_ro on >password ~* resetchannels -@all +info +ping +select +scan +type +pttl +ttl +memory|usage +memory|stats +slowlog|get +slowlog|len +client|list +latency|latest +config|get +acl|whoami +dbsize'

const overview = ref(null)
const health = ref(null)
const policy = ref(null)
const loading = ref(false)
const error = ref('')
const errorCode = ref('unreachable')
const healthError = ref('')
const savingLevel = ref(false)
const levelError = ref('')
const keys = ref([])
const cursor = ref('0')
const scanDb = ref(0)
const scanMatch = ref('')
const scanning = ref(false)
const scanned = ref(false)
const scanDone = ref(false)
const scanError = ref('')
const valueKey = ref('')
const value = ref(null)
const valueDb = ref(0)
const valueLoading = ref(false)
const valueError = ref('')
const valueNeedsDesktop = ref(false)
let sequence = 0
let valueSequence = 0

const headers = () => ({ headers: { 'X-Profile-Id': props.profileId } })
const readAt = computed(() => (props.activeService === 'health' ? health.value?.readAt : overview.value?.readAt) || '')
const memoryShare = computed(() => (overview.value?.memory?.maxBytes ? overview.value.memory.usedBytes / overview.value.memory.maxBytes : 0))
const totalKeys = computed(() => (overview.value?.keyspace || []).reduce((sum, db) => sum + db.keys, 0))
const totalExpires = computed(() => (overview.value?.keyspace || []).reduce((sum, db) => sum + db.expires, 0))
const dbChoices = computed(() => {
  const count = overview.value?.server?.databases || 16
  const listed = (overview.value?.keyspace || []).map(db => db.db)
  return [...new Set([...listed, ...Array.from({ length: Math.min(count, 64) }, (_, index) => index)])].sort((a, b) => a - b)
})
const persistenceLabel = computed(() => {
  const persistence = overview.value?.persistence || {}
  const parts = [persistence.aofEnabled ? 'AOF' : null, persistence.save ? 'RDB' : null].filter(Boolean)
  return parts.length ? parts.join(' + ') : (persistence.save === '' ? t('databases.redis.noPersistence') : '—')
})

function bytes(value) {
  if (value === null || value === undefined) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let size = Number(value)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
}
function msLabel(value) {
  const seconds = Math.round(Number(value) / 1000)
  if (seconds < 60) return `${seconds} s`
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`
  if (seconds < 86400) return `${(seconds / 3600).toFixed(1)} h`
  return `${(seconds / 86400).toFixed(1)} d`
}
const usLabel = value => (value >= 1000000 ? `${(value / 1000000).toFixed(2)} s` : value >= 1000 ? `${(value / 1000).toFixed(1)} ms` : `${value} µs`)
function duration(seconds) {
  if (!seconds) return '—'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  return days ? `${days} d ${hours} h` : `${hours} h ${Math.floor((seconds % 3600) / 60)} min`
}

async function loadOverview(refresh = false) {
  const current = ++sequence
  loading.value = true
  error.value = ''
  try {
    const result = await apiFetch(`/api/cloud/mysql/overview${refresh ? '?refresh=1' : ''}`, headers())
    if (current !== sequence) return
    overview.value = result
    policy.value = result.policy || null
  } catch (e) {
    if (current !== sequence) return
    overview.value = null
    error.value = e.message
    errorCode.value = e.details?.code || 'unreachable'
  } finally {
    if (current === sequence) loading.value = false
    nextTick(() => createIcons({ icons }))
  }
}

async function loadHealth(refresh = false) {
  healthError.value = ''
  const current = sequence
  try {
    const result = await apiFetch(`/api/cloud/mysql/health${refresh ? '?refresh=1' : ''}`, headers())
    if (current === sequence) health.value = result
  } catch (e) { if (current === sequence) healthError.value = e.message }
}

async function scan(fresh) {
  if (scanning.value) return
  scanning.value = true
  scanError.value = ''
  if (fresh) { keys.value = []; cursor.value = '0' }
  const current = sequence
  try {
    const query = new URLSearchParams({ db: String(scanDb.value), match: scanMatch.value.trim() || '*', cursor: cursor.value, count: '200' })
    const page = await apiFetch(`/api/cloud/mysql/keys?${query}`, headers())
    if (current !== sequence) return
    const seen = new Set(keys.value.map(key => key.name))
    keys.value = [...keys.value, ...page.keys.filter(key => !seen.has(key.name))]
    cursor.value = page.cursor
    scanDone.value = Boolean(page.done)
    scanned.value = true
  } catch (e) {
    if (current === sequence) scanError.value = e.message
  } finally {
    scanning.value = false
  }
}

// JSON is shown indented; anything else as it came, base64 included.
const stringShown = computed(() => {
  const text = value.value?.value ?? ''
  if (value.value?.encoding === 'base64' || value.value?.cut || !/^\s*[[{]/.test(text)) return text
  try { return JSON.stringify(JSON.parse(text), null, 2) } catch { return text }
})
const itemText = item => (item.encoding === 'base64' ? `base64:${item.value}` : item.value) + (item.cut ? ` … [${bytes(item.bytes)}]` : '')

async function readValue(cursor) {
  const current = ++valueSequence
  valueLoading.value = true
  valueError.value = ''
  try {
    const answer = await apiFetch('/api/cloud/mysql/data/key', {
      method: 'POST',
      headers: { 'X-Profile-Id': props.profileId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ db: valueDb.value, key: valueKey.value, ...(cursor ? { cursor } : {}) }),
    })
    if (current !== valueSequence) return
    valueNeedsDesktop.value = false
    value.value = cursor && value.value ? { ...answer, items: [...value.value.items, ...answer.items] } : answer
  } catch (e) {
    if (current !== valueSequence) return
    if (e.details?.code === 'DESKTOP_REQUIRED') valueNeedsDesktop.value = true
    else valueError.value = e.message
  } finally {
    if (current === valueSequence) valueLoading.value = false
    nextTick(() => createIcons({ icons }))
  }
}
function openValue(name, again = false) {
  if (!again && valueKey.value === name && value.value) return
  valueKey.value = name
  valueDb.value = scanDb.value
  value.value = null
  readValue()
}
const moreValue = () => { if (value.value?.cursor && !value.value.done) readValue(value.value.cursor) }
function closeValue() {
  valueSequence += 1
  valueKey.value = ''
  value.value = null
  valueError.value = ''
  valueNeedsDesktop.value = false
}

function browse(db) {
  scanDb.value = db
  scanMatch.value = ''
  emit('navigate', 'keys')
  scan(true)
}

async function setLevel(level) {
  if (savingLevel.value) return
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
  if (props.activeService === 'keys' && scanned.value) scan(true)
}

function reset() {
  overview.value = null
  health.value = null
  policy.value = null
  keys.value = []
  cursor.value = '0'
  scanned.value = false
  scanDone.value = false
  scanDb.value = 0
  closeValue()
}

watch(() => policy.value, current => { if (current && !planRef.value) planRef.value = usePlan().plan })

watch(() => props.profileId, () => {
  reset()
  loadOverview()
  if (props.activeService === 'health') loadHealth()
})
watch(() => props.activeService, service => {
  if (service === 'health' && !health.value) loadHealth()
  if (service === 'keys' && !scanned.value) scan(true)
  nextTick(() => createIcons({ icons }))
})
onMounted(() => {
  if (Number.isInteger(props.focus?.db)) scanDb.value = props.focus.db
  loadOverview()
  if (props.activeService === 'health') loadHealth()
  if (props.activeService === 'keys') scan(true)
})
defineExpose({ load: loadOverview })
</script>

<style scoped>
.redis-view { padding: 16px; display: grid; gap: 12px; align-content: start; overflow: auto; }
.redis-view .tab-panel { display: grid; gap: 12px; align-content: start; overflow: visible; }
.redis-view .tab-panel > h4 { margin: 8px 0 0; font-size: 13px; }
.rd-toolbar { display: flex; align-items: center; gap: 12px; }
.rd-toolbar h2 { margin: 0; font-size: 16px; display: inline-flex; align-items: center; gap: 8px; margin-right: auto; }
.rd-toolbar h2 small { font-weight: 400; color: var(--text-dim); font-size: 12px; }
.rd-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.rd-card { background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; display: grid; gap: 2px; }
.rd-card span, .rd-card small { color: var(--text-dim); font-size: 12px; }
.rd-card strong { font-size: 20px; }
.rd-card.warn { border-color: var(--yellow); }
.rd-unavailable { margin: 0; color: var(--yellow); font-size: 13px; }
.rd-hint { font-size: 12px; margin: 0; }
.rd-policy { border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: grid; gap: 8px; }
.rd-policy h3 { margin: 0; font-size: 14px; }
.rd-levels { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; }
.rd-level { display: grid; gap: 2px; padding: 8px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; font-size: 12px; }
.rd-level.active { border-color: var(--accent); }
.rd-level input { justify-self: start; }
.rd-level small { color: var(--text-dim); }
.rd-grant pre { background: var(--bg-panel); padding: 8px; border-radius: 6px; overflow: auto; white-space: pre-wrap; }
.rd-scan { display: flex; gap: 8px; align-items: flex-end; flex-wrap: wrap; }
.rd-grow { flex: 1; min-width: 200px; }
.rd-key { word-break: break-all; }
.rd-more { display: flex; gap: 12px; align-items: center; }
.rd-pro { font-size: 10px; padding: 0 4px; border: 1px solid var(--accent); border-radius: 4px; color: var(--accent); }
.rd-level.locked { opacity: 0.7; }
.rd-split { display: grid; gap: 12px; align-items: start; }
.rd-split.open { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
.rd-list { display: grid; gap: 12px; min-width: 0; }
.rd-key-row { cursor: pointer; }
.rd-key-row:hover, .rd-key-row.selected { background: var(--bg-hover, rgba(255, 255, 255, 0.04)); }
.rd-key-row.selected td:first-child { box-shadow: inset 2px 0 0 var(--accent); }
.rd-value { position: sticky; top: 0; border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: grid; gap: 8px; max-height: calc(100vh - 160px); overflow: auto; background: var(--bg-panel); }
.rd-value-head { display: flex; gap: 6px; align-items: center; }
.rd-value-head strong { margin-right: auto; }
.rd-value-meta { display: flex; gap: 10px; flex-wrap: wrap; align-items: center; font-size: 12px; color: var(--text-dim); }
.rd-pre { margin: 0; padding: 8px; background: var(--bg); border-radius: 6px; white-space: pre-wrap; word-break: break-all; font-size: 12px; max-height: 60vh; overflow: auto; }
.rd-cell { word-break: break-all; white-space: pre-wrap; }
</style>
