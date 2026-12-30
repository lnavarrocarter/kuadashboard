<template>
  <div class="dbw" data-test="db-workspace">
    <!-- Connection tree: group → connection → schema → tables and views -->
    <aside class="dbw-tree" :aria-label="t('databases.workspace.tree')">
      <div class="dbw-tree-head">
        <input v-model="query" class="ctrl-input dbw-search" type="search" :placeholder="t('databases.workspace.filter')" data-test="dbw-filter" @keydown.esc="query = ''" />
        <button class="btn btn-icon" type="button" :title="t('mysql.addProfile')" data-test="dbw-add" @click="emit('add-connection')"><i data-lucide="plus-circle"></i></button>
      </div>
      <div class="dbw-tree-body" role="tree">
        <p v-if="!connections.length" class="empty-row" data-test="dbw-no-connections">
          {{ t('mysql.noProfile') }}
          <button class="btn sm primary" type="button" @click="emit('add-connection')">{{ t('mysql.addProfile') }}</button>
        </p>
        <p v-else-if="query && !tree.length" class="text-dim dbw-none" data-test="dbw-no-match">{{ t('databases.workspace.noMatch') }}</p>
        <div v-for="group in tree" :key="group.name" class="dbw-group" role="group">
          <div v-if="groupCount > 1 || group.name" class="dbw-group-name">{{ group.name || t('databases.noGroup') }}</div>
          <div v-for="item in group.connections" :key="item.profile.id" class="dbw-conn" role="treeitem" :aria-expanded="item.open">
            <button type="button" :class="['dbw-row', 'dbw-row-conn', { active: activeTab?.profileId === item.profile.id }]" :data-test="`dbw-conn-${item.profile.id}`"
              :title="connTitle(item)" @click="toggleConnection(item.profile.id)" @dblclick="newQuery(item.profile.id)" @contextmenu.prevent="connectionMenu($event, item.profile.id)">
              <i :data-lucide="item.open ? 'chevron-down' : 'chevron-right'" class="dbw-chev"></i>
              <span :class="['dbw-engine', `eng-${item.engine || 'unknown'}`]">{{ ENGINE_SHORT[item.engine] || 'DB' }}</span>
              <span class="dbw-name">{{ item.profile.name }}</span>
              <span v-if="item.production" class="dbw-prod" :title="t('mysql.policy.production')">PROD</span>
              <span :class="['dbw-dot', `st-${item.status}`]" :data-test="`dbw-status-${item.profile.id}`"></span>
            </button>
            <template v-if="item.open">
              <p v-if="item.status === 'loading'" class="dbw-note text-dim">{{ t('common.loading') }}</p>
              <p v-else-if="item.status === 'error'" class="dbw-note dbw-error" role="alert" :data-test="`dbw-error-${item.profile.id}`">
                {{ item.error }} <button class="btn sm" type="button" @click="loadConnection(item.profile.id, true)">{{ t('databases.workspace.retry') }}</button>
              </p>
              <div v-for="schema in item.schemas" :key="schema.name" class="dbw-schema" role="group">
                <button type="button" :class="['dbw-row', 'dbw-row-schema', { system: schema.system }]" :data-test="`dbw-schema-${item.profile.id}-${schema.name}`"
                  @click="toggleSchema(item.profile.id, schema.name)" @contextmenu.prevent="schemaMenu($event, item.profile.id, schema.name)">
                  <i :data-lucide="schema.open ? 'chevron-down' : 'chevron-right'" class="dbw-chev"></i>
                  <i :data-lucide="schema.open ? 'folder-open' : 'folder'" class="dbw-ico"></i>
                  <span class="dbw-name">{{ schema.name }}</span>
                  <small v-if="schema.loaded" class="dbw-count">{{ schema.tables.length }}</small>
                </button>
                <template v-if="schema.open">
                  <button v-for="table in schema.tables" :key="table.name" type="button"
                    :class="['dbw-row', 'dbw-row-table', { active: isActiveTable(item.profile.id, schema.name, table.name) }]"
                    :data-test="`dbw-table-${item.profile.id}-${schema.name}-${table.name}`" :title="tableTitle(table)"
                    @click="openItem(item.profile.id, schema.name, table.name)"
                    @contextmenu.prevent="tableMenu($event, item.profile.id, schema.name, table.name)">
                    <i :data-lucide="ITEM_ICONS[table.type] || 'table'" class="dbw-ico"></i>
                    <span class="dbw-name"><template v-for="(part, i) in mark(table.name)" :key="i"><b v-if="part.hit">{{ part.text }}</b><template v-else>{{ part.text }}</template></template></span>
                    <small v-if="table.estimatedRows != null" class="dbw-count">~{{ compact(table.estimatedRows) }}</small>
                  </button>
                  <p v-if="schema.loading" class="dbw-note text-dim">{{ t('common.loading') }}</p>
                  <p v-else-if="schema.error" class="dbw-note dbw-error" role="alert">{{ schema.error }}</p>
                  <p v-else-if="!schema.tables.length" class="dbw-note text-dim">{{ t(item.engine === 'mongo' ? 'databases.workspace.noCollections' : 'databases.workspace.noTables') }}</p>
                </template>
              </div>
            </template>
          </div>
        </div>
      </div>
      <p class="dbw-keys text-dim">{{ t('databases.workspace.keys') }}</p>
    </aside>

    <!-- Tabs: what is open, kept across restarts -->
    <section class="dbw-main">
      <div class="dbw-tabs" role="tablist" data-test="dbw-tabs" @wheel.passive="scrollTabs">
        <div v-for="tab in tabs" :key="tab.id" :class="['dbw-tab', { active: tab.id === activeId }]" role="tab" :aria-selected="tab.id === activeId"
          :data-test="`dbw-tab-${tab.id}`" :title="tabTitle(tab)" @click="activate(tab.id)" @mousedown.middle.prevent="requestClose(tab)">
          <i :data-lucide="KIND_ICONS[tab.kind]" class="dbw-ico"></i>
          <span class="dbw-tab-label">{{ tabLabel(tab) }}</span>
          <span v-if="pendingByTab[tab.id]" class="dbw-dirty" :data-test="`dbw-dirty-${tab.id}`" :title="t('databases.workspace.pending', { n: pendingByTab[tab.id] })">●</span>
          <button class="dbw-tab-close" type="button" :aria-label="t('databases.workspace.closeTab')" :data-test="`dbw-close-${tab.id}`" @click.stop="requestClose(tab)">✕</button>
        </div>
        <button v-if="newQueryTarget" class="btn btn-icon dbw-newtab" type="button" :title="t('databases.workspace.newQuery')" data-test="dbw-new-query" @click="newQuery(newQueryTarget)"><i data-lucide="plus"></i></button>
      </div>

      <div v-if="!tabs.length" class="dbw-welcome" data-test="dbw-welcome">
        <i data-lucide="database"></i>
        <p>{{ t('databases.workspace.welcome') }}</p>
        <ul class="dbw-shortcuts">
          <li><kbd>Ctrl</kbd>+<kbd>P</kbd> {{ t('databases.workspace.keyFind') }}</li>
          <li><kbd>Ctrl</kbd>+<kbd>Enter</kbd> {{ t('databases.workspace.keyRun') }}</li>
          <li><kbd>Ctrl</kbd>+<kbd>S</kbd> {{ t('databases.workspace.keySave') }}</li>
          <li><kbd>Ctrl</kbd>+<kbd>W</kbd> {{ t('databases.workspace.keyClose') }}</li>
          <li><kbd>Ctrl</kbd>+<kbd>Tab</kbd> {{ t('databases.workspace.keyNext') }}</li>
        </ul>
      </div>

      <template v-for="tab in tabs" :key="tab.id">
        <div v-if="visited.has(tab.id)" v-show="tab.id === activeId" class="dbw-panel" role="tabpanel" :data-test="`dbw-panel-${tab.id}`">
          <p v-if="!profileOf(tab.profileId)" class="empty-row" data-test="dbw-missing">{{ t('databases.workspace.missing') }}</p>
          <p v-else-if="connOf(tab.profileId).status === 'error'" class="alert-error" role="alert">{{ connOf(tab.profileId).error }}</p>
          <p v-else-if="connOf(tab.profileId).status !== 'ready'" class="text-dim">{{ t('common.loading') }}</p>
          <template v-else>
            <DocumentViewer v-if="tab.kind === 'data' && hasDocuments(tab.profileId)" :profile-id="tab.profileId" :engine="engineOf(tab.profileId)"
              :collection="tableInfo(tab)?.kind || tab.table" :namespace="tableInfo(tab)?.namespace || ''" :mode="overviewOf(tab.profileId).mode || ''" :title="tab.table"
              @structure="openStructure(tab.profileId, tab.schema, tab.table)" />
            <MysqlDataViewer v-else-if="tab.kind === 'data'" :ref="el => setViewer(tab.id, el)" :profile-id="tab.profileId" :engine="engineOf(tab.profileId)"
              :schemas="overviewOf(tab.profileId).schemas?.items || []" :tables="overviewOf(tab.profileId).tables?.items || []"
              :initial-schema="tab.schema" :initial-table="tab.table" locked @pending="count => setPending(tab.id, count)" />
            <MysqlSqlEditor v-else-if="tab.kind === 'sql'" :profile-id="tab.profileId" :engine="engineOf(tab.profileId)" :draft-id="tab.id"
              :schemas="editorSchemas(tab.profileId)" :tables="editorTables(tab.profileId)"
              :initial-schema="tab.schema || ''" :initial-text="tab.text || ''" />
            <!-- Redis, MongoDB, DynamoDB and Firestore (#547, #548, #550) open their own view: keys, collections or tables. -->
            <component :is="ENGINE_VIEWS[engineOf(tab.profileId)]" v-else-if="(tab.kind === 'engine' || tab.kind === 'overview') && notSql(tab.profileId)"
              :profile-id="tab.profileId" :active-service="tab.service || 'overview'" :focus="focusOf(tab)" @navigate="service => openSection(tab.profileId, service)" />
            <MysqlView v-else-if="tab.kind === 'overview'" :profile-id="tab.profileId" :active-service="tab.service || 'overview'" @navigate="service => openSection(tab.profileId, service)" />
            <template v-else>
              <p v-if="detailOf(tab).status === 'error'" class="alert-error" role="alert">{{ detailOf(tab).error }}</p>
              <p v-else-if="detailOf(tab).status !== 'ready'" class="text-dim">{{ t('common.loading') }}</p>
              <MysqlTableStructure v-else-if="tab.kind === 'structure'" :detail="detailOf(tab).detail" :schema="tab.schema" :table="tab.table" :info="tableInfo(tab)" />
              <MysqlErDiagram v-else-if="tab.kind === 'diagram' && tab.id === activeId" :schema="erSchema(tab)" :tables="tablesOf(tab.profileId, tab.schema).map(table => table.name)" />
            </template>
          </template>
        </div>
      </template>
    </section>

    <!-- Context menu -->
    <div v-if="menu" class="dbw-menu-backdrop" @click="menu = null" @contextmenu.prevent="menu = null">
      <ul class="dbw-menu" role="menu" :style="{ top: `${menu.y}px`, left: `${menu.x}px` }" data-test="dbw-menu" @click.stop>
        <li v-for="entry in menu.items" :key="entry.id" role="none">
          <button type="button" role="menuitem" :data-test="`dbw-menu-${entry.id}`" @click="menu = null; entry.run()">
            <i :data-lucide="entry.icon"></i> {{ entry.label }}
          </button>
        </li>
      </ul>
    </div>

    <!-- Ctrl+P: a table in any open connection -->
    <div v-if="finder.open" class="modal-overlay dbw-finder-overlay" data-test="dbw-finder" @click.self="finder.open = false">
      <div class="modal-box dbw-finder" role="dialog" aria-modal="true" :aria-label="t('databases.workspace.findTitle')">
        <input ref="finderInput" v-model="finder.query" class="ctrl-input" type="search" :placeholder="t('databases.workspace.findPlaceholder')" data-test="dbw-finder-input"
          @keydown.down.prevent="moveFinder(1)" @keydown.up.prevent="moveFinder(-1)" @keydown.enter.prevent="pickFinder(finderItems[finder.active], $event.shiftKey)" @keydown.esc.prevent="finder.open = false" />
        <ul class="dbw-finder-list" role="listbox">
          <li v-for="(entry, index) in finderItems" :key="entry.key" role="option" :aria-selected="index === finder.active"
            :class="{ active: index === finder.active }" :data-test="`dbw-find-${entry.key}`" @mouseenter="finder.active = index" @click="pickFinder(entry, $event.shiftKey)">
            <template v-if="entry.load">
              <i data-lucide="refresh-cw" class="dbw-ico"></i> <span>{{ t('databases.workspace.findLoad', { name: entry.name }) }}</span>
            </template>
            <template v-else>
              <i :data-lucide="ITEM_ICONS[entry.type] || 'table'" class="dbw-ico"></i>
              <span class="dbw-name">{{ entry.table }}</span>
              <small class="text-dim">{{ entry.schema }} · {{ entry.name }}</small>
            </template>
          </li>
          <li v-if="!finderItems.length" class="text-dim dbw-none">{{ t('databases.workspace.noMatch') }}</li>
        </ul>
        <p class="dbw-finder-hint text-dim">{{ t('databases.workspace.findHint') }}</p>
      </div>
    </div>

    <!-- A tab with pending changes asks before it closes -->
    <div v-if="closing" class="modal-overlay" data-test="dbw-close-confirm" @click.self="closing = null">
      <div class="modal-box dbw-confirm" role="alertdialog" aria-modal="true">
        <div class="modal-header"><span>{{ t('databases.workspace.closeTitle') }}</span></div>
        <div class="modal-body"><p>{{ t('databases.workspace.closeBody', { table: tabLabel(closing), n: pendingByTab[closing.id] }) }}</p></div>
        <div class="modal-footer">
          <button class="btn" type="button" data-test="dbw-close-cancel" @click="closing = null">{{ t('common.cancel') }}</button>
          <button class="btn danger" type="button" data-test="dbw-close-discard" @click="closeTab(closing.id); closing = null">{{ t('databases.workspace.discard') }}</button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { collectionQuery } from '../../utils/firestoreText'
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { inOverview } from '../../utils/databaseSections'
import { useI18n } from '../../composables/useI18n'
import { useEnvStore } from '../../stores/useEnvStore'
import DocumentViewer from './DocumentViewer.vue'
import MysqlDataViewer from './MysqlDataViewer.vue'
import MysqlErDiagram from './MysqlErDiagram.vue'
import MysqlSqlEditor from './MysqlSqlEditor.vue'
import { collectionRef } from '../../utils/mongoText'
import MysqlTableStructure from './MysqlTableStructure.vue'
import MysqlView from './MysqlView.vue'
import DynamoView from './DynamoView.vue'
import FirestoreView from './FirestoreView.vue'
import MongoView from './MongoView.vue'
import RedisView from './RedisView.vue'
import { databaseEngineOf, refreshDatabaseEngines } from '../../composables/useDatabaseEngines'

// Databases workspace (#560): every connection in one tree, and what the person opens in tabs that
// come back after a restart. It reads only what the other sections read: the overview and the
// structure of a schema; rows go through the viewer and the SQL editor, desktop-only as before.
const props = defineProps({
  // The workspace is on screen: its shortcuts listen only then.
  active: { type: Boolean, default: true },
})
const emit = defineEmits(['add-connection', 'edit-connection'])

const { t } = useI18n()
const { apiFetch } = useApi()
const envStore = useEnvStore()

const STORAGE_KEY = 'kua.dbWorkspace'
const SYSTEM = new Set(['information_schema', 'performance_schema', 'mysql', 'sys', 'pg_catalog'])
const ENGINE_SHORT = { mssql: 'MS', mysql: 'MY', mariadb: 'MA', postgres: 'PG', redis: 'RD', valkey: 'VK', mongo: 'MG', sqlite: 'SL', dynamodb: 'DY', firestore: 'FS' }
const ENGINE_LABELS = { mssql: 'SQL Server', mysql: 'MySQL', mariadb: 'MariaDB', postgres: 'PostgreSQL', redis: 'Redis', valkey: 'Valkey', mongo: 'MongoDB', sqlite: 'SQLite', dynamodb: 'DynamoDB', firestore: 'Firestore' }
const KIND_ICONS = { data: 'table', structure: 'columns-3', sql: 'file-code', diagram: 'network', overview: 'layout-dashboard', engine: 'layout-list' }
// Engines without SQL show their own view in a tab, on the item picked in the tree.
const ENGINE_VIEWS = { redis: RedisView, valkey: RedisView, mongo: MongoView, dynamodb: DynamoView, firestore: FirestoreView }
const ENGINE_SERVICE = { redis: 'keys', valkey: 'keys', mongo: 'collections', dynamodb: 'tables', firestore: 'collections' }
const ITEM_ICONS = { view: 'eye', collection: 'braces', dynamodb: 'rows-3', keyspace: 'key-round' }
const KINDS = new Set(Object.keys(KIND_ICONS))

const query = ref('')
const tabs = ref([])
const activeId = ref('')
const expanded = reactive(new Set())
const visited = reactive(new Set())
const conns = reactive({}) // profileId → { status, overview, error }
const details = reactive({}) // `${profileId}/${schema}` → { status, detail, error }
const pendingByTab = reactive({})
const viewers = {}
const menu = ref(null)
const closing = ref(null)
const finder = reactive({ open: false, query: '', active: 0 })
const finderInput = ref(null)

const connections = computed(() => envStore.mysqlProfiles)
const profileOf = id => connections.value.find(profile => profile.id === id) || null
const connOf = id => conns[id] || { status: 'idle' }
const overviewOf = id => conns[id]?.overview || {}
// The engine is known from the list of connections before (or without) an overview.
const engineOf = id => overviewOf(id).server?.engine || databaseEngineOf(id) || 'mysql'
const notSql = id => Boolean(ENGINE_VIEWS[engineOf(id)])
// Engines whose items open in the document viewer: a grid and JSON, paged, with what each page cost.
const hasDocuments = id => ['dynamodb', 'firestore'].includes(engineOf(id))
// Connections with a query editor (#560; MongoDB #623; Redis and Valkey #624).
const isRedisEngine = id => ['redis', 'valkey'].includes(engineOf(id))
const hasEditor = id => overviewOf(id).mode !== 'datastore' && (!notSql(id) || ['mongo', 'dynamodb', 'firestore'].includes(engineOf(id)) || isRedisEngine(id))
// What the editor completes from: SQL schemas and tables; MongoDB databases and the collections read
// so far; Redis its numbered databases (db0, db1…), with no tables.
const editorSchemas = id => (engineOf(id) === 'mongo' ? schemasOf(id).map(item => ({ name: item.name }))
  : isRedisEngine(id) ? tablesOf(id, 'keyspace').map(item => ({ name: item.name }))
    : ['dynamodb', 'firestore'].includes(engineOf(id)) ? schemasOf(id).map(item => ({ name: item.name }))
      : overviewOf(id).schemas?.items || [])
// DynamoDB (#625): each table of the region with its key and indexes, for completion and the scan check.
const dynamoEditorTables = id => {
  const region = schemasOf(id)[0]?.name || ''
  return (overviewOf(id).tables?.items || []).filter(item => item.available !== false)
    .map(item => ({ schema: region, name: item.name, type: 'dynamodb', partition: item.partition || null, sort: item.sort || null, globalIndexes: item.globalIndexes || [], localIndexes: item.localIndexes || [] }))
}
// Firestore (#626): each root collection with the fields its composite indexes and TTL policies name.
const firestoreEditorTables = id => {
  const overview = overviewOf(id)
  const database = schemasOf(id)[0]?.name || '(default)'
  return (overview.collections?.items || []).map(item => ({
    schema: database, name: item.name, type: 'collection',
    fields: [...new Set([...(overview.indexes?.items || []).filter(index => index.group === item.name).flatMap(index => (index.fields || []).map(field => field.field)), ...(item.ttl || [])])].filter(field => field && field !== '__name__'),
  }))
}
const editorTables = id => (engineOf(id) === 'mongo' ? schemasOf(id).flatMap(item => item.tables) : isRedisEngine(id) ? [] : engineOf(id) === 'dynamodb' ? dynamoEditorTables(id) : engineOf(id) === 'firestore' ? firestoreEditorTables(id) : overviewOf(id).tables?.items || [])
/** The first query of a DynamoDB table: by its partition key, so it runs as a Query. */
function dynamoQueryText(id, table) {
  const key = (overviewOf(id).tables?.items || []).find(item => item.name === table)?.partition?.name
  const name = `"${table.replace(/"/g, '""')}"`
  return key ? `SELECT *\nFROM ${name}\nWHERE "${key.replace(/"/g, '""')}" = '';` : `SELECT *\nFROM ${name};`
}

/**
 * The tree of one connection, the same shape for every engine: schemas and their items. SQL
 * engines have schemas and tables; MongoDB databases and their collections (read when a database
 * opens); DynamoDB one region with its tables; Redis its numbered databases.
 */
function schemasOf(id) {
  const overview = overviewOf(id)
  const engine = engineOf(id)
  if (engine === 'mongo') {
    return (overview.databases || []).map(db => {
      const detail = details[`${id}/${db.name}`]
      return { name: db.name, system: Boolean(db.system), lazy: true, loaded: detail?.status === 'ready', loading: detail?.status === 'loading', error: detail?.status === 'error' ? detail.error : '',
        tables: (detail?.detail?.collections || []).map(item => ({ schema: db.name, name: item.name, type: 'collection', estimatedRows: item.count ?? null })) }
    })
  }
  if (engine === 'dynamodb') {
    const region = overview.server?.region || 'tables'
    return [{ name: region, system: false, loaded: true, tables: (overview.tables?.items || []).map(item => ({ schema: region, name: item.name, type: 'dynamodb', estimatedRows: item.items ?? null })) }]
  }
  if (engine === 'firestore') {
    const database = overview.server?.database || '(default)'
    return [{ name: database, system: false, loaded: true, tables: (overview.collections?.items || []).map(item => ({ schema: database, name: item.name, type: 'collection', estimatedRows: null, kind: item.kind, namespace: item.namespace })) }]
  }
  if (ENGINE_VIEWS[engine]) {
    // Redis: the databases that hold keys, and the connection's own even when it is empty.
    const used = new Map((overview.keyspace || []).map(item => [Number(item.db), item.keys ?? null]))
    const own = Number.parseInt(profileOf(id)?.db ?? '0', 10) || 0
    if (!used.has(own)) used.set(own, 0)
    const dbs = [...used.entries()].sort(([a], [b]) => a - b)
    return [{ name: 'keyspace', system: false, loaded: true, tables: dbs.map(([db, keys]) => ({ schema: 'keyspace', name: `db${db}`, type: 'keyspace', estimatedRows: keys })) }]
  }
  return (overview.schemas?.items || []).map(schema => ({ name: schema.name, system: SYSTEM.has(schema.name), loaded: true, tables: (overview.tables?.items || []).filter(table => table.schema === schema.name) }))
}
const tablesOf = (id, schema) => schemasOf(id).find(item => item.name === schema)?.tables || []
const activeTab = computed(() => tabs.value.find(tab => tab.id === activeId.value) || null)
const newQueryTarget = computed(() => {
  const id = activeTab.value?.profileId || (connections.value.length === 1 ? connections.value[0].id : '')
  return id && hasEditor(id) ? id : ''
})

// ── The tree ─────────────────────────────────────────────────────────────────
const needle = computed(() => query.value.trim().toLowerCase())
const groupCount = computed(() => new Set(connections.value.map(profile => profile.category || '')).size)
const tree = computed(() => {
  const filter = needle.value
  const byGroup = new Map()
  for (const profile of connections.value) {
    const conn = connOf(profile.id)
    const overview = conn.overview
    const nameHit = !filter || profile.name.toLowerCase().includes(filter)
    const schemas = (overview ? schemasOf(profile.id) : []).map(schema => {
      const all = schema.tables
      const tables = filter && !nameHit ? all.filter(table => table.name.toLowerCase().includes(filter) || schema.name.toLowerCase() === filter) : all
      const key = `${profile.id}/${schema.name}`
      return { ...schema, tables, open: filter ? tables.length > 0 && !nameHit : expanded.has(key) }
    }).filter(schema => !filter || nameHit || schema.tables.length)
      .sort((a, b) => a.system - b.system || a.name.localeCompare(b.name))
    if (filter && !nameHit && !schemas.length) continue
    const item = {
      profile, schemas, status: conn.status, error: conn.error || '',
      engine: engineOf(profile.id), production: Boolean(overview?.policy?.production),
      open: filter && !nameHit ? true : expanded.has(profile.id),
    }
    const group = profile.category || ''
    if (!byGroup.has(group)) byGroup.set(group, [])
    byGroup.get(group).push(item)
  }
  return [...byGroup.entries()]
    .sort(([a], [b]) => (a === '') - (b === '') || a.localeCompare(b))
    .map(([name, items]) => ({ name, connections: items.sort((x, y) => x.profile.name.localeCompare(y.profile.name)) }))
})

// The part of a table name the filter matched, in bold.
function mark(name) {
  const filter = needle.value
  const at = filter ? name.toLowerCase().indexOf(filter) : -1
  if (at < 0) return [{ text: name }]
  return [{ text: name.slice(0, at) }, { text: name.slice(at, at + filter.length), hit: true }, { text: name.slice(at + filter.length) }].filter(part => part.text)
}
const compact = value => (value >= 1e6 ? `${(value / 1e6).toFixed(1)}M` : value >= 1e3 ? `${(value / 1e3).toFixed(1)}k` : String(value))
const connTitle = item => [item.profile.name, ENGINE_LABELS[item.engine], overviewOf(item.profile.id).server?.version, item.error].filter(Boolean).join(' · ')
const tableTitle = table => [table.name, table.type === 'view' ? t('databases.data.view') : '', table.estimatedRows != null ? t('mysql.rows', { count: table.estimatedRows.toLocaleString() }) : ''].filter(Boolean).join(' · ')
const isActiveTable = (id, schema, table) => activeTab.value?.profileId === id && activeTab.value?.schema === schema && activeTab.value?.table === table

async function loadConnection(id, refresh = false) {
  if (!id || (!refresh && ['loading', 'ready'].includes(conns[id]?.status))) return
  conns[id] = { ...(conns[id] || {}), status: 'loading', error: '' }
  try {
    const overview = await apiFetch(`/api/cloud/mysql/overview${refresh ? '?refresh=1' : ''}`, { headers: { 'X-Profile-Id': id } })
    conns[id] = { status: 'ready', overview, error: '' }
    // MongoDB databases left open (or refreshed) read their collections again.
    if (engineOf(id) === 'mongo') for (const key of expanded) if (key.startsWith(`${id}/`)) loadDetail({ profileId: id, schema: key.slice(id.length + 1) })
  } catch (e) {
    conns[id] = { status: 'error', overview: null, error: e.message }
  }
}
function toggle(key) {
  if (expanded.has(key)) expanded.delete(key)
  else expanded.add(key)
}
function toggleSchema(id, schema) {
  const key = `${id}/${schema}`
  toggle(key)
  // A MongoDB database reads its collections when it opens.
  if (expanded.has(key) && engineOf(id) === 'mongo') loadDetail({ profileId: id, schema })
}
/** An item of the tree: rows of a table, or the engine's own view on a collection, table or Redis database. */
function openItem(id, schema, table) {
  if (notSql(id) && !hasDocuments(id)) openStructure(id, schema, table)
  else openTab({ kind: 'data', profileId: id, schema, table })
}
/** The structure of an item: its own tab in SQL, the engine's view on it otherwise. */
function openStructure(id, schema, table) {
  if (notSql(id)) openTab({ kind: 'engine', profileId: id, service: ENGINE_SERVICE[engineOf(id)], schema, table })
  else openTab({ kind: 'structure', profileId: id, schema, table })
}
/** A section of a connection. Its overview is one tab: the summary, health and advisor switch inside it. */
function openSection(id, service) {
  if (!inOverview(service)) return openTab({ kind: 'engine', profileId: id, service })
  const open = tabs.value.find(tab => tab.kind === 'overview' && tab.profileId === id)
  if (!open) return openTab({ kind: 'overview', profileId: id, service })
  open.service = service
  activate(open.id)
}
function focusOf(tab) {
  if (tab.kind !== 'engine' || !tab.table) return null
  const engine = engineOf(tab.profileId)
  if (engine === 'mongo') return { database: tab.schema, collection: tab.table }
  if (engine === 'dynamodb') return { table: tab.table }
  if (engine === 'firestore') return { collection: tab.table }
  return { db: Number.parseInt(String(tab.table).replace(/^db/, ''), 10) || 0 }
}
function toggleConnection(id) {
  toggle(id)
  if (expanded.has(id)) loadConnection(id)
}
function refreshConnection(id) {
  for (const key of Object.keys(details)) if (key.startsWith(`${id}/`)) delete details[key]
  loadConnection(id, true)
}

// ── The structure of a schema, for structure and diagram tabs ───────────────
const detailKey = tab => `${tab.profileId}/${tab.schema}`
const detailOf = tab => details[detailKey(tab)] || { status: 'idle' }
async function loadDetail(tab) {
  const key = detailKey(tab)
  if (details[key] && details[key].status !== 'error') return
  details[key] = { status: 'loading' }
  try {
    const detail = await apiFetch(`/api/cloud/mysql/schemas/${encodeURIComponent(tab.schema)}`, { headers: { 'X-Profile-Id': tab.profileId } })
    details[key] = { status: 'ready', detail }
  } catch (e) {
    details[key] = { status: 'error', error: e.message }
  }
}
const tableInfo = tab => tablesOf(tab.profileId, tab.schema).find(table => table.name === tab.table) || null
function erSchema(tab) {
  const detail = detailOf(tab).detail
  return { schema: tab.schema, columns: detail.columns?.available ? detail.columns.items : [], foreignKeys: detail.foreignKeys?.available ? detail.foreignKeys.items : [] }
}

// ── Tabs ─────────────────────────────────────────────────────────────────────
// Engine tabs also carry their section; the others keep the ids saved before it existed.
const tabKey = tab => (tab.kind === 'sql' ? tab.id : [tab.kind, tab.profileId, ...(tab.kind === 'engine' ? [tab.service || ''] : []), tab.schema || '', tab.table || ''].join(':'))
let sequence = 0
const newId = () => `q${Date.now().toString(36)}${(sequence++).toString(36)}`

function openTab(spec) {
  const wanted = { ...spec, id: spec.kind === 'sql' ? newId() : '' }
  const existing = spec.kind === 'sql' ? null : tabs.value.find(tab => tabKey(tab) === tabKey(wanted))
  if (existing) return activate(existing.id)
  wanted.id = wanted.id || tabKey(wanted)
  const at = tabs.value.findIndex(tab => tab.id === activeId.value)
  tabs.value.splice(at < 0 ? tabs.value.length : at + 1, 0, wanted)
  activate(wanted.id)
}
function activate(id) {
  const tab = tabs.value.find(item => item.id === id)
  if (!tab) return
  activeId.value = id
  visited.add(id)
  loadConnection(tab.profileId)
  if ((tab.kind === 'structure' || tab.kind === 'diagram') && !notSql(tab.profileId)) loadDetail(tab)
}
function newQuery(profileId, schema = '', text = '') {
  if (!profileId || !hasEditor(profileId)) return
  const count = tabs.value.filter(tab => tab.kind === 'sql' && tab.profileId === profileId).length
  openTab({ kind: 'sql', profileId, schema, text, number: count + 1 })
}
function requestClose(tab) {
  if (pendingByTab[tab.id]) closing.value = tab
  else closeTab(tab.id)
}
function closeTab(id) {
  const index = tabs.value.findIndex(tab => tab.id === id)
  if (index < 0) return
  const [tab] = tabs.value.splice(index, 1)
  visited.delete(id)
  delete pendingByTab[id]
  delete viewers[id]
  // A closed query leaves no draft behind; the history of the connection stays.
  // The editor saves its draft as it unmounts, so the draft goes after that.
  if (tab.kind === 'sql') nextTick(() => { try { localStorage.removeItem(`kua.sqlEditor.draft.${tab.profileId}.${tab.id}`) } catch { /* local only */ } })
  if (activeId.value === id) {
    const next = tabs.value[Math.min(index, tabs.value.length - 1)]
    activeId.value = ''
    if (next) activate(next.id)
  }
}
function cycleTab(step) {
  if (tabs.value.length < 2) return
  const index = tabs.value.findIndex(tab => tab.id === activeId.value)
  activate(tabs.value[(index + step + tabs.value.length) % tabs.value.length].id)
}
const setViewer = (id, el) => { if (el) viewers[id] = el }
function setPending(id, count) {
  if (count) pendingByTab[id] = count
  else delete pendingByTab[id]
}
function tabLabel(tab) {
  if (tab.kind === 'sql') return t('databases.workspace.queryTab', { n: tab.number || 1 })
  if (tab.kind === 'overview') return t('databases.workspace.sectionTab', { section: t('sidebar.overview'), name: profileOf(tab.profileId)?.name || '' })
  if (tab.kind === 'diagram') return t('databases.workspace.diagramTab', { schema: tab.schema })
  if (tab.kind === 'structure') return t('databases.workspace.structureTab', { table: tab.table })
  if (tab.kind === 'engine') {
    if (!tab.table) return t('databases.workspace.sectionTab', { section: t(SECTION_LABELS[tab.service] || 'databases.workspace.section'), name: profileOf(tab.profileId)?.name || '' })
    return engineOf(tab.profileId) === 'mongo' ? `${tab.schema}.${tab.table}` : tab.table
  }
  return tab.table
}
const tabTitle = tab => [profileOf(tab.profileId)?.name || t('databases.workspace.missing'), tab.schema && tab.table ? `${tab.schema}.${tab.table}` : tab.schema].filter(Boolean).join(' · ')
function scrollTabs(event) { if (event.deltaY) event.currentTarget.scrollLeft += event.deltaY }

// ── Context menus ────────────────────────────────────────────────────────────
function openMenu(event, items) {
  const x = Math.min(event.clientX, window.innerWidth - 220)
  const y = Math.min(event.clientY, window.innerHeight - items.length * 30 - 16)
  menu.value = { x, y, items }
}
const copy = text => navigator.clipboard?.writeText(text).catch(() => {})
const quote = (id, name) => (engineOf(id) === 'mssql' ? `[${name.replace(/]/g, ']]')}]` : ['postgres', 'sqlite'].includes(engineOf(id)) ? `"${name.replace(/"/g, '""')}"` : `\`${name.replace(/`/g, '``')}\``)
const SECTION_LABELS = { keys: 'databases.redis.keysSection', collections: 'databases.mongo.collectionsSection', tables: 'databases.dynamo.tablesSection', changes: 'mysql.section.changes' }
function tableMenu(event, id, schema, table) {
  if (notSql(id)) {
    return openMenu(event, [
      ...(hasDocuments(id) ? [
        { id: 'data', icon: 'table', label: t('databases.workspace.openData'), run: () => openItem(id, schema, table) },
        { id: 'structure', icon: 'columns-3', label: t('databases.workspace.openStructure'), run: () => openStructure(id, schema, table) },
      ] : [{ id: 'open', icon: 'layout-list', label: t('databases.workspace.open'), run: () => openItem(id, schema, table) }]),
      ...(engineOf(id) === 'mongo' ? [{ id: 'query', icon: 'file-code', label: t('databases.workspace.queryCollection'), run: () => newQuery(id, schema, `${collectionRef(table)}.find({})\n  .limit(100)`) }] : []),
      // Redis (#624): a database of the keyspace opens a query tab in that database.
      ...(isRedisEngine(id) ? [{ id: 'query', icon: 'file-code', label: t('databases.workspace.queryKeyspace'), run: () => newQuery(id, table, 'SCAN 0 MATCH * COUNT 100') }] : []),
      // DynamoDB (#625): a PartiQL SELECT on the table, by its partition key.
      ...(engineOf(id) === 'dynamodb' ? [{ id: 'query', icon: 'file-code', label: t('databases.workspace.queryTable'), run: () => newQuery(id, schema, dynamoQueryText(id, table)) }] : []),
      // Firestore (#626): a chained read of the collection.
      ...(engineOf(id) === 'firestore' && overviewOf(id).mode !== 'datastore' ? [{ id: 'query', icon: 'file-code', label: t('databases.workspace.queryCollection'), run: () => newQuery(id, schema, collectionQuery(table)) }] : []),
      { id: 'copy', icon: 'copy', label: t('databases.workspace.copyName'), run: () => copy(engineOf(id) === 'mongo' ? `${schema}.${table}` : table) },
    ])
  }
  openMenu(event, [
    { id: 'data', icon: 'table', label: t('databases.workspace.openData'), run: () => openTab({ kind: 'data', profileId: id, schema, table }) },
    { id: 'structure', icon: 'columns-3', label: t('databases.workspace.openStructure'), run: () => openTab({ kind: 'structure', profileId: id, schema, table }) },
    { id: 'query', icon: 'file-code', label: t('databases.workspace.queryTable'), run: () => newQuery(id, schema, engineOf(id) === 'mssql' ? `SELECT TOP 100 *\nFROM ${quote(id, schema)}.${quote(id, table)};` : `SELECT *\nFROM ${quote(id, table)}\nLIMIT 100;`) },
    { id: 'copy', icon: 'copy', label: t('databases.workspace.copyName'), run: () => copy(`${schema}.${table}`) },
  ])
}
function schemaMenu(event, id, schema) {
  if (notSql(id)) {
    return openMenu(event, [
      ...(hasEditor(id) ? [{ id: 'query', icon: 'file-code', label: t('databases.workspace.newQuery'), run: () => newQuery(id, schema) }] : []),
      { id: 'copy', icon: 'copy', label: t('databases.workspace.copyName'), run: () => copy(schema) },
    ])
  }
  openMenu(event, [
    { id: 'query', icon: 'file-code', label: t('databases.workspace.newQuery'), run: () => newQuery(id, schema) },
    { id: 'diagram', icon: 'network', label: t('databases.workspace.openDiagram'), run: () => openTab({ kind: 'diagram', profileId: id, schema }) },
    { id: 'copy', icon: 'copy', label: t('databases.workspace.copyName'), run: () => copy(schema) },
  ])
}
function connectionMenu(event, id) {
  if (notSql(id)) {
    return openMenu(event, [
      ...(hasEditor(id) ? [{ id: 'query', icon: 'file-code', label: t('databases.workspace.newQuery'), run: () => newQuery(id) }] : []),
      { id: 'overview', icon: 'layout-dashboard', label: t('databases.workspace.openOverview'), run: () => openSection(id, 'overview') },
      { id: 'refresh', icon: 'refresh-cw', label: t('mysql.refresh'), run: () => refreshConnection(id) },
      { id: 'edit', icon: 'pencil', label: t('databases.editConnection'), run: () => emit('edit-connection', id) },
    ])
  }
  openMenu(event, [
    { id: 'query', icon: 'file-code', label: t('databases.workspace.newQuery'), run: () => newQuery(id) },
    { id: 'overview', icon: 'layout-dashboard', label: t('databases.workspace.openOverview'), run: () => openSection(id, 'overview') },
    { id: 'refresh', icon: 'refresh-cw', label: t('mysql.refresh'), run: () => refreshConnection(id) },
    { id: 'edit', icon: 'pencil', label: t('databases.editConnection'), run: () => emit('edit-connection', id) },
  ])
}

// ── Ctrl+P ───────────────────────────────────────────────────────────────────
const finderItems = computed(() => {
  const filter = finder.query.trim().toLowerCase()
  const found = []
  const idle = []
  for (const profile of connections.value) {
    const conn = connOf(profile.id)
    if (conn.status !== 'ready') { idle.push(profile); continue }
    for (const table of schemasOf(profile.id).flatMap(schema => schema.tables)) {
      const name = table.name.toLowerCase()
      const full = `${table.schema}.${table.name}`.toLowerCase()
      const rank = !filter ? 2 : name.startsWith(filter) ? 0 : name.includes(filter) ? 1 : full.includes(filter) ? 2 : -1
      if (rank >= 0) found.push({ key: `${profile.id}:${table.schema}.${table.name}`, profileId: profile.id, name: profile.name, schema: table.schema, table: table.name, type: table.type, rank, system: SYSTEM.has(table.schema) })
    }
  }
  found.sort((a, b) => a.rank - b.rank || a.system - b.system || a.table.localeCompare(b.table))
  const loaders = idle.filter(profile => !filter || profile.name.toLowerCase().includes(filter) || found.length < 5)
    .map(profile => ({ key: `load:${profile.id}`, load: true, profileId: profile.id, name: profile.name }))
  return [...found.slice(0, 50), ...loaders]
})
function openFinder() {
  finder.open = true
  finder.query = ''
  finder.active = 0
  nextTick(() => { finderInput.value?.focus(); createIcons({ icons }) })
}
function moveFinder(step) {
  const count = finderItems.value.length
  if (count) finder.active = (finder.active + step + count) % count
}
function pickFinder(entry, structure = false) {
  if (!entry) return
  if (entry.load) { loadConnection(entry.profileId); return }
  finder.open = false
  expanded.add(entry.profileId)
  if (structure) openStructure(entry.profileId, entry.schema, entry.table)
  else openItem(entry.profileId, entry.schema, entry.table)
}
watch(() => finder.query, () => { finder.active = 0 })

// ── Shortcuts ────────────────────────────────────────────────────────────────
function onKeydown(event) {
  if (!props.active) return
  const mod = event.ctrlKey || event.metaKey
  if (event.key === 'Escape' && menu.value) { menu.value = null; return }
  if (!mod) return
  const key = event.key.toLowerCase()
  if (key === 'p' && !event.shiftKey) { event.preventDefault(); openFinder(); return }
  if (key === 'w' && activeTab.value) { event.preventDefault(); requestClose(activeTab.value); return }
  if (key === 'tab') { event.preventDefault(); cycleTab(event.shiftKey ? -1 : 1); return }
  if (key === 's') {
    // The grid handles its own Ctrl+S when it has the focus.
    if (event.defaultPrevented) return
    event.preventDefault()
    if (activeTab.value?.kind === 'data') viewers[activeTab.value.id]?.save()
  }
}

// ── Kept on this computer ────────────────────────────────────────────────────
function restore() {
  let saved = null
  try { saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null') } catch { saved = null }
  if (!saved || !Array.isArray(saved.tabs)) return
  let active = saved.active
  const overviews = new Set()
  // Health and the advisor were tabs of their own: they come back as the overview, on that section.
  const known = saved.tabs.flatMap(tab => {
    if (!tab || !(tab.kind === 'health' || tab.kind === 'overview' || (tab.kind === 'engine' && !tab.table && inOverview(tab.service)))) return [tab]
    const id = tabKey({ kind: 'overview', profileId: tab.profileId })
    if (active === tab.id) active = id
    if (overviews.has(id)) return []
    overviews.add(id)
    return [{ ...tab, id, kind: 'overview', service: tab.kind === 'health' ? 'health' : inOverview(tab.service) ? tab.service : 'overview' }]
  })
  tabs.value = known.filter(tab => tab && KINDS.has(tab.kind) && typeof tab.id === 'string' && typeof tab.profileId === 'string')
    .map(({ id, kind, profileId, service, schema, table, number }) => ({ id, kind, profileId, ...(typeof service === 'string' ? { service } : {}), schema: schema || '', table: table || '', number }))
  for (const key of Array.isArray(saved.expanded) ? saved.expanded : []) if (typeof key === 'string') expanded.add(key)
  const current = tabs.value.find(tab => tab.id === active) || tabs.value[0]
  if (current) activate(current.id)
  for (const key of expanded) if (!key.includes('/')) loadConnection(key)
}
function persist() {
  const state = { tabs: tabs.value.map(({ id, kind, profileId, service, schema, table, number }) => ({ id, kind, profileId, service, schema, table, number })), active: activeId.value, expanded: [...expanded] }
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(state)) } catch { /* this computer's convenience only */ }
}
watch([tabs, activeId, () => expanded.size], persist, { deep: true })
watch(() => props.active, on => { if (on && activeTab.value) loadConnection(activeTab.value.profileId) })

onMounted(() => {
  // The engine of each connection, before its overview arrives (or when it fails).
  refreshDatabaseEngines()
  restore()
  window.addEventListener('keydown', onKeydown)
  nextTick(() => createIcons({ icons }))
})
onBeforeUnmount(() => window.removeEventListener('keydown', onKeydown))
watch([tree, tabs, activeId, menu, () => finder.open, finderItems, closing, () => Object.keys(pendingByTab).length], () => nextTick(() => createIcons({ icons })), { deep: true })
</script>

<style scoped>
.dbw { display: grid; grid-template-columns: auto minmax(0, 1fr); grid-template-rows: minmax(0, 1fr); gap: 0; flex: 1; min-height: 0; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; font-variant-ligatures: none; }
.dbw-tree { width: 280px; min-width: 200px; max-width: 520px; resize: horizontal; overflow: hidden; display: flex; flex-direction: column; border-right: 1px solid var(--border); background: var(--bg-panel); }
.dbw-tree-head { display: flex; gap: 6px; padding: 8px; border-bottom: 1px solid var(--border); }
.dbw-search { flex: 1; min-width: 0; font-size: 12px; }
.dbw-tree-body { flex: 1; overflow: auto; padding: 4px 0 8px; }
.dbw-group-name { padding: 8px 10px 2px; font-size: 10px; letter-spacing: .06em; text-transform: uppercase; color: var(--text-dim); }
.dbw-row { width: 100%; display: flex; align-items: center; gap: 5px; background: none; border: 0; color: inherit; cursor: pointer; text-align: left; padding: 3px 8px; font-size: 12.5px; line-height: 18px; white-space: nowrap; }
.dbw-row:hover { background: var(--bg-hover); }
.dbw-row.active { background: var(--bg-sel); color: #fff; }
.dbw-row:focus-visible { outline: 1px solid var(--accent); outline-offset: -1px; }
.dbw-row-schema { padding-left: 22px; }
.dbw-row-schema.system { opacity: .65; }
.dbw-row-table { padding-left: 52px; font-family: var(--font-mono, ui-monospace, monospace); font-size: 12px; }
.dbw-name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.dbw-name :deep(b) { color: var(--accent); }
.dbw-row.active .dbw-name :deep(b) { color: inherit; text-decoration: underline; }
.dbw-count { color: var(--text-dim); font-size: 10.5px; }
.dbw-row.active .dbw-count { color: inherit; opacity: .8; }
.dbw-chev, .dbw-ico { width: 13px; height: 13px; flex: none; }
:deep(svg.dbw-chev), :deep(svg.dbw-ico) { width: 13px; height: 13px; flex: none; }
.dbw-engine { font-size: 9px; font-weight: 700; padding: 1px 4px; border-radius: 3px; background: var(--border); color: var(--text); flex: none; }
.dbw-engine.eng-mysql { background: #00758f; color: #fff; }
.dbw-engine.eng-mariadb { background: #a0522d; color: #fff; }
.dbw-engine.eng-postgres { background: #336791; color: #fff; }
.dbw-engine.eng-mssql { background: #a91d22; color: #fff; }
.dbw-engine.eng-redis { background: #d82c20; color: #fff; }
.dbw-engine.eng-valkey { background: #6983ff; color: #fff; }
.dbw-engine.eng-mongo { background: #00684a; color: #fff; }
.dbw-engine.eng-sqlite { background: #0f80cc; color: #fff; }
.dbw-engine.eng-dynamodb { background: #4053d6; color: #fff; }
.dbw-engine.eng-firestore { background: #f5a623; color: #1b1b1b; }
.dbw-prod { font-size: 9px; font-weight: 700; padding: 0 4px; border-radius: 3px; border: 1px solid #e5484d; color: #e5484d; }
.dbw-dot { width: 7px; height: 7px; border-radius: 50%; flex: none; background: transparent; border: 1px solid var(--text-dim); }
.dbw-dot.st-ready { background: #3fb950; border-color: #3fb950; }
.dbw-dot.st-loading { border-color: var(--accent); animation: dbw-pulse 1s infinite alternate; }
.dbw-dot.st-error { background: #e5484d; border-color: #e5484d; }
@keyframes dbw-pulse { to { opacity: .3; } }
.dbw-note { margin: 2px 0; padding: 0 10px 0 40px; font-size: 11.5px; }
.dbw-error { color: #e5484d; white-space: normal; }
.dbw-none { padding: 8px 10px; font-size: 12px; }
.dbw-keys { margin: 0; padding: 6px 10px; border-top: 1px solid var(--border); font-size: 10.5px; }
.dbw-main { display: flex; flex-direction: column; min-width: 0; min-height: 0; }
.dbw-tabs { display: flex; align-items: stretch; overflow-x: auto; overflow-y: hidden; border-bottom: 1px solid var(--border); background: var(--bg-panel); scrollbar-width: thin; }
.dbw-tab { display: flex; align-items: center; gap: 6px; padding: 6px 8px 6px 10px; border-right: 1px solid var(--border); cursor: pointer; font-size: 12px; white-space: nowrap; color: var(--text-dim); max-width: 220px; border-top: 2px solid transparent; }
.dbw-tab:hover { color: var(--text); }
.dbw-tab.active { background: var(--bg); color: var(--text); border-top-color: var(--accent); }
.dbw-tab-label { overflow: hidden; text-overflow: ellipsis; }
.dbw-dirty { color: var(--accent); font-size: 10px; }
.dbw-tab-close { background: none; border: 0; color: inherit; cursor: pointer; font-size: 10px; padding: 1px 3px; border-radius: 3px; opacity: .6; }
.dbw-tab-close:hover { opacity: 1; background: var(--bg-hover); }
.dbw-newtab { align-self: center; margin: 0 4px; }
.dbw-panel { flex: 1; min-height: 0; overflow: auto; padding: 12px; }
.dbw-welcome { margin: auto; text-align: center; color: var(--text-dim); display: grid; gap: 8px; justify-items: center; padding: 40px; }
.dbw-welcome :deep(svg) { width: 32px; height: 32px; }
.dbw-shortcuts { list-style: none; padding: 0; margin: 0; display: grid; gap: 4px; font-size: 12px; text-align: left; }
kbd { font-family: var(--font-mono, ui-monospace, monospace); font-size: 11px; padding: 0 4px; border: 1px solid var(--border); border-bottom-width: 2px; border-radius: 3px; background: var(--bg-panel); }
.dbw-menu-backdrop { position: fixed; inset: 0; z-index: 1000; }
.dbw-menu { position: fixed; list-style: none; margin: 0; padding: 4px; min-width: 200px; background: var(--bg-modal); border: 1px solid var(--border); border-radius: 6px; box-shadow: 0 8px 24px rgba(0, 0, 0, .35); }
.dbw-menu button { width: 100%; display: flex; align-items: center; gap: 8px; background: none; border: 0; color: inherit; text-align: left; padding: 5px 8px; border-radius: 4px; cursor: pointer; font-size: 12.5px; }
.dbw-menu button:hover { background: var(--bg-hover); }
.dbw-menu :deep(svg) { width: 14px; height: 14px; }
.dbw-finder-overlay { align-items: flex-start; padding-top: 12vh; }
.dbw-finder { width: min(560px, 92vw); padding: 8px; display: grid; gap: 6px; }
.dbw-finder-list { list-style: none; margin: 0; padding: 0; max-height: 50vh; overflow: auto; }
.dbw-finder-list li { display: flex; align-items: center; gap: 8px; padding: 5px 8px; border-radius: 4px; cursor: pointer; font-size: 12.5px; }
.dbw-finder-list li.active { background: var(--bg-sel); color: #fff; }
.dbw-finder-list li.active small { color: inherit; opacity: .8; }
.dbw-finder-list .dbw-name { font-family: var(--font-mono, ui-monospace, monospace); flex: none; }
.dbw-finder-hint { margin: 0; font-size: 11px; }
.dbw-confirm { width: min(440px, 92vw); }
</style>
