<template>
  <div class="mysql-view" data-test="mysql-view">
    <div v-if="!profileId" class="empty-row" data-test="mysql-no-profile">
      <p>{{ t('mysql.noProfile') }}</p>
      <button class="btn sm primary" type="button" @click="emit('add-connection')">{{ t('mysql.addProfile') }}</button>
    </div>

    <template v-else>
      <div class="my-toolbar">
        <h2>
          <i data-lucide="database"></i>
          {{ t('mysql.title') }}
          <small v-if="overview?.server" data-test="mysql-server">{{ ENGINE_LABELS[overview.server.engine] || 'MySQL' }} {{ overview.server.version }}<template v-if="overview.file"> · {{ overview.file.name }}</template></small>
        </h2>
        <span v-if="readAt" class="text-dim mono-xs" data-test="mysql-read-at">{{ t('mysql.readAt', { when: new Date(readAt).toLocaleTimeString() }) }}</span>
        <button class="btn sm" type="button" :disabled="loading" data-test="mysql-refresh" @click="refresh">
          <i data-lucide="refresh-cw"></i> {{ loading ? t('common.loading') : t('mysql.refresh') }}
        </button>
      </div>

      <div v-if="error" class="alert-error" role="alert" data-test="mysql-error">
        <strong>{{ t(`mysql.error.${errorCode}`) }}</strong>
        <span>{{ error }}</span>
      </div>

      <DatabaseOverviewTabs :active="activeService" @select="emit('navigate', $event)" />

      <!-- Overview -->
      <div v-show="activeService === 'overview'" class="tab-panel" data-test="mysql-overview">
        <template v-if="overview">
          <div class="my-cards">
            <div v-if="isSqlite" class="my-card" data-test="mysql-card-file"><span>{{ t('databases.sqlite.fileSize') }}</span><strong>{{ bytes(overview.file?.sizeBytes) }}</strong></div>
            <div v-else class="my-card" data-test="mysql-card-schemas"><span>{{ t('mysql.card.schemas') }}</span><strong>{{ sectionCount(overview.schemas) }}</strong></div>
            <div class="my-card" data-test="mysql-card-tables"><span>{{ t('mysql.card.tables') }}</span><strong>{{ sectionCount(overview.tables) }}</strong></div>
            <div class="my-card" data-test="mysql-card-data"><span>{{ t('mysql.card.data') }}</span><strong>{{ overview.tables.available ? bytes(totals.data) : t('mysql.notRead') }}</strong></div>
            <div class="my-card" data-test="mysql-card-indexes"><span>{{ t('mysql.card.indexes') }}</span><strong>{{ overview.tables.available ? bytes(totals.index) : t('mysql.notRead') }}</strong></div>
          </div>
          <SectionState :section="overview.schemas" name="schemas" />
          <SectionState :section="overview.tables" name="tables" />
          <p v-if="overview.tables.truncated" class="my-unavailable">{{ t('mysql.truncated') }}</p>
          <p v-if="isSqlite && overview.tables.available && !overview.tables.statistics" class="text-dim my-hint" data-test="sqlite-no-stats">{{ t('databases.sqlite.noStatistics') }}</p>
        </template>

        <!-- What AI agents may do with this connection (#535). -->
        <section v-if="policy" class="my-policy" data-test="mysql-policy">
          <header>
            <h3>{{ t('mysql.policy.title') }}</h3>
            <span v-if="policy.production" class="kube-env-badge env-production" data-test="mysql-production">{{ t('mysql.policy.production') }}</span>
          </header>
          <div class="my-levels" role="radiogroup" :aria-label="t('mysql.policy.title')">
            <label v-for="level in LEVELS" :key="level" :class="['my-level', { active: policy.level === level, locked: levelLocked(level) }]" :data-test="`mysql-level-${level}`">
              <input type="radio" name="mysql-ai-level" :value="level" :checked="policy.level === level" :disabled="savingLevel || (levelLocked(level) && policy.level !== level) || levelSoon(level)" @change="setLevel(level)" />
              <strong>{{ level }} · {{ t(`mysql.policy.level.${level}`) }} <span v-if="levelSoon(level)" class="my-pro" data-test="mysql-level-soon">{{ t('databases.connect.soonShort') }}</span><span v-else-if="levelLocked(level)" class="my-pro" data-test="mysql-level-pro">Pro</span></strong>
              <small>{{ t(`mysql.policy.levelHint.${level}`) }}</small>
            </label>
          </div>
          <PlanNote v-if="policy.level > 1" feature="agents" :text="t('databases.plan.limited', { level: policy.level })" />
          <p class="text-dim my-hint">{{ t('mysql.policy.modelProvider') }}</p>
          <p class="text-dim my-hint">{{ t('mysql.policy.approval') }}</p>
          <p v-if="levelError" class="alert-error" role="alert">{{ levelError }}</p>
        </section>
        <p v-if="isSqlite" class="text-dim my-hint" data-test="sqlite-read-only">{{ t('databases.sqlite.readOnlyView') }}</p>
        <details v-else class="my-grant">
          <summary>{{ t('mysql.grant.title') }}</summary>
          <p class="text-dim">{{ t('mysql.grant.hint') }}</p>
          <pre class="mono-xs" data-test="mysql-grant">{{ GRANT_SQL }}</pre>
        </details>
      </div>

      <!-- Schemas: tree of schemas and tables, and the detail of one table -->
      <div v-show="activeService === 'schemas'" class="tab-panel my-schemas" data-test="mysql-schemas">
        <template v-if="overview?.schemas?.available">
          <aside class="my-tree" data-test="mysql-tree">
            <div v-if="!overview.schemas.items.length" class="empty-row">{{ t('mysql.empty.schemas') }}</div>
            <div v-for="schema in overview.schemas.items" :key="schema.name" class="my-tree-schema">
              <button type="button" :class="['my-tree-item', { active: selectedSchema === schema.name }]" :data-test="`mysql-schema-${schema.name}`" @click="selectSchema(schema.name)">
                <i data-lucide="database"></i> {{ schema.name }}
                <small>{{ t('mysql.tablesCount', { count: schema.tables ?? 0 }) }} · {{ bytes((schema.dataBytes || 0) + (schema.indexBytes || 0)) }}</small>
              </button>
              <template v-if="selectedSchema === schema.name">
                <button v-for="table in tablesOf(schema.name)" :key="table.name" type="button"
                  :class="['my-tree-item', 'my-tree-table', { active: selectedTable === table.name }]"
                  :data-test="`mysql-table-${table.name}`" @click="selectedTable = table.name">
                  <i :data-lucide="table.type === 'view' ? 'eye' : 'table'"></i> {{ table.name }}
                  <small>{{ table.type === 'view' ? t('mysql.view') : `${rows(table.estimatedRows)} · ${bytes((table.dataBytes || 0) + (table.indexBytes || 0))}` }}</small>
                </button>
              </template>
            </div>
          </aside>
          <section class="my-detail">
            <p v-if="!selectedSchema" class="empty-row">{{ t('mysql.pickSchema') }}</p>
            <p v-else-if="schemaLoading" class="text-dim">{{ t('common.loading') }}</p>
            <p v-else-if="schemaError" class="alert-error" role="alert" data-test="mysql-schema-error">{{ schemaError }}</p>
            <template v-else-if="schemaDetail">
              <p v-if="!selectedTable" class="empty-row">{{ t('mysql.pickTable') }}</p>
              <template v-else>
                <MysqlTableStructure :detail="schemaDetail" :schema="selectedSchema" :table="selectedTable" :info="selectedTableInfo" />
              </template>
            </template>
          </section>
        </template>
        <SectionState v-else-if="overview" :section="overview.schemas" name="schemas" />
      </div>

      <!-- ER diagram of one schema -->
      <div v-show="activeService === 'diagram'" class="tab-panel" data-test="mysql-diagram">
        <template v-if="overview?.schemas?.available">
          <label class="field-label my-inline">
            {{ t('mysql.er.schema') }}
            <select class="ctrl-select" :value="selectedSchema" data-test="mysql-er-schema" @change="selectSchema($event.target.value)">
              <option value="" disabled>{{ t('mysql.pickSchema') }}</option>
              <option v-for="schema in overview.schemas.items" :key="schema.name" :value="schema.name">{{ schema.name }}</option>
            </select>
          </label>
          <p v-if="schemaLoading" class="text-dim">{{ t('common.loading') }}</p>
          <p v-else-if="schemaError" class="alert-error" role="alert">{{ schemaError }}</p>
          <p v-else-if="schemaDetail && !schemaDetail.foreignKeys.available" class="my-unavailable">{{ sectionMessage(schemaDetail.foreignKeys, 'foreignKeys') }}</p>
          <MysqlErDiagram v-if="activeService === 'diagram' && erSchema && !schemaLoading" :schema="erSchema" :tables="tablesOf(selectedSchema).map(table => table.name)" />
        </template>
      </div>

      <!-- Data viewer (#557): rows for the person, from the desktop app -->
      <div v-if="sqlVisited" v-show="activeService === 'sql'" class="tab-panel" data-test="mysql-sql">
        <MysqlSqlEditor :profile-id="profileId" :engine="overview?.server?.engine || 'mysql'" :schemas="overview?.schemas?.items || []" :tables="overview?.tables?.items || []" />
      </div>
      <div v-if="activeService === 'data'" class="tab-panel" data-test="mysql-data">
        <MysqlDataViewer :profile-id="profileId" :engine="overview?.server?.engine || 'mysql'" :schemas="overview?.schemas?.items || []" :tables="overview?.tables?.items || []" />
      </div>

      <!-- Health -->
      <div v-show="activeService === 'health'" class="tab-panel" data-test="mysql-health">
        <p v-if="healthError" class="alert-error" role="alert" data-test="mysql-health-error">{{ healthError }}</p>
        <template v-if="health">
          <template v-if="isSqlite && health.status.available">
            <div class="my-cards" data-test="sqlite-health">
              <div class="my-card"><span>{{ t('databases.sqlite.fileSize') }}</span><strong>{{ bytes(health.status.fileBytes) }}</strong><small>{{ t('databases.sqlite.pages', { pages: health.status.pages?.toLocaleString(), size: bytes(health.status.pageSize) }) }}</small></div>
              <div class="my-card" :class="{ warn: freeShare >= 25 }" data-test="sqlite-card-free"><span>{{ t('databases.sqlite.free') }}</span><strong>{{ bytes(health.status.freeBytes) }}</strong><small>{{ freeShare }} %</small></div>
              <div class="my-card" data-test="sqlite-card-journal"><span>{{ t('databases.sqlite.journal') }}</span><strong>{{ health.status.journalMode || '—' }}</strong><small v-if="health.status.walBytes !== null">WAL {{ bytes(health.status.walBytes) }}</small></div>
              <div class="my-card"><span>{{ t('databases.sqlite.autoVacuum') }}</span><strong>{{ health.status.autoVacuum || '—' }}</strong></div>
              <div class="my-card"><span>{{ t('databases.sqlite.encoding') }}</span><strong>{{ health.status.encoding || '—' }}</strong><small>user_version {{ health.status.userVersion ?? '—' }}</small></div>
              <div class="my-card" data-test="sqlite-card-writable"><span>{{ t('databases.sqlite.onDisk') }}</span><strong>{{ health.status.writable ? t('databases.sqlite.writable') : t('databases.sqlite.readOnlyFile') }}</strong></div>
            </div>
            <p class="text-dim my-hint">{{ t('databases.sqlite.healthHint') }}</p>
          </template>
          <template v-else>
          <div v-if="health.status.available" class="my-cards">
            <div class="my-card" data-test="mysql-card-uptime"><span>{{ t('mysql.health.uptime') }}</span><strong>{{ duration(health.status.uptimeSeconds) }}</strong></div>
            <div class="my-card" :class="{ warn: connectionsHigh }" data-test="mysql-card-connections"><span>{{ t('mysql.health.connections') }}</span><strong>{{ health.status.threadsConnected ?? '—' }}</strong><small v-if="health.status.maxConnections">{{ t('mysql.of', { total: health.status.maxConnections }) }}</small></div>
            <div class="my-card"><span>{{ t('mysql.health.running') }}</span><strong>{{ health.status.threadsRunning ?? '—' }}</strong></div>
            <div v-if="isPostgres || isMssql" class="my-card" :class="{ warn: health.status.deadlocks > 0 }" data-test="mysql-card-deadlocks"><span>{{ t('databases.postgres.deadlocks') }}</span><strong>{{ health.status.deadlocks ?? '—' }}</strong></div>
            <div v-else class="my-card" :class="{ warn: health.status.slowQueries > 0 }"><span>{{ t('mysql.health.slowQueries') }}</span><strong>{{ health.status.slowQueries ?? '—' }}</strong></div>
            <div class="my-card"><span>{{ isPostgres ? t('databases.postgres.sharedBuffers') : isMssql ? t('databases.mssql.memory') : t('mysql.health.bufferPool') }}</span><strong>{{ bytes(health.status.bufferPoolBytes) }}</strong></div>
            <div class="my-card" :class="{ warn: health.status.readOnly }"><span>{{ t('mysql.health.readOnly') }}</span><strong>{{ health.status.readOnly === null ? '—' : health.status.readOnly ? t('mysql.yes') : t('mysql.no') }}</strong></div>
          </div>
          <SectionState v-else :section="health.status" name="status" />

          <h4>{{ t('mysql.health.lockWaits') }}</h4>
          <SectionState :section="health.lockWaits" name="lockWaits" />
          <table v-if="health.lockWaits.available && health.lockWaits.items.length" class="cloud-table" data-test="mysql-lock-waits">
            <thead><tr><th>{{ t('mysql.col.waiting') }}</th><th>{{ t('mysql.col.blocking') }}</th><th>{{ t('mysql.col.table') }}</th><th>{{ t('mysql.col.lockMode') }}</th><th>{{ t('mysql.col.seconds') }}</th></tr></thead>
            <tbody>
              <tr v-for="wait in health.lockWaits.items" :key="`${wait.waitingId}-${wait.blockingId}`">
                <td class="mono-xs">{{ wait.waitingId }}</td><td class="mono-xs">{{ wait.blockingId }}</td>
                <td>{{ wait.schema ? `${wait.schema}.` : '' }}{{ wait.table || '—' }}</td><td>{{ wait.lockMode || '—' }}</td><td>{{ wait.waitSeconds ?? '—' }}</td>
              </tr>
            </tbody>
          </table>

          <h4>{{ t('mysql.health.processes') }}</h4>
          <SectionState :section="health.processes" name="processes" />
          <table v-if="health.processes.available && health.processes.items.length" class="cloud-table" data-test="mysql-processes">
            <thead><tr><th>ID</th><th>{{ t('mysql.col.user') }}</th><th>{{ t('mysql.col.host') }}</th><th>{{ t('mysql.col.db') }}</th><th>{{ t('mysql.col.command') }}</th><th>{{ t('mysql.col.seconds') }}</th><th>{{ t('mysql.col.state') }}</th></tr></thead>
            <tbody>
              <tr v-for="process in health.processes.items" :key="process.id">
                <td class="mono-xs">{{ process.id }}</td><td>{{ process.user }}</td><td class="mono-xs">{{ process.host }}</td>
                <td>{{ process.db || '—' }}</td><td>{{ process.command }}</td><td>{{ process.seconds ?? '—' }}</td><td>{{ process.state || '—' }}</td>
              </tr>
            </tbody>
          </table>
          <p class="text-dim my-hint">{{ t('mysql.health.noStatementText') }}</p>

          <h4>{{ t('mysql.health.slowest') }}</h4>
          <SectionState :section="health.slowQueries" name="slowQueries" />
          <table v-if="health.slowQueries.available && health.slowQueries.items.length" class="cloud-table" data-test="mysql-slow-queries">
            <thead><tr><th>{{ t('mysql.col.query') }}</th><th>{{ t('mysql.col.schema') }}</th><th>{{ t('mysql.col.calls') }}</th><th>{{ t('mysql.col.total') }}</th><th>{{ t('mysql.col.avg') }}</th><th>{{ t('mysql.col.rowsExamined') }}</th><th>{{ t('mysql.col.noIndex') }}</th></tr></thead>
            <tbody>
              <tr v-for="query in health.slowQueries.items" :key="query.digest">
                <td class="mono-xs my-digest" :title="query.text">{{ query.text }}</td><td>{{ query.schema || '—' }}</td><td>{{ query.calls }}</td>
                <td>{{ ms(query.totalMs) }}</td><td>{{ ms(query.avgMs) }}</td><td>{{ query.rowsExamined ?? '—' }}</td>
                <td :class="{ 'my-warn': query.noIndexUsed > 0 }">{{ query.noIndexUsed ?? '—' }}</td>
              </tr>
            </tbody>
          </table>
          <p class="text-dim my-hint">{{ isPostgres ? t('databases.postgres.statementsHint') : isMssql ? t('databases.mssql.statementsHint') : t('mysql.health.digestHint') }}</p>
          </template>
        </template>
      </div>

      <div v-if="activeService === 'advisor'" class="tab-panel" data-test="mysql-advisor-panel">
        <MysqlAdvisor :profile-id="profileId" :engine="isPostgres ? 'postgres' : isMssql ? 'mssql' : isSqlite ? 'sqlite' : (overview?.server?.engine || 'mysql')" />
      </div>

      <div v-if="activeService === 'changes'" class="tab-panel" data-test="mysql-changes-panel">
        <MysqlChanges :profile-id="profileId" />
      </div>
    </template>
  </div>
</template>

<script setup>
import { computed, h, nextTick, onMounted, ref, shallowRef, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { useEnvStore } from '../../stores/useEnvStore'
import { databaseEngineOf } from '../../composables/useDatabaseEngines'
import MysqlErDiagram from './MysqlErDiagram.vue'
import MysqlAdvisor from './MysqlAdvisor.vue'
import DatabaseOverviewTabs from './DatabaseOverviewTabs.vue'
import MysqlDataViewer from './MysqlDataViewer.vue'
import MysqlSqlEditor from './MysqlSqlEditor.vue'
import MysqlChanges from './MysqlChanges.vue'
import MysqlTableStructure from './MysqlTableStructure.vue'
import PlanNote from '../PlanNote.vue'
import { usePlan } from '../../composables/usePlan'

// MySQL / MariaDB (#532): structure and health of the selected connection, read-only. The rows
// of a table are never read here. Sections the user may not read say so.
const props = defineProps({
  profileId: { type: String, default: '' },
  activeService: { type: String, default: 'overview' },
})
const emit = defineEmits(['add-connection', 'navigate'])

const { t } = useI18n()
const { apiFetch } = useApi()
const envStore = useEnvStore()

const LEVELS = [0, 1, 2, 3]
// Plans (#558): Free keeps agents at level 1; levels 2 and 3 are Pro. A stored higher level stays.
// Asked only once a connection's policy shows, so an empty view reads nothing.
const planRef = shallowRef(null)
const levelLocked = level => level > 1 && planRef.value?.value?.features?.agents === false
const GRANT_SQL = `CREATE USER 'kua_ro'@'%' IDENTIFIED BY '…';
GRANT PROCESS ON *.* TO 'kua_ro'@'%';
GRANT SELECT ON performance_schema.* TO 'kua_ro'@'%';
-- One per schema KUA shows: its structure, not its rows.
GRANT REFERENCES ON shop.* TO 'kua_ro'@'%';
-- Only for agents at level 2 (read rows) and EXPLAIN: what they may read.
-- GRANT SELECT ON shop.* TO 'kua_ro'@'%';`

const overview = ref(null)
const health = ref(null)
const policy = ref(null)
const loading = ref(false)
const error = ref('')
const errorCode = ref('unreachable')
const healthError = ref('')
const selectedSchema = ref('')
const selectedTable = ref('')
const schemaDetail = ref(null)
const schemaLoading = ref(false)
const schemaError = ref('')
const savingLevel = ref(false)
const levelError = ref('')
let sequence = 0

const headers = () => ({ headers: { 'X-Profile-Id': props.profileId } })
const readAt = computed(() => (props.activeService === 'health' ? health.value?.readAt : overview.value?.readAt) || overview.value?.readAt || '')

const ENGINE_LABELS = { mysql: 'MySQL', mariadb: 'MariaDB', postgres: 'PostgreSQL', sqlite: 'SQLite', mssql: 'SQL Server' }
// SQLite files (#549): one schema, the file's pages for health, agents at level 1 for now.
const isSqlite = computed(() => overview.value?.server?.engine === 'sqlite' || databaseEngineOf(props.profileId) === 'sqlite')
// Every level is offered on SQLite files since #549's level 3.
const levelSoon = () => false
const freeShare = computed(() => {
  const status = health.value?.status
  return status?.fileBytes ? Math.round(((status.freeBytes || 0) / status.fileBytes) * 100) : 0
})
const isPostgres = computed(() => overview.value?.server?.engine === 'postgres' || envStore.profiles.find(profile => profile.id === props.profileId)?.engine === 'postgres')
// SQL Server (#627): deadlocks and memory in health, its statements from the plan cache.
const isMssql = computed(() => overview.value?.server?.engine === 'mssql' || databaseEngineOf(props.profileId) === 'mssql')

function sectionMessage(section, name) {
  if (section.reason === 'performance_schema_off') return t('mysql.performanceSchemaOff')
  if (section.reason === 'statements_off') return t('databases.postgres.statementsOff')
  return t('mysql.sectionUnavailable', { section: t(`mysql.section.${name}`), reason: t(`mysql.error.${section.reason}`) })
}

const SectionState = (sectionProps) => {
  const { section, name } = sectionProps
  if (!section) return null
  if (!section.available) return h('p', { class: 'my-unavailable', 'data-test': 'mysql-unavailable' }, sectionMessage(section, name))
  if (!section.items?.length && section.items) return h('div', { class: 'empty-row' }, t(`mysql.empty.${name}`))
  return null
}
SectionState.props = { section: Object, name: String }

const sectionCount = section => (section?.available ? section.items.length : t('mysql.notRead'))
const totals = computed(() => (overview.value?.tables?.items || []).reduce((sum, table) => ({ data: sum.data + (table.dataBytes || 0), index: sum.index + (table.indexBytes || 0) }), { data: 0, index: 0 }))
const tablesOf = schema => (overview.value?.tables?.items || []).filter(table => table.schema === schema)
const selectedTableInfo = computed(() => tablesOf(selectedSchema.value).find(table => table.name === selectedTable.value) || null)
// The diagram takes plain lists; a section that could not be read draws without it.
const erSchema = computed(() => (schemaDetail.value ? {
  schema: schemaDetail.value.schema,
  columns: schemaDetail.value.columns?.available ? schemaDetail.value.columns.items : [],
  foreignKeys: schemaDetail.value.foreignKeys?.available ? schemaDetail.value.foreignKeys.items : [],
} : null))
const connectionsHigh = computed(() => {
  const status = health.value?.status
  return Boolean(status?.maxConnections && status.threadsConnected / status.maxConnections >= 0.8)
})

function bytes(value) {
  if (value === null || value === undefined) return '—'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let size = Number(value)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
  return `${size >= 10 || unit === 0 ? Math.round(size) : size.toFixed(1)} ${units[unit]}`
}
const rows = value => (value === null || value === undefined ? '—' : t('mysql.rows', { count: Number(value).toLocaleString() }))
const ms = value => (value === null || value === undefined ? '—' : value >= 1000 ? `${(value / 1000).toFixed(1)} s` : `${value} ms`)
function duration(seconds) {
  if (!seconds) return '—'
  const days = Math.floor(seconds / 86400)
  const hours = Math.floor((seconds % 86400) / 3600)
  return days ? `${days} d ${hours} h` : `${hours} h ${Math.floor((seconds % 3600) / 60)} min`
}

async function loadOverview(refresh = false) {
  if (!props.profileId) { overview.value = null; return }
  const current = ++sequence
  loading.value = true
  error.value = ''
  try {
    const result = await apiFetch(`/api/cloud/mysql/overview${refresh ? '?refresh=1' : ''}`, headers())
    // A late answer of another connection never lands on this one.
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
  if (!props.profileId) return
  const profileId = props.profileId
  healthError.value = ''
  try {
    const result = await apiFetch(`/api/cloud/mysql/health${refresh ? '?refresh=1' : ''}`, headers())
    if (profileId === props.profileId) health.value = result
  } catch (e) {
    if (profileId === props.profileId) { health.value = null; healthError.value = e.message }
  }
}

async function loadSchema(name, refresh = false) {
  if (!name) return
  const profileId = props.profileId
  schemaLoading.value = true
  schemaError.value = ''
  try {
    const result = await apiFetch(`/api/cloud/mysql/schemas/${encodeURIComponent(name)}${refresh ? '?refresh=1' : ''}`, headers())
    if (profileId === props.profileId && name === selectedSchema.value) schemaDetail.value = result
  } catch (e) {
    if (profileId === props.profileId && name === selectedSchema.value) { schemaDetail.value = null; schemaError.value = e.message }
  } finally {
    if (name === selectedSchema.value) schemaLoading.value = false
    nextTick(() => createIcons({ icons }))
  }
}

// One schema (a SQLite file's main, #549): Schemas and the diagram open it without asking.
watch(() => [props.activeService, overview.value], () => {
  const names = overview.value?.schemas?.available ? overview.value.schemas.items.map(item => item.name) : []
  if (['schemas', 'diagram'].includes(props.activeService) && !selectedSchema.value && names.length === 1) selectSchema(names[0])
})
function selectSchema(name) {
  if (name === selectedSchema.value) return
  selectedSchema.value = name
  selectedTable.value = ''
  schemaDetail.value = null
  loadSchema(name)
}

function refresh() {
  loadOverview(true)
  if (props.activeService === 'health') loadHealth(true)
  if (selectedSchema.value) loadSchema(selectedSchema.value, true)
}

// The level is a key of the profile (MYSQL_AI_LEVEL); the routes read it on every answer.
async function setLevel(level) {
  if (!props.profileId || savingLevel.value) return
  savingLevel.value = true
  levelError.value = ''
  try {
    const updated = await envStore.updateProfile(props.profileId, { keys: { MYSQL_AI_LEVEL: String(level) } })
    if (!updated) throw new Error(envStore.error || t('mysql.policy.saveFailed'))
    // A cached overview still carries the policy stored now, without another MySQL session.
    const answer = await apiFetch('/api/cloud/mysql/overview', headers())
    policy.value = answer.policy
  } catch (e) {
    levelError.value = e.message
  } finally {
    savingLevel.value = false
  }
}

function reset() {
  overview.value = null
  health.value = null
  policy.value = null
  selectedSchema.value = ''
  selectedTable.value = ''
  schemaDetail.value = null
}

watch(() => policy.value, value => { if (value && !planRef.value) planRef.value = usePlan().plan })

watch(() => props.profileId, () => {
  reset()
  loadOverview()
  if (props.activeService === 'health') loadHealth()
})
// The SQL editor mounts on its first visit and then stays, so its results survive a look elsewhere.
const sqlVisited = ref(props.activeService === 'sql')
watch(() => props.activeService, service => {
  if (service === 'sql') sqlVisited.value = true
  if (service === 'health' && !health.value) loadHealth()
  nextTick(() => createIcons({ icons }))
})
onMounted(() => {
  loadOverview()
  if (props.activeService === 'health') loadHealth()
})
defineExpose({ load: loadOverview })
</script>

<style scoped>
.mysql-view { padding: 16px; display: grid; gap: 12px; align-content: start; overflow: auto; }
.mysql-view .tab-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; align-content: start; overflow: visible; }
.mysql-view .tab-panel > h4 { margin: 8px 0 0; font-size: 13px; }
.my-toolbar { display: flex; align-items: center; gap: 12px; }
.my-toolbar h2 { margin: 0; font-size: 16px; display: inline-flex; align-items: center; gap: 8px; margin-right: auto; }
.my-toolbar h2 small { font-weight: 400; color: var(--text-dim); font-size: 12px; }
.my-cards { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 10px; }
.my-card { background: var(--bg-panel); border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; display: grid; gap: 2px; }
.my-card span, .my-card small { color: var(--text-dim); font-size: 12px; }
.my-card strong { font-size: 20px; }
.my-card.warn { border-color: var(--yellow); }
.my-unavailable { margin: 0; color: var(--yellow); font-size: 13px; }
.my-hint { font-size: 12px; margin: 0; }
.my-warn { color: var(--yellow); font-weight: 600; }
.my-policy { border: 1px solid var(--border); border-radius: 8px; padding: 12px; display: grid; gap: 8px; }
.my-policy header { display: flex; align-items: center; gap: 8px; }
.my-policy h3 { margin: 0; font-size: 14px; }
.my-level.locked { opacity: .7; }
.my-pro { font-size: 10px; font-weight: 700; padding: 0 5px; border-radius: 3px; border: 1px solid var(--yellow); color: var(--yellow); margin-left: 4px; }
.my-levels { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 8px; }
.my-level { display: grid; gap: 2px; padding: 8px; border: 1px solid var(--border); border-radius: 6px; cursor: pointer; font-size: 12px; }
.my-level.active { border-color: var(--accent); }
.my-level input { justify-self: start; }
.my-level small { color: var(--text-dim); }
.my-grant pre { background: var(--bg-panel); padding: 8px; border-radius: 6px; overflow: auto; }
.mysql-view .my-schemas { display: grid; grid-template-columns: minmax(220px, 280px) 1fr; gap: 12px; align-items: start; }
.my-tree { display: grid; gap: 2px; border: 1px solid var(--border); border-radius: 8px; padding: 6px; max-height: 70vh; overflow: auto; }
.my-tree-item { width: 100%; display: grid; grid-template-columns: 16px 1fr; column-gap: 6px; text-align: left; background: none; border: 0; padding: 4px 6px; border-radius: 4px; color: inherit; cursor: pointer; font-size: 13px; }
.my-tree-item small { grid-column: 2; color: var(--text-dim); font-size: 11px; }
.my-tree-item.active { background: var(--bg-panel); }
.my-tree-table { padding-left: 22px; }
.my-tree-item i, .my-tree-item svg { width: 14px; height: 14px; }
.my-detail { display: grid; gap: 8px; min-width: 0; }
.my-detail h4 { margin: 8px 0 0; font-size: 13px; }
.my-detail-title { margin: 0; font-size: 15px; }
.my-detail-title small { color: var(--text-dim); font-weight: 400; font-size: 12px; }
.mysql-view .my-inline { display: inline-flex; align-items: flex-start; gap: 4px; justify-self: start; }
.my-digest { width: 45%; max-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.alert-error { display: grid; gap: 4px; }
</style>
