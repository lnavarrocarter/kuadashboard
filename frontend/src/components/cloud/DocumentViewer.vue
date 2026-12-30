<template>
  <div class="doc" data-test="document-viewer">
    <div class="doc-bar">
      <nav class="doc-path mono-xs" :aria-label="t('databases.documents.document')" data-test="doc-path">
        <template v-for="(crumb, index) in crumbs" :key="index">
          <span v-if="index" class="text-dim">/</span>
          <button v-if="crumb.path && index < crumbs.length - 1" type="button" class="doc-crumb" @click="openCollection(crumb.path)">{{ crumb.text }}</button>
          <span v-else>{{ crumb.text }}</span>
        </template>
      </nav>
      <div class="doc-toggle" role="group" :aria-label="t('databases.documents.view')">
        <button v-for="kind in ['table', 'json']" :key="kind" type="button" :class="['btn', 'sm', { active: view === kind }]" :aria-pressed="view === kind" :data-test="`doc-view-${kind}`" @click="view = kind">
          <i :data-lucide="kind === 'table' ? 'table' : 'braces'"></i> {{ t(`databases.documents.${kind}`) }}
        </button>
      </div>
      <label v-if="page?.indexes?.length" class="doc-field">
        <span>{{ t('databases.documents.index') }}</span>
        <select v-model="index" class="ctrl-select" data-test="doc-index" @change="sort = null; read()">
          <option value="">{{ t('databases.documents.tableKey') }}</option>
          <option v-for="item in page.indexes" :key="item.name" :value="item.name">{{ item.name }} ({{ [item.partition, item.sort].filter(Boolean).join(', ') }})</option>
        </select>
      </label>
      <label class="doc-field">
        <span>{{ t('databases.data.pageSize') }}</span>
        <select v-model.number="limit" class="ctrl-select" data-test="doc-limit" @change="read()">
          <option v-for="size in PAGE_SIZES" :key="size" :value="size">{{ size }}</option>
        </select>
      </label>
      <button class="btn sm" type="button" :disabled="loading" data-test="doc-reload" @click="read()"><i data-lucide="refresh-cw"></i> {{ loading ? t('common.loading') : t('databases.data.reload') }}</button>
      <button v-if="title" class="btn sm" type="button" data-test="doc-structure" @click="emit('structure')"><i data-lucide="columns-3"></i> {{ t('databases.documents.structure') }}</button>
    </div>

    <p v-if="needsDesktop" class="gcloud-info-box" data-test="doc-desktop">{{ t('databases.documents.desktopOnly') }}</p>
    <template v-else>
      <form class="doc-filters" data-test="doc-filters" @submit.prevent="read()">
        <div v-for="(filter, position) in filters" :key="position" class="doc-filter">
          <input v-model="filter.field" class="ctrl-input" :list="listId" :placeholder="t('databases.documents.field')" :aria-label="t('databases.documents.field')" :data-test="`doc-filter-field-${position}`" />
          <select v-model="filter.op" class="ctrl-select" :data-test="`doc-filter-op-${position}`">
            <option v-for="op in ops" :key="op" :value="op">{{ t(`databases.data.op.${op}`) }}</option>
          </select>
          <input v-if="!VALUELESS.has(filter.op)" v-model="filter.value" class="ctrl-input" :placeholder="t('databases.documents.valueHint')" :aria-label="t('databases.data.value')" :data-test="`doc-filter-value-${position}`" />
          <button class="btn btn-icon" type="button" :aria-label="t('databases.data.removeFilter')" @click="removeFilter(position)"><i data-lucide="x"></i></button>
        </div>
        <datalist :id="listId"><option v-for="name in knownFields" :key="name" :value="name"></option></datalist>
        <button class="btn sm" type="button" :disabled="filters.length >= 10 || !ops.length" data-test="doc-add-filter" @click="addFilter"><i data-lucide="filter"></i> {{ t('databases.data.addFilter') }}</button>
        <button v-if="filters.length" class="btn sm primary" type="submit" data-test="doc-apply">{{ t('databases.data.apply') }}</button>
        <span class="doc-spacer"></span>
        <button class="btn sm" type="button" :disabled="!documents.length" data-test="doc-export-csv" @click="exportPage('csv')"><i data-lucide="download"></i> CSV</button>
        <button class="btn sm" type="button" :disabled="!documents.length" data-test="doc-export-json" @click="exportPage('json')"><i data-lucide="download"></i> JSON</button>
      </form>
      <p v-if="filters.length" class="text-dim doc-hint">{{ t('databases.documents.filterHint') }}<template v-if="scansFilter"> {{ t('databases.documents.scanHint', { key: page.keys.partition }) }}</template></p>

      <p v-if="error" class="alert-error" role="alert" data-test="doc-error">{{ error }}</p>
      <div v-if="page?.needsIndex" class="gcloud-info-box" data-test="doc-needs-index">
        <strong>{{ t('databases.sql.index.title') }}</strong>
        <p>{{ t('databases.sql.index.body') }}</p>
        <a class="btn sm" :href="page.needsIndex" target="_blank" rel="noopener noreferrer"><i data-lucide="external-link"></i> {{ t('databases.sql.index.open') }}</a>
      </div>

      <div v-if="page && !page.needsIndex" :class="['doc-main', { 'with-side': current }]">
        <div class="doc-scroll" tabindex="0">
          <table v-if="view === 'table' && documents.length" class="cloud-table doc-grid" data-test="doc-grid">
            <thead>
              <tr>
                <th class="doc-num">#</th>
                <th v-if="engine === 'firestore'">id</th>
                <th v-for="column in page.columns" :key="column.name" :class="{ sorted: sort?.name === column.name }">
                  <button v-if="page.sortable.includes(column.name)" type="button" class="doc-sort" :data-test="`doc-sort-${column.name}`" @click="toggleSort(column.name)">
                    <i v-if="column.key" data-lucide="key-round" class="doc-key"></i>{{ column.name }} <small v-if="sort?.name === column.name">{{ sort.dir === 'desc' ? '▼' : '▲' }}</small>
                  </button>
                  <span v-else class="doc-sort fixed"><i v-if="column.key" data-lucide="key-round" class="doc-key"></i>{{ column.name }}</span>
                  <div class="doc-type">{{ column.type }}</div>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(doc, row) in documents" :key="row" :class="{ selected: selected === row }" :data-test="`doc-row-${row}`" @click="select(row)">
                <td class="doc-num">{{ offset + row + 1 }}</td>
                <td v-if="engine === 'firestore'" class="doc-cell" :title="doc.id">{{ doc.id }}</td>
                <td v-for="column in page.columns" :key="column.name" :class="['doc-cell', { dim: doc.fields[column.name] === null }]">{{ shown(doc.fields[column.name]) }}</td>
              </tr>
            </tbody>
          </table>
          <ol v-else-if="documents.length" class="doc-list" data-test="doc-json">
            <li v-for="(doc, row) in documents" :key="row" :class="{ selected: selected === row }" :data-test="`doc-json-${row}`" @click="select(row)">
              <div class="doc-id mono-xs">{{ doc.path || doc.id }}</div>
              <pre><span v-for="(part, i) in jsonParts(doc.fields)" :key="i" :class="part.kind && `j-${part.kind}`">{{ part.text }}</span></pre>
            </li>
          </ol>
          <div v-else class="empty-row" data-test="doc-empty">{{ page.cursor ? t('databases.documents.noneYet', { n: page.scanned.toLocaleString() }) : t('databases.documents.none') }}</div>
        </div>

        <!-- The whole document picked, as JSON; in Firestore, its subcollections when asked for -->
        <aside v-if="current" class="doc-side" data-test="doc-detail">
          <div class="doc-side-head">
            <strong class="mono-xs">{{ current.path || current.id }}</strong>
            <button class="btn sm" type="button" data-test="doc-copy" @click="copyJson"><i data-lucide="copy"></i> {{ t(copied ? 'databases.documents.copied' : 'databases.documents.copy') }}</button>
            <button class="btn btn-icon" type="button" :aria-label="t('action.close')" @click="select(selected)"><i data-lucide="x"></i></button>
          </div>
          <div v-if="current.path" class="doc-subs">
            <button v-if="!subcollections" class="btn sm" type="button" data-test="doc-subcollections" @click="readSubcollections"><i data-lucide="folder-tree"></i> {{ t('databases.documents.subcollections') }}</button>
            <template v-else>
              <span v-if="!subcollections.length" class="text-dim">{{ t('databases.documents.noSubcollections') }}</span>
              <button v-for="name in subcollections" :key="name" class="btn sm" type="button" :data-test="`doc-sub-${name}`" @click="openCollection(`${current.path}/${name}`)"><i data-lucide="folder"></i> {{ name }}</button>
            </template>
          </div>
          <pre data-test="doc-detail-json"><span v-for="(part, i) in jsonParts(current.fields)" :key="i" :class="part.kind && `j-${part.kind}`">{{ part.text }}</span></pre>
        </aside>
      </div>

      <div v-if="page && !page.needsIndex" class="doc-pager">
        <button class="btn sm" type="button" :disabled="loading || at === 0" data-test="doc-prev" @click="at -= 1; clearSelection()">‹ {{ t('databases.data.previous') }}</button>
        <span v-if="documents.length" class="text-dim" data-test="doc-range">{{ t('databases.documents.range', { from: (offset + 1).toLocaleString(), to: (offset + documents.length).toLocaleString() }) }}</span>
        <button class="btn sm" type="button" :disabled="loading || (at === pages.length - 1 && !page.cursor)" data-test="doc-next" @click="next">{{ t('databases.data.next') }} ›</button>
        <span class="text-dim" data-test="doc-cost">{{ OPERATIONS[page.operation] || '' }} {{ page.scanned > documents.length ? `${t('databases.documents.scanned', { n: page.scanned.toLocaleString() })} · ` : '' }}{{ costText(page.cost) }}</span>
        <span class="doc-spacer"></span>
        <span class="text-dim doc-hint">{{ page.columnsTruncated ? t('databases.documents.columnsCut') : t('databases.documents.readOnly') }}</span>
      </div>
    </template>
  </div>
</template>

<script setup>
// The person's viewer of DynamoDB items and Firestore documents (or Datastore-mode entities): a
// grid of their top-level fields or JSON, with filters, order and pages. Every page is a billed
// read, so it says what it cost and a page already read comes back from memory. Read only.
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { cellText, columnPath, jsonParts, toCsv } from '../../utils/documents'

const props = defineProps({
  profileId: { type: String, required: true },
  engine: { type: String, required: true },
  // A DynamoDB table, a Firestore collection path or, with mode "datastore", a kind of a namespace.
  collection: { type: String, required: true },
  namespace: { type: String, default: '' },
  mode: { type: String, default: '' },
  // The name of its workspace tab, which offers the structure too.
  title: { type: String, default: '' },
})
const emit = defineEmits(['structure'])

const { t } = useI18n()
const { apiFetch } = useApi()

const PAGE_SIZES = [25, 50, 100, 200, 500]
const VALUELESS = new Set(['exists', 'missing', 'isNull', 'notNull'])
const OPERATIONS = { scan: 'Scan ·', query: '' }
const MAX_SHOWN = 300

const listId = `doc-fields-${useId()}`
const path = ref(props.collection)
const view = ref('table')
const limit = ref(50)
const index = ref('')
const filters = ref([])
const sort = ref(null) // { name, dir }
const pages = ref([])
const at = ref(0)
const ops = ref([])
const loading = ref(false)
const error = ref('')
const needsDesktop = ref(false)
const selected = ref(null)
const subcollections = ref(null)
const copied = ref(false)
let sequence = 0
let request = null // what the pages were read with: Next goes on with it, whatever is typed since

const page = computed(() => pages.value[at.value] || null)
const documents = computed(() => page.value?.documents || [])
const offset = computed(() => pages.value.slice(0, at.value).reduce((sum, item) => sum + item.documents.length, 0))
const current = computed(() => (selected.value === null ? null : documents.value[selected.value] || null))
const knownFields = computed(() => [...new Set(pages.value.flatMap(item => item.columns.map(column => column.name)))])
const scansFilter = computed(() => page.value?.operation === 'scan' && Boolean(page.value.keys?.partition))
// orders / o1 / lines: each collection of the path opens again.
const crumbs = computed(() => {
  if (props.engine !== 'firestore' || props.mode === 'datastore') return [{ text: props.title || path.value }]
  const parts = path.value.split('/')
  return parts.map((text, position) => ({ text, path: position % 2 === 0 ? parts.slice(0, position + 1).join('/') : null }))
})

const usd = value => `$${Number(value || 0).toFixed(10).replace(/\.?0+$/, '') || '0'}`
function costText(cost) {
  if (cost.reads !== undefined) return t(cost.billing === 'emulator' ? 'databases.sql.cost.emulatorReads' : 'databases.sql.cost.reads', { n: cost.reads, usd: usd(cost.usd) })
  return t(`databases.sql.cost.${{ local: 'local', 'on-demand': 'onDemand' }[cost.billing] || 'provisioned'}`, { units: cost.readUnits, usd: usd(cost.usd) })
}
const shown = value => { const text = cellText(value); return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}…` : text }

const post = body => apiFetch('/api/cloud/mysql/data/documents', { method: 'POST', headers: { 'X-Profile-Id': props.profileId, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const failed = err => { if (err.details?.code === 'DESKTOP_REQUIRED') needsDesktop.value = true; else error.value = err.message }
const field = name => (knownFields.value.includes(name) ? columnPath(name, page.value?.mode) : name)

/** The first page with what is typed now, or the next one of what was read. */
async function read({ more = false } = {}) {
  const now = ++sequence
  if (!more) {
    request = {
      collection: path.value,
      limit: limit.value,
      ...(props.engine === 'firestore' ? { mode: props.mode || page.value?.mode || undefined, namespace: props.namespace } : {}),
      ...(index.value ? { index: index.value } : {}),
      ...(sort.value ? { sort: { field: field(sort.value.name), dir: sort.value.dir } } : {}),
      filters: filters.value.filter(filter => filter.field.trim() && (VALUELESS.has(filter.op) || filter.value !== '')).map(({ field: name, op, value }) => ({ field: field(name.trim()), op, ...(VALUELESS.has(op) ? {} : { value }) })),
    }
  }
  loading.value = true
  error.value = ''
  try {
    const answer = await post({ ...request, ...(more ? { mode: page.value.mode, cursor: page.value.cursor } : {}) })
    if (now !== sequence) return
    pages.value = more ? [...pages.value, answer] : [answer]
    at.value = pages.value.length - 1
    if (!ops.value.length) ops.value = answer.ops
    needsDesktop.value = false
    clearSelection()
  } catch (err) {
    if (now === sequence) failed(err)
  } finally {
    if (now === sequence) loading.value = false
  }
}
function next() {
  if (at.value < pages.value.length - 1) { at.value += 1; clearSelection() } else read({ more: true })
}

function clearSelection() { selected.value = null; subcollections.value = null; copied.value = false }
function select(row) {
  const same = selected.value === row
  clearSelection()
  if (!same) selected.value = row
}
function addFilter() { filters.value.push({ field: page.value?.keys?.partition || '', op: 'eq', value: '' }) }
function removeFilter(position) { filters.value.splice(position, 1); read() }
function toggleSort(name) {
  sort.value = sort.value?.name !== name ? { name, dir: 'asc' } : sort.value.dir === 'asc' ? { name, dir: 'desc' } : null
  read()
}
function openCollection(target) {
  path.value = target
  filters.value = []
  sort.value = null
  pages.value = []
  at.value = 0
  clearSelection()
  read()
}
async function readSubcollections() {
  const doc = current.value
  try {
    const answer = await post({ operation: 'collections', path: doc.path })
    if (current.value === doc) subcollections.value = answer.collections
  } catch (err) { failed(err) }
}
async function copyJson() {
  try { await navigator.clipboard.writeText(JSON.stringify(current.value.fields, null, 2)); copied.value = true } catch { /* no clipboard */ }
}
function exportPage(format) {
  const content = format === 'csv' ? toCsv(page.value.columns, documents.value) : JSON.stringify(documents.value.map(doc => (props.engine === 'dynamodb' ? doc.fields : { __id__: doc.path || doc.id, ...doc.fields })), null, 2)
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([content], { type: format === 'csv' ? 'text/csv' : 'application/json' }))
  link.download = `${path.value.replace(/[^\w.-]+/g, '_')}-${offset.value + 1}.${format}`
  link.click()
  URL.revokeObjectURL(link.href)
}

watch(() => [props.profileId, props.collection, props.namespace], () => { index.value = ''; ops.value = []; openCollection(props.collection) })
watch([pages, at, view, selected, subcollections, needsDesktop, () => filters.value.length], () => nextTick(() => createIcons({ icons })))
onMounted(() => { read(); nextTick(() => createIcons({ icons })) })
</script>

<style scoped>
.doc { display: grid; gap: 10px; align-content: start; min-width: 0; font-variant-ligatures: none; }
.doc-bar { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; }
.doc-path { align-self: center; margin-right: auto; display: flex; gap: 4px; flex-wrap: wrap; }
.doc-crumb { background: none; border: 0; padding: 0; font: inherit; color: var(--accent); cursor: pointer; }
.doc-toggle { display: flex; gap: 4px; }
.doc-toggle .active { border-color: var(--accent); color: var(--accent); }
.doc-field { display: grid; gap: 4px; font-size: 12px; color: var(--text-dim); }
.doc-filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.doc-filter { display: flex; gap: 6px; align-items: center; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 6px; padding: 4px; }
.doc-filter .ctrl-input { width: 150px; }
.doc-spacer { flex: 1; }
.doc-hint { font-size: 12px; margin: 0; }
.doc-main { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.doc-main.with-side { grid-template-columns: minmax(0, 1fr) minmax(280px, 38%); }
.doc-scroll, .doc-side { overflow: auto; max-height: 62vh; border: 1px solid var(--border); border-radius: 6px; }
.doc-scroll:focus-visible { outline: 1px solid var(--accent); }
.doc-grid { margin: 0; font-size: 12px; }
.doc-grid thead th { text-transform: none; letter-spacing: normal; position: sticky; top: 0; background: var(--bg-panel); z-index: 1; vertical-align: top; white-space: nowrap; }
.doc-grid th.sorted { color: var(--accent); }
.doc-sort { background: none; border: 0; color: inherit; font: inherit; font-weight: 600; cursor: pointer; padding: 0; display: inline-flex; gap: 4px; align-items: center; }
.doc-sort.fixed { cursor: default; }
.doc-key, :deep(svg.doc-key) { width: 12px; height: 12px; color: var(--yellow); }
.doc-type { font-weight: 400; color: var(--text-dim); font-size: 11px; }
.doc-num { color: var(--text-dim); text-align: right; width: 1%; }
.doc-grid tbody tr, .doc-list li { cursor: pointer; }
.doc-grid tr.selected td { background: color-mix(in srgb, var(--accent) 16%, transparent); }
.doc-cell { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono, monospace); }
.doc-cell.dim { color: var(--text-dim); font-style: italic; }
.doc-list { list-style: none; margin: 0; padding: 0; }
.doc-list li { padding: 8px 12px; border-bottom: 1px solid var(--border); }
.doc-list li.selected { box-shadow: inset 2px 0 0 var(--accent); }
.doc-id { color: var(--text-dim); margin-bottom: 4px; }
.doc pre { margin: 0; font-size: 12px; font-family: var(--font-mono, monospace); white-space: pre-wrap; overflow-wrap: anywhere; }
.doc-side { background: var(--bg-panel); }
.doc-side > pre { padding: 10px; }
.doc-side-head { position: sticky; top: 0; display: flex; gap: 8px; align-items: center; padding: 6px 10px; background: var(--bg-panel); border-bottom: 1px solid var(--border); }
.doc-side-head strong { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.doc-subs { display: flex; gap: 6px; flex-wrap: wrap; padding: 8px 10px 0; font-size: 12px; }
.doc-pager { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; font-size: 12px; }
.j-key { color: var(--accent); }
.j-string { color: var(--green); }
.j-number { color: var(--yellow); }
.j-word { color: var(--text-dim); font-style: italic; }
</style>
