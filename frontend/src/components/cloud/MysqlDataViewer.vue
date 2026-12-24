<template>
  <div class="dv" data-test="data-viewer">
    <div class="dv-bar">
      <label class="dv-field">
        <span>{{ t('databases.data.schema') }}</span>
        <select v-model="schema" class="ctrl-select" data-test="data-schema" @change="chooseSchema">
          <option value="" disabled>{{ t('databases.data.chooseSchema') }}</option>
          <option v-for="name in schemaNames" :key="name" :value="name">{{ name }}</option>
        </select>
      </label>
      <label class="dv-field dv-grow">
        <span>{{ t('databases.data.table') }}</span>
        <select v-model="table" class="ctrl-select" :disabled="!schema" data-test="data-table" @change="chooseTable">
          <option value="" disabled>{{ t('databases.data.chooseTable') }}</option>
          <option v-for="item in tableItems" :key="item.name" :value="item.name">
            {{ item.name }}{{ item.estimatedRows != null ? ` · ~${item.estimatedRows.toLocaleString()}` : '' }}{{ item.type === 'view' ? ` · ${t('databases.data.view')}` : '' }}
          </option>
        </select>
      </label>
      <label class="dv-field">
        <span>{{ t('databases.data.pageSize') }}</span>
        <select v-model.number="limit" class="ctrl-select" data-test="data-limit" @change="load(0)">
          <option v-for="size in PAGE_SIZES" :key="size" :value="size">{{ size }}</option>
        </select>
      </label>
      <button class="btn sm" type="button" :disabled="!table || loading" data-test="data-reload" @click="load(offset)">
        <i data-lucide="refresh-cw"></i> {{ loading ? t('common.loading') : t('databases.data.reload') }}
      </button>
    </div>

    <p v-if="needsDesktop" class="gcloud-info-box" data-test="data-desktop">{{ t('databases.data.desktopOnly') }}</p>
    <p v-else-if="error" class="alert-error" role="alert" data-test="data-error">{{ error }}</p>
    <div v-if="!table && !needsDesktop" class="empty-row" data-test="data-empty">{{ t('databases.data.pick') }}</div>

    <template v-if="table && !needsDesktop">
      <div class="dv-filters" data-test="data-filters">
        <div v-for="(filter, index) in filters" :key="index" class="dv-filter">
          <select v-model="filter.column" class="ctrl-select" :data-test="`data-filter-column-${index}`">
            <option v-for="column in columnNames" :key="column" :value="column">{{ column }}</option>
          </select>
          <select v-model="filter.op" class="ctrl-select" :data-test="`data-filter-op-${index}`">
            <option v-for="op in OPERATORS" :key="op" :value="op">{{ t(`databases.data.op.${op}`) }}</option>
          </select>
          <input v-if="!VALUELESS.has(filter.op)" v-model="filter.value" class="ctrl-input" :placeholder="t('databases.data.value')" :data-test="`data-filter-value-${index}`" @keydown.enter="load(0)" />
          <button class="btn btn-icon" type="button" :aria-label="t('databases.data.removeFilter')" @click="removeFilter(index)"><i data-lucide="x"></i></button>
        </div>
        <button class="btn sm" type="button" :disabled="filters.length >= 10 || !columnNames.length" data-test="data-add-filter" @click="addFilter"><i data-lucide="filter"></i> {{ t('databases.data.addFilter') }}</button>
        <button v-if="filters.length" class="btn sm primary" type="button" data-test="data-apply" @click="load(0)">{{ t('databases.data.apply') }}</button>
        <span class="dv-spacer"></span>
        <button class="btn sm" type="button" :disabled="!page?.rows.length" data-test="data-export-csv" @click="exportPage('csv')"><i data-lucide="download"></i> CSV</button>
        <button class="btn sm" type="button" :disabled="!page?.rows.length" data-test="data-export-json" @click="exportPage('json')"><i data-lucide="download"></i> JSON</button>
      </div>

      <p v-if="page && !page.keyKind" class="text-dim my-hint" data-test="data-no-key">{{ t('databases.data.noKey') }}</p>

      <div v-if="page" class="dv-grid-wrap">
        <table class="cloud-table dv-grid" data-test="data-grid">
          <thead>
            <tr>
              <th class="dv-num">#</th>
              <th v-for="column in page.columns" :key="column.name" :class="{ sorted: sort.column === column.name }" :title="column.type || ''">
                <button type="button" class="dv-sort" :data-test="`data-sort-${column.name}`" @click="toggleSort(column.name)">
                  <i v-if="column.primary" data-lucide="key-round" class="dv-key"></i>
                  {{ column.name }}
                  <small v-if="sort.column === column.name">{{ sort.dir === 'desc' ? '▼' : '▲' }}</small>
                </button>
                <div class="dv-type">{{ column.type }}</div>
              </th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, rowIndex) in page.rows" :key="rowIndex">
              <td class="dv-num">{{ page.offset + rowIndex + 1 }}</td>
              <td v-for="(value, columnIndex) in row" :key="columnIndex"
                :class="['dv-cell', { 'dv-null': value === null, selected: selected && selected.row === rowIndex && selected.column === columnIndex }]"
                @click="selected = { row: rowIndex, column: columnIndex }">
                {{ value === null ? 'NULL' : value }}<span v-if="cutAt(rowIndex, columnIndex)" class="dv-cut">…</span>
              </td>
            </tr>
          </tbody>
        </table>
        <div v-if="!page.rows.length" class="empty-row" data-test="data-no-rows">{{ t('databases.data.noRows') }}</div>
      </div>

      <div v-if="page" class="dv-pager">
        <button class="btn sm" type="button" :disabled="loading || page.offset === 0" data-test="data-prev" @click="load(Math.max(0, page.offset - page.limit))">‹ {{ t('databases.data.previous') }}</button>
        <span class="text-dim" data-test="data-range">{{ rangeText }}</span>
        <button class="btn sm" type="button" :disabled="loading || !page.hasMore" data-test="data-next" @click="load(page.offset + page.limit)">{{ t('databases.data.next') }} ›</button>
        <span class="dv-spacer"></span>
        <span v-if="page.readAt" class="text-dim mono-xs">{{ t('mysql.readAt', { when: new Date(page.readAt).toLocaleTimeString() }) }}</span>
      </div>

      <div v-if="selectedCell" class="dv-detail" data-test="data-cell">
        <div class="dv-detail-head">
          <strong>{{ selectedCell.column }}</strong>
          <span class="text-dim">{{ selectedCell.type }}</span>
          <span v-if="selectedCell.length" class="text-dim">· {{ t('databases.data.cut', { shown: selectedCell.value.length, total: selectedCell.length }) }}</span>
          <span v-if="selectedCell.binary" class="text-dim">· {{ t('databases.data.binary', { bytes: selectedCell.binary }) }}</span>
          <button class="btn btn-icon dv-close" type="button" :aria-label="t('databases.data.closeCell')" @click="selected = null"><i data-lucide="x"></i></button>
        </div>
        <pre class="dv-value">{{ selectedCell.value === null ? 'NULL' : selectedCell.pretty }}</pre>
      </div>
    </template>
  </div>
</template>

<script setup>
import { computed, nextTick, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'

const props = defineProps({
  profileId: { type: String, required: true },
  schemas: { type: Array, default: () => [] },
  tables: { type: Array, default: () => [] },
})

const { t } = useI18n()
const { apiFetch } = useApi()

const PAGE_SIZES = [50, 100, 200, 500]
const OPERATORS = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'isNull', 'notNull']
const VALUELESS = new Set(['isNull', 'notNull'])

const schema = ref('')
const table = ref('')
const limit = ref(100)
const offset = ref(0)
const filters = ref([])
const sort = ref({ column: '', dir: 'asc' })
const page = ref(null)
const loading = ref(false)
const error = ref('')
const needsDesktop = ref(false)
const selected = ref(null)
let requestId = 0

const schemaNames = computed(() => props.schemas.map(item => item.name))
const tableItems = computed(() => props.tables.filter(item => item.schema === schema.value))
const columnNames = computed(() => (page.value?.columns || []).map(column => column.name))
const rangeText = computed(() => {
  if (!page.value?.rows.length) return t('databases.data.noRowsShort')
  return t('databases.data.range', { from: (page.value.offset + 1).toLocaleString(), to: (page.value.offset + page.value.rows.length).toLocaleString() })
})

const cutAt = (row, column) => page.value?.truncatedCells?.find(([r, c]) => r === row && c === column)?.[2] || 0
const binaryAt = (row, column) => page.value?.binaryCells?.find(([r, c]) => r === row && c === column)?.[2] || 0
const selectedCell = computed(() => {
  if (!selected.value || !page.value) return null
  const { row, column } = selected.value
  const info = page.value.columns[column]
  const value = page.value.rows[row]?.[column]
  if (!info || value === undefined) return null
  let pretty = String(value)
  if (typeof value === 'string' && /^[[{]/.test(value)) { try { pretty = JSON.stringify(JSON.parse(value), null, 2) } catch { /* not JSON */ } }
  return { column: info.name, type: info.type, value, pretty, length: cutAt(row, column), binary: binaryAt(row, column) }
})

function chooseSchema() {
  table.value = ''
  page.value = null
  error.value = ''
}
function chooseTable() {
  filters.value = []
  sort.value = { column: '', dir: 'asc' }
  load(0)
}
function addFilter() {
  filters.value.push({ column: columnNames.value[0], op: 'eq', value: '' })
}
function removeFilter(index) {
  filters.value.splice(index, 1)
  load(0)
}
function toggleSort(name) {
  sort.value = sort.value.column === name ? { column: name, dir: sort.value.dir === 'asc' ? 'desc' : 'asc' } : { column: name, dir: 'asc' }
  load(0)
}

async function load(start) {
  if (!table.value) return
  const id = ++requestId
  loading.value = true
  error.value = ''
  try {
    const body = {
      schema: schema.value,
      table: table.value,
      limit: limit.value,
      offset: start,
      ...(sort.value.column ? { sort: sort.value } : {}),
      filters: filters.value.filter(filter => filter.column && (VALUELESS.has(filter.op) || String(filter.value ?? '') !== '')).map(filter => ({ column: filter.column, op: filter.op, ...(VALUELESS.has(filter.op) ? {} : { value: String(filter.value) }) })),
    }
    const data = await apiFetch('/api/cloud/mysql/data/rows', { method: 'POST', headers: { 'X-Profile-Id': props.profileId, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (id !== requestId) return
    page.value = data
    offset.value = data.offset
    selected.value = null
    needsDesktop.value = false
  } catch (err) {
    if (id !== requestId) return
    if (err.details?.code === 'DESKTOP_REQUIRED') needsDesktop.value = true
    else error.value = err.message
  } finally {
    if (id === requestId) loading.value = false
  }
}

function csvField(value) {
  if (value === null) return ''
  const text = String(value)
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
}
function exportPage(format) {
  if (!page.value) return
  const names = page.value.columns.map(column => column.name)
  const content = format === 'csv'
    ? [names.map(csvField).join(','), ...page.value.rows.map(row => row.map(csvField).join(','))].join('\n')
    : JSON.stringify(page.value.rows.map(row => Object.fromEntries(names.map((name, index) => [name, row[index]]))), null, 2)
  const blob = new Blob([content], { type: format === 'csv' ? 'text/csv' : 'application/json' })
  const link = document.createElement('a')
  link.href = URL.createObjectURL(blob)
  link.download = `${schema.value}.${table.value}-${page.value.offset + 1}.${format}`
  link.click()
  URL.revokeObjectURL(link.href)
}

// Another connection: start again.
watch(() => props.profileId, () => {
  schema.value = ''
  chooseSchema()
})
watch([page, filters, selected], () => nextTick(() => createIcons({ icons })), { deep: true })
</script>

<style scoped>
.dv { display: grid; gap: 10px; }
.dv-bar { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; }
.dv-field { display: grid; gap: 4px; font-size: 12px; color: var(--text-dim); min-width: 160px; }
.dv-grow { flex: 1; }
.dv-filters { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.dv-filter { display: flex; gap: 6px; align-items: center; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 6px; padding: 4px; }
.dv-filter .ctrl-input { width: 180px; }
.dv-spacer { flex: 1; }
.dv-grid-wrap { overflow: auto; max-height: 60vh; border: 1px solid var(--border); border-radius: 6px; }
.dv-grid { margin: 0; font-size: 12px; }
.dv-grid thead th { position: sticky; top: 0; background: var(--bg-panel); z-index: 1; vertical-align: top; white-space: nowrap; }
.dv-grid th.sorted { color: var(--accent); }
.dv-sort { background: none; border: 0; color: inherit; font: inherit; font-weight: 600; cursor: pointer; padding: 0; display: inline-flex; gap: 4px; align-items: center; }
.dv-key { width: 12px; height: 12px; color: var(--yellow); }
.dv-type { font-weight: 400; color: var(--text-dim); font-family: var(--font-mono, monospace); font-size: 11px; }
.dv-num { color: var(--text-dim); text-align: right; width: 1%; }
.dv-cell { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono, monospace); cursor: pointer; }
.dv-cell.selected { outline: 1px solid var(--accent); outline-offset: -1px; }
.dv-null { color: var(--text-dim); font-style: italic; }
.dv-cut { color: var(--yellow); }
.dv-pager { display: flex; gap: 10px; align-items: center; }
.dv-detail { border: 1px solid var(--border); border-radius: 6px; background: var(--bg-panel); }
.dv-detail-head { display: flex; gap: 8px; align-items: center; padding: 6px 10px; border-bottom: 1px solid var(--border); font-size: 12px; }
.dv-close { margin-left: auto; }
.dv-value { margin: 0; padding: 10px; max-height: 240px; overflow: auto; white-space: pre-wrap; word-break: break-all; font-size: 12px; }
</style>
