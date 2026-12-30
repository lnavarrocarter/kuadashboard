<template>
  <div class="dv" data-test="data-viewer" @keydown="onKeydown">
    <div class="dv-bar">
      <span v-if="locked" class="dv-locked mono-xs" data-test="data-locked">{{ schema }}.{{ table }}</span>
      <label v-if="!locked" class="dv-field">
        <span>{{ t('databases.data.schema') }}</span>
        <select v-model="schema" class="ctrl-select" :disabled="hasPending" data-test="data-schema" @change="chooseSchema">
          <option value="" disabled>{{ t('databases.data.chooseSchema') }}</option>
          <option v-for="name in schemaNames" :key="name" :value="name">{{ name }}</option>
        </select>
      </label>
      <label v-if="!locked" class="dv-field dv-grow">
        <span>{{ t('databases.data.table') }}</span>
        <select v-model="table" class="ctrl-select" :disabled="!schema || hasPending" data-test="data-table" @change="chooseTable">
          <option value="" disabled>{{ t('databases.data.chooseTable') }}</option>
          <option v-for="item in tableItems" :key="item.name" :value="item.name">
            {{ item.name }}{{ item.estimatedRows != null ? ` · ~${item.estimatedRows.toLocaleString()}` : '' }}{{ item.type === 'view' ? ` · ${t('databases.data.view')}` : '' }}
          </option>
        </select>
      </label>
      <label class="dv-field">
        <span>{{ t('databases.data.pageSize') }}</span>
        <select v-model.number="limit" class="ctrl-select" :disabled="hasPending" data-test="data-limit" @change="load(0)">
          <option v-for="size in PAGE_SIZES" :key="size" :value="size">{{ size }}</option>
        </select>
      </label>
      <button class="btn sm" type="button" :disabled="!table || loading || hasPending" data-test="data-reload" @click="load(offset)">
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
          <input v-if="!VALUELESS.has(filter.op)" v-model="filter.value" class="ctrl-input" :placeholder="t('databases.data.value')" :data-test="`data-filter-value-${index}`" @keydown.enter.stop="load(0)" />
          <button class="btn btn-icon" type="button" :disabled="hasPending" :aria-label="t('databases.data.removeFilter')" @click="removeFilter(index)"><i data-lucide="x"></i></button>
        </div>
        <button class="btn sm" type="button" :disabled="filters.length >= 10 || !columnNames.length || hasPending" data-test="data-add-filter" @click="addFilter"><i data-lucide="filter"></i> {{ t('databases.data.addFilter') }}</button>
        <button v-if="filters.length" class="btn sm primary" type="button" :disabled="hasPending" data-test="data-apply" @click="load(0)">{{ t('databases.data.apply') }}</button>
        <span class="dv-spacer"></span>
        <button class="btn sm" type="button" :disabled="!page?.rows.length" data-test="data-export-csv" @click="exportPage('csv')"><i data-lucide="download"></i> CSV</button>
        <button class="btn sm" type="button" :disabled="!page?.rows.length" data-test="data-export-json" @click="exportPage('json')"><i data-lucide="download"></i> JSON</button>
      </div>

      <!-- Editing tools (#557): nothing is written until the pending changes are applied -->
      <div v-if="page" class="dv-tools" data-test="data-tools">
        <template v-if="page.editable">
          <button class="btn sm" type="button" data-test="data-add-row" :title="t('databases.edit.addRowHint')" @click="addRow"><i data-lucide="plus"></i> {{ t('databases.edit.addRow') }}</button>
          <button class="btn sm" type="button" :disabled="!targetRows.length" data-test="data-delete-rows" @click="removeRows"><i data-lucide="trash-2"></i> {{ t('databases.edit.deleteRows', { n: targetRows.length || '' }) }}</button>
          <button class="btn sm" type="button" :disabled="!canSetNull" data-test="data-set-null" @click="setNull">NULL</button>
          <button class="btn sm" type="button" :disabled="!canRevert" data-test="data-revert" @click="revertSelection"><i data-lucide="undo-2"></i> {{ t('databases.edit.revert') }}</button>
          <span class="dv-sep"></span>
        </template>
        <button class="btn sm" type="button" :class="{ active: formView }" :disabled="!current" data-test="data-form-toggle" @click="formView = !formView">
          <i :data-lucide="formView ? 'table' : 'panel-right'"></i> {{ formView ? t('databases.edit.gridView') : t('databases.edit.formView') }}
        </button>
        <span class="dv-spacer"></span>
        <span v-if="!page.editable" class="text-dim dv-readonly" data-test="data-readonly">
          <i data-lucide="lock"></i> {{ readOnlyReason }}
        </span>
        <span v-else class="text-dim dv-hint">{{ t('databases.edit.keys') }}</span>
      </div>

      <p v-if="page && !page.keyKind" class="text-dim my-hint" data-test="data-no-key">{{ t('databases.data.noKey') }}</p>

      <div v-if="page" :class="['dv-main', { 'with-form': formView && current }]">
        <div ref="gridWrap" class="dv-grid-wrap" tabindex="0" data-test="data-grid-wrap">
          <table class="cloud-table dv-grid" data-test="data-grid">
            <thead>
              <tr>
                <th class="dv-num">#</th>
                <th v-for="column in page.columns" :key="column.name" :class="{ sorted: sort.column === column.name }" :title="column.type || ''">
                  <button type="button" class="dv-sort" :disabled="hasPending" :data-test="`data-sort-${column.name}`" @click="toggleSort(column.name)">
                    <i v-if="column.primary" data-lucide="key-round" class="dv-key"></i>
                    {{ column.name }}
                    <small v-if="sort.column === column.name">{{ sort.dir === 'desc' ? '▼' : '▲' }}</small>
                  </button>
                  <div class="dv-type">{{ column.type }}<span v-if="!column.nullable"> · NOT NULL</span><span v-if="column.generated"> · {{ t('databases.edit.generated') }}</span></div>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in gridRows" :key="row.id" :class="{ 'dv-new': row.kind === 'new', 'dv-removed': row.removed, 'dv-row-selected': selectedRows.has(row.id) }" :data-test="`data-row-${row.id}`">
                <td class="dv-num" :title="t('databases.edit.selectRow')" @click="toggleRow(row.id, $event)">{{ row.kind === 'new' ? '+' : page.offset + row.index + 1 }}</td>
                <td v-for="(column, columnIndex) in page.columns" :key="columnIndex"
                  :class="cellClass(row, columnIndex)"
                  :data-test="`data-cell-${row.id}-${columnIndex}`"
                  @click="select(row.id, columnIndex)" @dblclick="startEdit(row.id, columnIndex)">
                  <input v-if="isEditing(row.id, columnIndex)" ref="inlineInput" v-model="editing.draft" class="dv-inline" data-test="data-inline-input"
                    @keydown.enter.prevent.stop="commitEdit('down')" @keydown.tab.prevent.stop="commitEdit($event.shiftKey ? 'left' : 'right')"
                    @keydown.esc.prevent.stop="cancelEdit" @blur="commitEdit(null)" />
                  <template v-else>
                    <span v-if="row.kind === 'new' && row.values[columnIndex] === undefined" class="dv-default">{{ column.auto || column.generated ? t('databases.edit.auto') : 'DEFAULT' }}</span>
                    <template v-else>{{ row.values[columnIndex] === null ? 'NULL' : row.values[columnIndex] }}</template><span v-if="row.kind === 'row' && cutAt(row.index, columnIndex) && !changed(row, columnIndex)" class="dv-cut">…</span>
                  </template>
                </td>
              </tr>
            </tbody>
          </table>
          <div v-if="!gridRows.length" class="empty-row" data-test="data-no-rows">{{ t('databases.data.noRows') }}</div>
        </div>

        <!-- Form view: one row as fields, like a record card -->
        <aside v-if="formView && current" class="dv-form" data-test="data-form">
          <div class="dv-form-head">
            <button class="btn btn-icon" type="button" :disabled="!neighbour(-1)" :aria-label="t('databases.edit.previousRow')" data-test="data-form-prev" @click="moveRow(-1)"><i data-lucide="chevron-up"></i></button>
            <button class="btn btn-icon" type="button" :disabled="!neighbour(1)" :aria-label="t('databases.edit.nextRow')" data-test="data-form-next" @click="moveRow(1)"><i data-lucide="chevron-down"></i></button>
            <strong>{{ currentRow?.kind === 'new' ? t('databases.edit.newRow') : t('databases.edit.rowNumber', { n: page.offset + (currentRow?.index ?? 0) + 1 }) }}</strong>
          </div>
          <label v-for="(column, columnIndex) in page.columns" :key="column.name" class="dv-form-field">
            <span><i v-if="column.primary" data-lucide="key-round" class="dv-key"></i> {{ column.name }} <small class="text-dim">{{ column.type }}{{ column.nullable ? '' : ' · NOT NULL' }}</small></span>
            <textarea :value="formValue(columnIndex)" :class="['ctrl-input', 'code-input', { 'dv-changed-field': changed(currentRow, columnIndex) }]" rows="1"
              :disabled="!cellEditable(current.rowId, columnIndex) || needsFetch(current.rowId, columnIndex)" :placeholder="formPlaceholder(columnIndex)"
              :data-test="`data-form-${column.name}`" @change="setFromForm(columnIndex, $event.target.value)"></textarea>
            <button v-if="needsFetch(current.rowId, columnIndex)" class="btn sm" type="button" @click="startEdit(current.rowId, columnIndex)">{{ t('databases.edit.loadWhole') }}</button>
          </label>
        </aside>
      </div>

      <div v-if="page" class="dv-pager">
        <button class="btn sm" type="button" :disabled="loading || page.offset === 0 || hasPending" data-test="data-prev" @click="load(Math.max(0, page.offset - page.limit))">‹ {{ t('databases.data.previous') }}</button>
        <span class="text-dim" data-test="data-range">{{ rangeText }}</span>
        <button class="btn sm" type="button" :disabled="loading || !page.hasMore || hasPending" data-test="data-next" @click="load(page.offset + page.limit)">{{ t('databases.data.next') }} ›</button>
        <span class="dv-spacer"></span>
        <span v-if="page.readAt" class="text-dim mono-xs">{{ t('mysql.readAt', { when: new Date(page.readAt).toLocaleTimeString() }) }}</span>
      </div>

      <!-- Cell detail, and the editor for long text and JSON -->
      <div v-if="detail" class="dv-detail" data-test="data-cell">
        <div class="dv-detail-head">
          <strong>{{ detail.column.name }}</strong>
          <span class="text-dim">{{ detail.column.type }}</span>
          <span v-if="detail.cut" class="text-dim">· {{ t('databases.data.cut', { shown: String(detail.value ?? '').length, total: detail.cut }) }}</span>
          <span v-if="detail.binary" class="text-dim">· {{ t('databases.data.binary', { bytes: detail.binary }) }}</span>
          <span class="dv-spacer"></span>
          <template v-if="longEdit">
            <span v-if="longEdit.invalid" class="dv-invalid" data-test="data-json-invalid">{{ t('databases.edit.invalidJson') }}</span>
            <button class="btn sm" type="button" @click="longEdit = null">{{ t('databases.edit.cancel') }}</button>
            <button class="btn sm primary" type="button" :disabled="longEdit.invalid" data-test="data-long-save" @click="saveLong">{{ t('databases.edit.keep') }}</button>
          </template>
          <button v-else-if="detail.editable" class="btn sm" type="button" data-test="data-long-edit" @click="startEdit(selected.rowId, selected.column, { long: true })"><i data-lucide="pencil"></i> {{ t('databases.edit.editValue') }}</button>
          <button class="btn btn-icon" type="button" :aria-label="t('databases.data.closeCell')" @click="selected = null; longEdit = null"><i data-lucide="x"></i></button>
        </div>
        <textarea v-if="longEdit" v-model="longEdit.draft" class="dv-long" spellcheck="false" data-test="data-long-input" @input="validateLong"></textarea>
        <pre v-else class="dv-value">{{ detail.value === null ? 'NULL' : prettyValue(detail.value) }}</pre>
      </div>

      <!-- Pending changes: the bar stays until they are applied or discarded -->
      <div v-if="hasPending" class="dv-pending" data-test="data-pending">
        <i data-lucide="pencil"></i>
        <strong>{{ t('databases.edit.pending', { n: pending }) }}</strong>
        <span class="text-dim">{{ t('databases.edit.pendingHint') }}</span>
        <span class="dv-spacer"></span>
        <button class="btn sm" type="button" data-test="data-discard" @click="discard">{{ t('databases.edit.discard') }}</button>
        <button class="btn sm primary" type="button" data-test="data-preview" @click="openPreview"><i data-lucide="eye"></i> {{ t('databases.edit.review') }}</button>
      </div>

      <div v-if="lastApplied && !hasPending" class="dv-applied" data-test="data-applied">
        <i data-lucide="check-circle-2"></i>
        <span>{{ t('databases.edit.applied', { n: lastApplied.total }) }}</span>
        <!-- SQLite (#549): the copy KUA took of the file before the change -->
        <span v-if="'backup' in lastApplied" class="text-dim dv-backup" data-test="data-backup">{{ lastApplied.backup ? t('databases.edit.backup', { path: lastApplied.backup }) : t('databases.edit.noBackup') }}</span>
        <span class="dv-spacer"></span>
        <template v-if="lastApplied.undoId">
          <input v-if="page?.production" v-model="undoConfirm" class="ctrl-input dv-confirm" :placeholder="table" data-test="data-undo-confirm" />
          <button class="btn sm" type="button" :disabled="busy || (page?.production && undoConfirm !== table)" data-test="data-undo" @click="undoLast"><i data-lucide="undo-2"></i> {{ t('databases.edit.undo') }}</button>
        </template>
        <button class="btn btn-icon" type="button" :aria-label="t('databases.data.closeCell')" @click="lastApplied = null"><i data-lucide="x"></i></button>
      </div>
    </template>

    <!-- Review: the statements KUA will run, then apply in one transaction -->
    <div v-if="review" class="modal-overlay" data-test="data-review" @click.self="review = null">
      <div class="modal-box dv-review" role="dialog" aria-modal="true">
        <div class="modal-header">
          <span><i data-lucide="eye"></i> {{ t('databases.edit.reviewTitle', { table: `${schema}.${table}` }) }}</span>
          <button class="btn-close" :aria-label="t('databases.data.closeCell')" @click="review = null">✕</button>
        </div>
        <div class="modal-body">
          <p class="text-dim">{{ t('databases.edit.reviewHint', { user: page?.writer || '' }) }}</p>
          <div class="dv-counts">
            <span v-if="review.counts.update" class="dv-count upd">{{ t('databases.edit.countUpdate', { n: review.counts.update }) }}</span>
            <span v-if="review.counts.insert" class="dv-count ins">{{ t('databases.edit.countInsert', { n: review.counts.insert }) }}</span>
            <span v-if="review.counts.delete" class="dv-count del">{{ t('databases.edit.countDelete', { n: review.counts.delete }) }}</span>
          </div>
          <ol class="dv-statements" data-test="data-statements">
            <li v-for="(statement, index) in review.statements" :key="index" :class="`dv-st-${statement.op}`">
              <code>{{ statement.sql }}</code>
              <div class="dv-params"><span v-for="(param, i) in statement.params" :key="i"><b>{{ placeholder(i) }}</b> {{ param === null ? 'NULL' : `'${param}'` }}</span></div>
            </li>
          </ol>
          <label v-if="page?.production" class="field-label dv-prod">
            <span>{{ t('databases.edit.typeTable', { table }) }}</span>
            <input v-model="review.confirm" class="ctrl-input" :placeholder="table" data-test="data-confirm" />
          </label>
          <p v-if="review.error" class="alert-error" role="alert" data-test="data-apply-error">{{ review.error }}</p>
        </div>
        <div class="modal-footer">
          <button v-if="review.stale" class="btn sm" type="button" data-test="data-discard-reload" @click="discardAndReload">{{ t('databases.edit.discardReload') }}</button>
          <span class="dv-spacer"></span>
          <button class="btn sm" type="button" @click="review = null">{{ t('databases.edit.back') }}</button>
          <button class="btn sm primary" type="button" :disabled="busy || (page?.production && review.confirm !== table)" data-test="data-apply-changes" @click="applyChanges">
            <i data-lucide="check"></i> {{ busy ? t('common.loading') : t('databases.edit.applyChanges') }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, reactive, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { trackPendingChanges } from '../../composables/usePendingChanges'
import { buildEdits, cellKey, isJsonType, pendingCount, prettyValue, wholeValue } from '../../utils/dataEdits'

const props = defineProps({
  profileId: { type: String, required: true },
  schemas: { type: Array, default: () => [] },
  tables: { type: Array, default: () => [] },
  engine: { type: String, default: 'mysql' },
  // A workspace tab (#560) opens one table and keeps it: no schema or table picker.
  initialSchema: { type: String, default: '' },
  initialTable: { type: String, default: '' },
  locked: { type: Boolean, default: false },
})
const emit = defineEmits(['pending'])

const { t } = useI18n()
const { apiFetch } = useApi()

const PAGE_SIZES = [50, 100, 200, 500]
const OPERATORS = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'contains', 'startsWith', 'isNull', 'notNull']
const VALUELESS = new Set(['isNull', 'notNull'])
const LONG_TEXT = 120

const schema = ref('')
const table = ref('')
const limit = ref(100)
const offset = ref(0)
const filters = ref([])
const sort = ref({ column: '', dir: 'asc' })
const page = ref(null)
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const needsDesktop = ref(false)
const selected = ref(null) // { rowId, column }
const selectedRows = ref(new Set())
const editing = ref(null) // { rowId, column, draft }
const longEdit = ref(null) // { rowId, column, draft, invalid }
const formView = ref(false)
const review = ref(null)
const lastApplied = ref(null)
const undoConfirm = ref('')
const inlineInput = ref(null)
const gridWrap = ref(null)
let requestId = 0

// Pending changes, kept apart from the rows the server sent (lib/databases/edits.js applies them).
const state = reactive({ changes: {}, added: [], removed: {}, full: {} })
const history = []

const schemaNames = computed(() => props.schemas.map(item => item.name))
const tableItems = computed(() => props.tables.filter(item => item.schema === schema.value))
const columnNames = computed(() => (page.value?.columns || []).map(column => column.name))
const pending = computed(() => pendingCount(state))
const hasPending = computed(() => pending.value > 0)
const rangeText = computed(() => {
  if (!page.value?.rows.length) return t('databases.data.noRowsShort')
  return t('databases.data.range', { from: (page.value.offset + 1).toLocaleString(), to: (page.value.offset + page.value.rows.length).toLocaleString() })
})
const readOnlyReason = computed(() => {
  if (!page.value?.keyKind) return t('databases.edit.readOnlyNoKey')
  if (!page.value?.writer) return t(page.value?.engine === 'sqlite' ? 'databases.edit.readOnlySqlite' : 'databases.edit.readOnlyNoWriter')
  return t('databases.edit.readOnly')
})

// Loaded rows ("r3") and new rows ("n0"), as the grid shows them with pending values applied.
const parseId = id => ({ kind: id[0] === 'n' ? 'new' : 'row', index: Number(id.slice(1)) })
const gridRows = computed(() => {
  if (!page.value) return []
  const loaded = page.value.rows.map((values, index) => ({
    id: `r${index}`, kind: 'row', index, removed: Boolean(state.removed[index]),
    values: values.map((value, column) => (state.changes[index] && column in state.changes[index] ? state.changes[index][column] : (state.full[cellKey(index, column)] ?? value))),
  }))
  const added = state.added.map((values, index) => ({ id: `n${index}`, kind: 'new', index, removed: false, values: page.value.columns.map((_, column) => values[column]) }))
  return [...loaded, ...added]
})
const rowById = id => gridRows.value.find(row => row.id === id)
const current = computed(() => (selected.value && rowById(selected.value.rowId) ? selected.value : null))
const currentRow = computed(() => (current.value ? rowById(current.value.rowId) : null))
const targetRows = computed(() => (selectedRows.value.size ? [...selectedRows.value] : current.value ? [current.value.rowId] : []))

const cutAt = (row, column) => page.value?.truncatedCells?.find(([r, c]) => r === row && c === column)?.[2] || 0
const binaryAt = (row, column) => page.value?.binaryCells?.find(([r, c]) => r === row && c === column)?.[2] || 0
const changed = (row, column) => Boolean(row && row.kind === 'row' && state.changes[row.index] && column in state.changes[row.index])
const isEditing = (rowId, column) => editing.value?.rowId === rowId && editing.value?.column === column

function cellEditable(rowId, column) {
  if (!page.value?.editable || !rowId) return false
  const info = page.value.columns[column]
  if (!info || info.generated) return false
  const { kind, index } = parseId(rowId)
  if (kind === 'new') return true
  return !state.removed[index] && !binaryAt(index, column)
}
const needsFetch = (rowId, column) => {
  const { kind, index } = parseId(rowId)
  return kind === 'row' && !wholeValue(page.value, state, index, column).known && !binaryAt(index, column) && !changed({ kind, index }, column)
}
const canSetNull = computed(() => current.value && cellEditable(current.value.rowId, current.value.column) && page.value.columns[current.value.column].nullable)
const canRevert = computed(() => {
  if (!current.value && !selectedRows.value.size) return false
  return targetRows.value.some(id => {
    const { kind, index } = parseId(id)
    return kind === 'new' || state.removed[index] || (state.changes[index] && Object.keys(state.changes[index]).length)
  })
})

function cellClass(row, column) {
  return ['dv-cell', {
    'dv-null': row.values[column] === null,
    'dv-changed': changed(row, column) || (row.kind === 'new' && row.values[column] !== undefined),
    'dv-locked': page.value?.editable && !cellEditable(row.id, column),
    selected: selected.value?.rowId === row.id && selected.value?.column === column,
    editing: isEditing(row.id, column),
  }]
}

const detail = computed(() => {
  if (!current.value || !page.value) return null
  const { rowId, column } = current.value
  const row = rowById(rowId)
  const info = page.value.columns[column]
  if (!row || !info) return null
  const cut = row.kind === 'row' && !changed(row, column) && !state.full[cellKey(row.index, column)] ? cutAt(row.index, column) : 0
  return { column: info, value: row.values[column], cut, binary: row.kind === 'row' ? binaryAt(row.index, column) : 0, editable: cellEditable(rowId, column) }
})

// ── Reading ──────────────────────────────────────────────────────────────────
function clearPending() {
  state.changes = {}
  state.added = []
  state.removed = {}
  state.full = {}
  history.length = 0
  selectedRows.value = new Set()
  editing.value = null
  longEdit.value = null
}
function chooseSchema() {
  table.value = ''
  page.value = null
  error.value = ''
  clearPending()
}
function chooseTable() {
  filters.value = []
  sort.value = { column: '', dir: 'asc' }
  lastApplied.value = null
  clearPending()
  load(0)
}
function addFilter() { filters.value.push({ column: columnNames.value[0], op: 'eq', value: '' }) }
function removeFilter(index) { filters.value.splice(index, 1); load(0) }
function toggleSort(name) {
  sort.value = sort.value.column === name ? { column: name, dir: sort.value.dir === 'asc' ? 'desc' : 'asc' } : { column: name, dir: 'asc' }
  load(0)
}

const post = (path, body) => apiFetch(path, { method: 'POST', headers: { 'X-Profile-Id': props.profileId, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

async function load(start) {
  if (!table.value) return
  const id = ++requestId
  loading.value = true
  error.value = ''
  try {
    const data = await post('/api/cloud/mysql/data/rows', {
      schema: schema.value,
      table: table.value,
      limit: limit.value,
      offset: start,
      ...(sort.value.column ? { sort: sort.value } : {}),
      filters: filters.value.filter(filter => filter.column && (VALUELESS.has(filter.op) || String(filter.value ?? '') !== '')).map(filter => ({ column: filter.column, op: filter.op, ...(VALUELESS.has(filter.op) ? {} : { value: String(filter.value) }) })),
    })
    if (id !== requestId) return
    page.value = data
    offset.value = data.offset
    selected.value = null
    needsDesktop.value = false
    clearPending()
  } catch (err) {
    if (id !== requestId) return
    if (err.details?.code === 'DESKTOP_REQUIRED') needsDesktop.value = true
    else error.value = err.message
  } finally {
    if (id === requestId) loading.value = false
  }
}

// ── Selecting and editing ────────────────────────────────────────────────────
function select(rowId, column) {
  if (editing.value && !isEditing(rowId, column)) commitEdit(null)
  selected.value = { rowId, column }
  if (longEdit.value && (longEdit.value.rowId !== rowId || longEdit.value.column !== column)) longEdit.value = null
}
function toggleRow(rowId, event) {
  const next = new Set(event?.ctrlKey || event?.metaKey ? selectedRows.value : [])
  if (selectedRows.value.has(rowId) && (event?.ctrlKey || event?.metaKey)) next.delete(rowId)
  else next.add(rowId)
  selectedRows.value = next
  selected.value = { rowId, column: selected.value?.column ?? 0 }
}

// A cut value is fetched whole before it is edited, so KUA never writes back a cut text.
async function fetchWhole(index, column) {
  const key = Object.fromEntries(page.value.primaryKey.map(name => [name, String(page.value.rows[index][page.value.columns.findIndex(item => item.name === name)])]))
  const answer = await post('/api/cloud/mysql/data/cell', { schema: schema.value, table: table.value, key, column: page.value.columns[column].name })
  if (answer.binary) throw new Error(t('databases.data.binary', { bytes: answer.binary }))
  state.full[cellKey(index, column)] = answer.value
}

async function startEdit(rowId, column, { long = false } = {}) {
  if (!cellEditable(rowId, column)) return
  select(rowId, column)
  const { kind, index } = parseId(rowId)
  try {
    if (kind === 'row' && needsFetch(rowId, column)) await fetchWhole(index, column)
  } catch (err) { error.value = err.message; return }
  const value = rowById(rowId).values[column]
  const info = page.value.columns[column]
  const text = value === null || value === undefined ? '' : String(value)
  // Long text, several lines and JSON open in the detail editor; the rest edits in the cell.
  if (long || formView.value || isJsonType(info.type) || text.length > LONG_TEXT || text.includes('\n')) {
    longEdit.value = { rowId, column, draft: isJsonType(info.type) ? prettyValue(text) : text, invalid: false, json: isJsonType(info.type) }
    validateLong()
    return
  }
  editing.value = { rowId, column, draft: text, original: value }
  await nextTick()
  const input = Array.isArray(inlineInput.value) ? inlineInput.value[0] : inlineInput.value
  input?.focus()
  input?.select()
}

function setCell(rowId, column, value) {
  const { kind, index } = parseId(rowId)
  if (kind === 'new') {
    const prev = state.added[index][column]
    if (prev === value) return
    history.push({ type: 'cell', rowId, column, prev, wasSet: column in state.added[index] })
    state.added[index] = { ...state.added[index], [column]: value }
    return
  }
  const whole = wholeValue(page.value, state, index, column)
  const had = state.changes[index] && column in state.changes[index]
  history.push({ type: 'cell', rowId, column, prev: had ? state.changes[index][column] : undefined, wasSet: had })
  const cells = { ...(state.changes[index] || {}) }
  // Typing the value back removes the change.
  if (whole.known && String(whole.value ?? '\u0000null') === String(value ?? '\u0000null')) delete cells[column]
  else cells[column] = value
  state.changes = { ...state.changes, [index]: cells }
}

function commitEdit(move) {
  if (!editing.value) return
  const { rowId, column, draft, original } = editing.value
  editing.value = null
  // An untouched NULL stays NULL; anything typed is text (the NULL button sets NULL).
  if (!(original === null && draft === '') && !(original === undefined && draft === '')) setCell(rowId, column, draft)
  if (move) moveSelection(move)
  gridWrap.value?.focus()
}
function cancelEdit() { editing.value = null; gridWrap.value?.focus() }

function validateLong() {
  if (!longEdit.value) return
  if (!longEdit.value.json || longEdit.value.draft.trim() === '') { longEdit.value.invalid = false; return }
  try { JSON.parse(longEdit.value.draft); longEdit.value.invalid = false } catch { longEdit.value.invalid = true }
}
function saveLong() {
  if (!longEdit.value || longEdit.value.invalid) return
  const { rowId, column, draft, json } = longEdit.value
  // JSON is kept compact, as databases store it.
  setCell(rowId, column, json && draft.trim() ? JSON.stringify(JSON.parse(draft)) : draft)
  longEdit.value = null
}

function setNull() { if (canSetNull.value) setCell(current.value.rowId, current.value.column, null) }

function addRow() {
  state.added = [...state.added, {}]
  history.push({ type: 'add' })
  const rowId = `n${state.added.length - 1}`
  const first = page.value.columns.findIndex(column => !column.auto && !column.generated)
  nextTick(() => startEdit(rowId, Math.max(0, first)))
}

function removeRows() {
  const removed = []
  for (const rowId of targetRows.value) {
    const { kind, index } = parseId(rowId)
    if (kind === 'new') continue
    if (!state.removed[index]) { removed.push(index); state.removed = { ...state.removed, [index]: true } }
  }
  // New rows are simply dropped (last first, so indexes stay valid).
  const dropped = targetRows.value.map(parseId).filter(item => item.kind === 'new').map(item => item.index).sort((a, b) => b - a)
  for (const index of dropped) state.added.splice(index, 1)
  if (removed.length) history.push({ type: 'remove', rows: removed })
  selectedRows.value = new Set()
}

function revertSelection() {
  const rows = targetRows.value
  if (current.value && !selectedRows.value.size) {
    const { kind, index } = parseId(current.value.rowId)
    if (kind === 'row' && state.changes[index] && current.value.column in state.changes[index]) {
      const cells = { ...state.changes[index] }
      delete cells[current.value.column]
      state.changes = { ...state.changes, [index]: cells }
      return
    }
  }
  const drop = []
  for (const rowId of rows) {
    const { kind, index } = parseId(rowId)
    if (kind === 'new') { drop.push(index); continue }
    const removed = { ...state.removed }
    delete removed[index]
    state.removed = removed
    const changes = { ...state.changes }
    delete changes[index]
    state.changes = changes
  }
  for (const index of drop.sort((a, b) => b - a)) state.added.splice(index, 1)
  selectedRows.value = new Set()
}

// Ctrl+Z: the last pending change goes back.
function undoPending() {
  const last = history.pop()
  if (!last) return
  if (last.type === 'add') { state.added.pop(); return }
  if (last.type === 'remove') {
    const removed = { ...state.removed }
    for (const index of last.rows) delete removed[index]
    state.removed = removed
    return
  }
  const { kind, index } = parseId(last.rowId)
  if (kind === 'new') {
    if (!state.added[index]) return
    const values = { ...state.added[index] }
    if (last.wasSet) values[last.column] = last.prev
    else delete values[last.column]
    state.added[index] = values
    return
  }
  const cells = { ...(state.changes[index] || {}) }
  if (last.wasSet) cells[last.column] = last.prev
  else delete cells[last.column]
  state.changes = { ...state.changes, [index]: cells }
}

function moveSelection(direction) {
  if (!selected.value) return
  const ids = gridRows.value.map(row => row.id)
  let rowPos = ids.indexOf(selected.value.rowId)
  let column = selected.value.column
  const columns = page.value.columns.length
  if (direction === 'right') { column += 1; if (column >= columns) { column = 0; rowPos += 1 } }
  if (direction === 'left') { column -= 1; if (column < 0) { column = columns - 1; rowPos -= 1 } }
  if (direction === 'down') rowPos += 1
  if (direction === 'up') rowPos -= 1
  rowPos = Math.max(0, Math.min(ids.length - 1, rowPos))
  selected.value = { rowId: ids[rowPos], column }
}
const neighbour = delta => {
  if (!current.value) return null
  const ids = gridRows.value.map(row => row.id)
  return ids[ids.indexOf(current.value.rowId) + delta] || null
}
function moveRow(delta) { const id = neighbour(delta); if (id) selected.value = { rowId: id, column: selected.value.column } }

function formValue(column) {
  const value = currentRow.value?.values[column]
  return value === null || value === undefined ? '' : prettyValue(value)
}
function formPlaceholder(column) {
  const value = currentRow.value?.values[column]
  if (value === null) return 'NULL'
  if (value === undefined) return page.value.columns[column].auto ? t('databases.edit.auto') : 'DEFAULT'
  return ''
}
function setFromForm(column, value) {
  const info = page.value.columns[column]
  if (isJsonType(info.type) && value.trim()) {
    try { value = JSON.stringify(JSON.parse(value)) } catch { error.value = t('databases.edit.invalidJson'); return }
  }
  setCell(current.value.rowId, column, value)
}

function onKeydown(event) {
  if (review.value) return
  const mod = event.ctrlKey || event.metaKey
  if (mod && event.key.toLowerCase() === 's') { event.preventDefault(); if (hasPending.value) openPreview(); return }
  if (editing.value || longEdit.value || ['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target?.tagName)) return
  if (mod && event.key.toLowerCase() === 'z') { event.preventDefault(); undoPending(); return }
  if (!selected.value) return
  const moves = { ArrowDown: 'down', ArrowUp: 'up', ArrowLeft: 'left', ArrowRight: 'right' }
  if (moves[event.key]) { event.preventDefault(); moveSelection(moves[event.key]) }
  else if (event.key === 'Enter' || event.key === 'F2') { event.preventDefault(); startEdit(selected.value.rowId, selected.value.column) }
  else if (event.key === 'Tab') { event.preventDefault(); moveSelection(event.shiftKey ? 'left' : 'right') }
}

// ── Review, apply and undo ───────────────────────────────────────────────────
const placeholder = index => (props.engine === 'postgres' ? `$${index + 1}` : props.engine === 'mssql' ? `@p${index + 1}` : `#${index + 1}`)

async function openPreview() {
  if (editing.value) commitEdit(null)
  const edits = buildEdits(page.value, state)
  if (!edits.length) return
  busy.value = true
  try {
    const answer = await post('/api/cloud/mysql/data/edits/preview', { schema: schema.value, table: table.value, edits })
    review.value = { ...answer, edits, confirm: '', error: '', stale: false }
  } catch (err) {
    error.value = err.message
  } finally { busy.value = false }
}

async function applyChanges() {
  if (!review.value) return
  busy.value = true
  review.value.error = ''
  try {
    const answer = await post('/api/cloud/mysql/data/edits/apply', { schema: schema.value, table: table.value, edits: review.value.edits, ...(page.value.production ? { confirm: review.value.confirm } : {}) })
    const total = Object.values(answer.counts).reduce((sum, n) => sum + n, 0)
    review.value = null
    await load(offset.value)
    lastApplied.value = { ...answer, total }
    undoConfirm.value = ''
  } catch (err) {
    review.value.error = err.message
    review.value.stale = err.details?.code === 'row_changed'
  } finally { busy.value = false }
}

async function undoLast() {
  if (!lastApplied.value?.undoId) return
  busy.value = true
  try {
    await post('/api/cloud/mysql/data/edits/undo', { undoId: lastApplied.value.undoId, ...(page.value?.production ? { confirm: undoConfirm.value } : {}) })
    lastApplied.value = null
    await load(offset.value)
  } catch (err) {
    error.value = err.message
  } finally { busy.value = false }
}

function discard() { clearPending() }
async function discardAndReload() { review.value = null; clearPending(); await load(offset.value) }

// ── Export ───────────────────────────────────────────────────────────────────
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

// The workspace warns before a tab with pending changes closes, and quitting KUA asks (#565).
watch(pending, count => emit('pending', count), { immediate: true })
trackPendingChanges(pending)
// A connection with one schema (a SQLite file's main, #549) needs no choice.
watch(schemaNames, names => {
  if (!schema.value && names.length === 1 && !props.initialSchema) { schema.value = names[0]; chooseSchema() }
}, { immediate: true })
onMounted(() => {
  if (!props.initialSchema || !props.initialTable) return
  schema.value = props.initialSchema
  table.value = props.initialTable
  chooseTable()
})
// Ctrl+S from the workspace, when the focus is outside the grid.
function save() { if (hasPending.value && !review.value) openPreview() }

// Another connection: start again.
watch(() => props.profileId, () => {
  schema.value = ''
  lastApplied.value = null
  chooseSchema()
})
watch([page, filters, selected, formView, review, lastApplied, () => pending.value, longEdit], () => nextTick(() => createIcons({ icons })), { deep: true })

defineExpose({ state, save, buildEdits: () => buildEdits(page.value, state) })
</script>

<style scoped>
.dv { display: grid; gap: 10px; font-variant-ligatures: none; }
.dv-bar { display: flex; gap: 10px; align-items: flex-end; flex-wrap: wrap; }
.dv-field { display: grid; gap: 4px; font-size: 12px; color: var(--text-dim); min-width: 160px; }
.dv-grow { flex: 1; }
.dv-filters, .dv-tools { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.dv-filter { display: flex; gap: 6px; align-items: center; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 6px; padding: 4px; }
.dv-filter .ctrl-input { width: 180px; }
.dv-spacer { flex: 1; }
.dv-sep { width: 1px; height: 20px; background: var(--border); }
.dv-tools .btn.active { border-color: var(--accent); color: var(--accent); }
.dv-readonly, .dv-hint { font-size: 12px; display: inline-flex; gap: 6px; align-items: center; }
.dv-readonly i { width: 13px; height: 13px; }
.dv-main { display: grid; grid-template-columns: 1fr; gap: 10px; }
.dv-main.with-form { grid-template-columns: minmax(0, 1fr) 340px; }
/* The rows leave room below for the value of the cell picked, so nothing moves under a double click */
.dv-grid-wrap { overflow: auto; max-height: max(220px, calc(100vh - 500px)); border: 1px solid var(--border); border-radius: 6px; outline: none; }
.dv-grid-wrap:focus-visible { border-color: var(--accent); }
.dv-grid { margin: 0; font-size: 12px; }
.dv-grid thead th { text-transform: none; letter-spacing: normal; position: sticky; top: 0; background: var(--bg-panel); z-index: 1; vertical-align: top; white-space: nowrap; }
.dv-grid th.sorted { color: var(--accent); }
.dv-sort { background: none; border: 0; color: inherit; font: inherit; font-weight: 600; cursor: pointer; padding: 0; display: inline-flex; gap: 4px; align-items: center; }
.dv-sort:disabled { cursor: default; }
.dv-key { width: 12px; height: 12px; color: var(--yellow); }
.dv-type { font-weight: 400; color: var(--text-dim); font-family: var(--font-mono, monospace); font-size: 11px; }
.dv-num { color: var(--text-dim); text-align: right; width: 1%; cursor: pointer; user-select: none; }
.dv-cell { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono, monospace); cursor: cell; }
.dv-cell.selected { outline: 1px solid var(--accent); outline-offset: -1px; }
.dv-cell.editing { padding: 0; }
.dv-cell.dv-locked { cursor: not-allowed; }
.dv-changed { background: color-mix(in srgb, var(--yellow) 18%, transparent); }
.dv-new td { background: color-mix(in srgb, var(--green) 12%, transparent); }
.dv-new td.dv-changed { background: color-mix(in srgb, var(--green) 22%, transparent); }
.dv-removed td { text-decoration: line-through; color: var(--red); background: color-mix(in srgb, var(--red) 10%, transparent); }
.dv-row-selected td.dv-num { background: color-mix(in srgb, var(--accent) 25%, transparent); color: var(--text); }
.dv-null, .dv-default { color: var(--text-dim); font-style: italic; }
.dv-cut { color: var(--yellow); }
.dv-inline { width: 100%; min-width: 120px; box-sizing: border-box; font: inherit; padding: 4px 6px; border: 1px solid var(--accent); background: var(--bg); color: var(--text); outline: none; }
.dv-form { border: 1px solid var(--border); border-radius: 6px; background: var(--bg-panel); padding: 8px; display: grid; gap: 8px; align-content: start; max-height: max(220px, calc(100vh - 500px)); overflow: auto; }
.dv-form-head { display: flex; gap: 6px; align-items: center; }
.dv-form-field { display: grid; gap: 4px; font-size: 12px; }
.dv-form-field textarea { min-height: 30px; resize: vertical; font-size: 12px; }
.dv-changed-field { border-color: var(--yellow) !important; }
.dv-pager { display: flex; gap: 10px; align-items: center; }
.dv-detail { border: 1px solid var(--border); border-radius: 6px; background: var(--bg-panel); }
.dv-detail-head { display: flex; gap: 8px; align-items: center; padding: 6px 10px; border-bottom: 1px solid var(--border); font-size: 12px; }
.dv-value { margin: 0; padding: 10px; max-height: 130px; overflow: auto; white-space: pre-wrap; word-break: break-all; font-size: 12px; }
.dv-long { width: 100%; box-sizing: border-box; min-height: 180px; border: 0; padding: 10px; background: var(--bg); color: var(--text); font-family: var(--font-mono, monospace); font-size: 12px; resize: vertical; outline: none; }
.dv-invalid { color: var(--red); }
.dv-pending, .dv-applied { position: sticky; bottom: 0; display: flex; gap: 10px; align-items: center; padding: 8px 12px; border-radius: 6px; font-size: 13px; z-index: 2; }
.dv-pending { background: color-mix(in srgb, var(--yellow) 16%, var(--bg-panel)); border: 1px solid var(--yellow); }
.dv-applied { background: color-mix(in srgb, var(--green) 14%, var(--bg-panel)); border: 1px solid var(--green); }
.dv-pending i, .dv-applied i { width: 16px; height: 16px; }
.dv-backup { font-size: 12px; overflow-wrap: anywhere; }
.dv-confirm { width: 160px; }
.dv-review { width: min(860px, 94vw); }
.dv-locked { align-self: center; color: var(--text-dim); }
.dv-counts { display: flex; gap: 8px; margin: 8px 0; }
.dv-count { font-size: 12px; padding: 2px 8px; border-radius: 10px; border: 1px solid var(--border); }
.dv-count.upd { border-color: var(--yellow); }
.dv-count.ins { border-color: var(--green); }
.dv-count.del { border-color: var(--red); }
.dv-statements { max-height: 46vh; overflow: auto; margin: 0; padding-left: 22px; display: grid; gap: 8px; }
.dv-statements code { display: block; white-space: pre-wrap; word-break: break-word; font-size: 12px; font-variant-ligatures: none; }
.dv-st-update { border-left: 3px solid var(--yellow); padding-left: 8px; }
.dv-st-insert { border-left: 3px solid var(--green); padding-left: 8px; }
.dv-st-delete { border-left: 3px solid var(--red); padding-left: 8px; }
.dv-params { display: flex; flex-wrap: wrap; gap: 4px 12px; font-size: 11px; color: var(--text-dim); font-family: var(--font-mono, monospace); margin-top: 2px; }
.dv-prod { margin-top: 10px; }
.modal-footer { display: flex; gap: 8px; align-items: center; }
</style>
