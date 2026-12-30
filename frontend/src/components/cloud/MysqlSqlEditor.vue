<template>
  <div class="sq" data-test="sql-editor">
    <div class="sq-bar">
      <label class="sq-field">
        <span>{{ isDynamo ? t('databases.sql.region') : isMongo || isRedis || isFirestore ? t('databases.sql.database') : t('databases.data.schema') }}</span>
        <select v-model="schema" class="ctrl-select" data-test="sql-schema" @change="saveDraft">
          <option v-for="name in schemaNames" :key="name" :value="name">{{ name }}</option>
        </select>
      </label>
      <button class="btn sm primary" type="button" :disabled="running || !text.trim()" data-test="sql-run" :title="t('databases.sql.runHint')" @click="runCurrent">
        <i data-lucide="play"></i> {{ running ? t('databases.sql.running') : t('databases.sql.run') }}
      </button>
      <button class="btn sm" type="button" :disabled="running || !text.trim()" data-test="sql-run-all" :title="t('databases.sql.runAllHint')" @click="runAll">
        <i data-lucide="list-end"></i> {{ t('databases.sql.runAll') }}
      </button>
      <button v-if="isMongo" class="btn sm" type="button" :disabled="running || !text.trim()" data-test="sql-explain" :title="t('databases.sql.explainHint')" @click="explainCurrent">
        <i data-lucide="route"></i> {{ t('databases.sql.explain') }}
      </button>
      <button class="btn sm" type="button" :disabled="!text.trim()" data-test="sql-format" :title="t('databases.sql.formatHint')" @click="format">
        <i data-lucide="sparkles"></i> {{ t('databases.sql.format') }}
      </button>
      <button class="btn sm" type="button" :class="{ active: historyOpen }" data-test="sql-history-toggle" @click="historyOpen = !historyOpen">
        <i data-lucide="history"></i> {{ t('databases.sql.history') }} <small v-if="history.length" class="text-dim">{{ history.length }}</small>
      </button>
      <span class="sq-spacer"></span>
      <label class="sq-field sq-inline">
        <span>{{ t('databases.sql.maxRows') }}</span>
        <select v-model.number="limit" class="ctrl-select" data-test="sql-limit">
          <option v-for="size in [50, 100, 200, 500]" :key="size" :value="size">{{ size }}</option>
        </select>
      </label>
    </div>

    <p v-if="needsDesktop" class="gcloud-info-box" data-test="sql-desktop">{{ t('databases.sql.desktopOnly') }}</p>

    <div :class="['sq-main', { 'with-history': historyOpen }]">
      <div class="sq-left">
        <div ref="editorBox" class="sq-editor" :style="{ height: `${editorHeight}px` }">
          <div class="sq-gutter" aria-hidden="true"><div ref="gutter" class="sq-gutter-inner"><div v-for="n in lineCount" :key="n" :class="{ current: n === cursorLine }">{{ n }}</div></div></div>
          <div class="sq-code">
            <!-- The highlighted copy sits under a transparent textarea: typing stays native -->
            <pre ref="layer" class="sq-layer" aria-hidden="true"><code v-html="highlighted"></code></pre>
            <textarea ref="input" v-model="text" class="sq-input" spellcheck="false" autocomplete="off" autocapitalize="off" wrap="off"
              :aria-label="t('databases.sql.editor')" data-test="sql-input"
              @input="onInput" @keydown="onKeydown" @scroll="syncScroll" @click="onCursor" @keyup="onKeyup" @blur="closeSoon"></textarea>
            <span ref="measure" class="sq-measure" aria-hidden="true">M</span>
            <ul v-if="suggest.items.length" class="sq-suggest" role="listbox" :style="suggestStyle" data-test="sql-suggest">
              <li v-for="(item, index) in suggest.items" :key="item.kind + item.label" role="option" :aria-selected="index === suggest.active"
                :class="{ active: index === suggest.active }" @mousedown.prevent="accept(item)">
                <span :class="['sq-kind', item.kind]">{{ t(`databases.sql.kind.${item.kind}`) }}</span>
                <span class="sq-label">{{ item.label }}</span>
                <span v-if="item.detail" class="sq-hint">{{ item.detail }}</span>
              </li>
            </ul>
          </div>
        </div>
        <div class="sq-resize" :title="t('databases.sql.resize')" @mousedown.prevent="startResize"></div>
        <div class="sq-status" data-test="sql-status">
          <span v-if="statements.length > 1">{{ t('databases.sql.statementOf', { n: currentIndex + 1, total: statements.length }) }} ·</span>
          <span>{{ t('databases.sql.keys') }}</span>
          <span class="sq-spacer"></span>
          <!-- Firestore (#626): the most the read at the cursor can cost, before it runs -->
          <span v-if="isFirestore && firestoreEstimate" class="text-dim" data-test="sql-estimate">{{ firestoreEstimate }} ·</span>
          <span class="text-dim">{{ isFirestore ? t('databases.sql.firestoreReadOnly') : isDynamo ? t('databases.sql.dynamoReadOnly') : isRedis ? t('databases.sql.redisReadOnly') : isMongo ? t('databases.sql.mongoReadOnly') : t('databases.sql.readOnly') }}</span>
        </div>

        <!-- Results: one tab per statement run -->
        <div v-if="results.length" class="sq-results" data-test="sql-results">
          <div v-if="results.length > 1" class="sq-tabs" role="tablist">
            <button v-for="(result, index) in results" :key="index" type="button" role="tab" :aria-selected="index === activeResult"
              :class="['sq-tab', { active: index === activeResult, error: result.error }]" :data-test="`sql-result-tab-${index}`" @click="activeResult = index">
              <i :data-lucide="result.error ? 'x-circle' : 'table'"></i> {{ index + 1 }}
            </button>
          </div>
          <template v-if="result">
            <div class="sq-meta">
              <code class="sq-sql" :title="result.sql">{{ firstLine(result.sql) }}</code>
              <span class="sq-spacer"></span>
              <template v-if="!result.error && result.answer">
                <span v-if="switches(result.answer)" data-test="sql-use">{{ t('databases.sql.switched', { name: result.answer.database }) }}</span>
                <span v-else-if="result.answer.plan" data-test="sql-plan">{{ t('databases.sql.plan') }}</span>
                <span v-else-if="!result.answer.confirm" data-test="sql-rowcount">{{ t(isMongo || isFirestore ? 'databases.sql.documents' : isRedis || isDynamo ? 'databases.sql.items' : 'databases.sql.rows', { n: result.answer.rowCount }) }}</span>
                <!-- DynamoDB (#625): whether DynamoDB ran it as a Query or a Scan, and what it cost -->
                <span v-if="isDynamo && result.answer.operation" :class="['badge', `sq-op-${result.answer.operation}`]" data-test="sql-operation">{{ result.answer.operation === 'query' ? 'Query' : 'Scan' }}</span>
                <span v-if="result.answer.cost" class="text-dim" data-test="sql-cost">· {{ costText(result.answer.cost) }}</span>
                <span class="text-dim">· {{ result.answer.elapsedMs }} ms</span>
                <span v-if="result.answer.truncated" class="sq-cut" data-test="sql-truncated">· {{ result.answer.truncated === 'bytes' ? t('databases.sql.cutBytes') : t('databases.sql.cutRows', { n: result.answer.limit }) }}</span>
                <!-- Redis (#624): SCAN and its family answer a cursor; the next page asks again from it -->
                <template v-if="isRedis && result.answer.cursor !== undefined">
                  <span class="text-dim" data-test="sql-cursor">· {{ result.answer.cursor === '0' ? t('databases.sql.scanDone') : t('databases.sql.cursor', { cursor: result.answer.cursor }) }}</span>
                  <button v-if="result.answer.cursor !== '0' && nextPage(result)" class="btn sm" type="button" :disabled="running" data-test="sql-next-page" @click="runNext(result)"><i data-lucide="chevron-right"></i> {{ t('databases.sql.nextPage') }}</button>
                </template>
                <button v-if="(isDynamo || isFirestore) && result.answer.cursor" class="btn sm" type="button" :disabled="running" data-test="sql-next-page" @click="runNext(result)"><i data-lucide="chevron-right"></i> {{ t('databases.sql.nextPage') }}</button>
                <div v-if="result.answer.documents" class="sq-view" role="group" :aria-label="t('databases.sql.view')">
                  <button class="btn sm" type="button" :class="{ active: view === 'table' }" data-test="sql-view-table" @click="view = 'table'"><i data-lucide="table"></i> {{ t('databases.sql.viewTable') }}</button>
                  <button class="btn sm" type="button" :class="{ active: view === 'json' }" data-test="sql-view-json" @click="view = 'json'"><i data-lucide="braces"></i> JSON</button>
                </div>
                <button class="btn sm" type="button" data-test="sql-export-csv" @click="exportResult('csv')"><i data-lucide="download"></i> CSV</button>
                <button class="btn sm" type="button" data-test="sql-export-json" @click="exportResult('json')"><i data-lucide="download"></i> JSON</button>
              </template>
            </div>
            <p v-if="result.error" class="alert-error sq-error" role="alert" data-test="sql-error">{{ result.error }}</p>
            <!-- DynamoDB (#625): a statement that scans the table runs only once the person says so -->
            <!-- Firestore (#626): a query that needs a composite index; Firestore's link creates it, KUA does not -->
            <div v-else-if="result.answer && result.answer.needsIndex" class="gcloud-info-box sq-scan" data-test="sql-needs-index">
              <p><strong>{{ t('databases.sql.index.title') }}</strong></p>
              <p>{{ t('databases.sql.index.body') }}</p>
              <a class="btn sm" :href="result.answer.needsIndex" target="_blank" rel="noopener noreferrer" data-test="sql-index-link"><i data-lucide="external-link"></i> {{ t('databases.sql.index.open') }}</a>
            </div>
            <div v-else-if="result.answer && result.answer.confirm === 'scan'" class="gcloud-info-box sq-scan" data-test="sql-scan-confirm">
              <p><strong>{{ t('databases.sql.scan.title', { table: result.answer.index ? `${result.answer.table}.${result.answer.index}` : result.answer.table }) }}</strong></p>
              <p>{{ t(`databases.sql.scan.reason.${result.answer.reason}`, { key: result.answer.partitionKey || '' }) }}</p>
              <p data-test="sql-scan-estimate">{{ scanEstimate(result.answer) }}</p>
              <button class="btn sm" type="button" :disabled="running" data-test="sql-scan-run" @click="run([result.sql], { extra: { confirmScan: true } })"><i data-lucide="play"></i> {{ t('databases.sql.scan.run') }}</button>
            </div>
            <div v-else-if="result.write" class="sq-written" data-test="sql-written">
              <i data-lucide="check"></i>
              <span data-test="sql-written-text">{{ t(`databases.sql.write.done.${result.write.op}`, { n: result.write.rows, table: `${result.write.schema}.${result.write.table}` }) }}</span>
              <!-- SQLite (#549): the copy KUA took of the file before the change -->
              <span v-if="'backup' in result.write" class="text-dim sq-backup" data-test="sql-backup">{{ result.write.backup ? t('databases.edit.backup', { path: result.write.backup }) : t('databases.edit.noBackup') }}</span>
              <span class="sq-spacer"></span>
              <template v-if="result.write.undoId && !result.write.undone">
                <input v-if="result.write.production" v-model="result.write.undoConfirm" class="ctrl-input sq-confirm" :placeholder="result.write.table" data-test="sql-undo-confirm" />
                <button class="btn sm" type="button" :disabled="result.write.undoing || (result.write.production && result.write.undoConfirm !== result.write.table)" data-test="sql-undo" @click="undoWrite(result)">
                  <i data-lucide="rotate-ccw"></i> {{ t('databases.sql.write.undo') }}
                </button>
              </template>
              <span v-else-if="result.write.undone" class="text-dim" data-test="sql-undone">{{ t('databases.sql.write.undone') }}</span>
              <span v-else class="text-dim">{{ t('databases.sql.write.noUndo') }}</span>
              <p v-if="result.write.undoError" class="alert-error" role="alert">{{ result.write.undoError }}</p>
            </div>
            <pre v-else-if="result.answer && result.answer.documents && (view === 'json' || result.answer.plan)" class="sq-json" data-test="sql-json">{{ jsonOf(result.answer) }}</pre>
            <!-- The value of a cell opens beside the rows, as a document does in its viewer -->
            <div v-else-if="result.answer && !switches(result.answer)" :class="['sq-out', { 'with-cell': cellValue !== undefined }]">
              <div class="sq-grid-wrap">
                <table class="cloud-table sq-grid" data-test="sql-grid">
                  <thead><tr><th class="sq-num">#</th><th v-for="(column, index) in result.answer.columns" :key="index" :title="column.table ? `${column.table}.${column.name}` : column.name">{{ column.name }}</th></tr></thead>
                  <tbody>
                    <tr v-for="(row, rowIndex) in result.answer.rows" :key="rowIndex">
                      <td class="sq-num">{{ rowIndex + 1 }}</td>
                      <td v-for="(value, columnIndex) in row" :key="columnIndex" :class="['sq-cell', { 'sq-null': value === null, selected: cell && cell.row === rowIndex && cell.column === columnIndex }]" @click="pickCell(rowIndex, columnIndex, $event.currentTarget)">{{ value === null ? 'NULL' : value }}</td>
                    </tr>
                  </tbody>
                </table>
                <div v-if="!result.answer.rows.length" class="empty-row">{{ t('databases.sql.noRows') }}</div>
              </div>
              <aside v-if="cellValue !== undefined" ref="cellPanel" class="sq-detail" data-test="sql-cell">
                <div class="sq-detail-head">
                  <strong>{{ result.answer.columns[cell.column]?.name }}</strong>
                  <span class="sq-spacer"></span>
                  <button class="btn sm" type="button" @click="copy(cellValue)"><i data-lucide="copy"></i> {{ t('databases.sql.copy') }}</button>
                  <button class="btn btn-icon" type="button" :aria-label="t('databases.data.closeCell')" @click="cell = null"><i data-lucide="x"></i></button>
                </div>
                <pre class="sq-value">{{ cellValue === null ? 'NULL' : prettyValue(cellValue) }}</pre>
              </aside>
            </div>
          </template>
        </div>
      </div>

      <!-- History: kept on this computer only, per connection -->
      <aside v-if="historyOpen" class="sq-history" data-test="sql-history">
        <div class="sq-history-head">
          <strong>{{ t('databases.sql.history') }}</strong>
          <span class="sq-spacer"></span>
          <button class="btn sm" type="button" :disabled="!history.length" data-test="sql-history-clear" @click="clearHistory">{{ t('databases.sql.clear') }}</button>
        </div>
        <input v-model="historyFilter" class="ctrl-input" :placeholder="t('databases.sql.searchHistory')" data-test="sql-history-search" />
        <p class="text-dim sq-history-note">{{ t('databases.sql.historyNote') }}</p>
        <button v-for="(item, index) in shownHistory" :key="item.at + index" type="button" class="sq-history-item" :data-test="`sql-history-${index}`" @click="loadHistory(item)">
          <code>{{ item.sql }}</code>
          <span class="text-dim">
            <i :data-lucide="item.ok ? 'check' : 'x'" :class="item.ok ? 'ok' : 'bad'"></i>
            {{ new Date(item.at).toLocaleString() }}<template v-if="item.ok"> · {{ t('databases.sql.rows', { n: item.rows }) }} · {{ item.ms }} ms</template>
          </span>
        </button>
        <div v-if="!shownHistory.length" class="empty-row">{{ t('databases.sql.noHistory') }}</div>
      </aside>
    </div>

    <!-- A write: the rows it touches, from a run KUA rolled back, before it is applied -->
    <div v-if="review" class="modal-overlay" data-test="sql-review" @click.self="closeReview">
      <div class="modal-box sq-review" role="dialog" aria-modal="true">
        <div class="modal-header">
          <span><i data-lucide="eye"></i> {{ t('databases.sql.write.title', { op: review.answer.op.toUpperCase(), table: `${review.answer.schema}.${review.answer.table}` }) }}</span>
          <button class="btn-close" :aria-label="t('common.cancel')" @click="closeReview">✕</button>
        </div>
        <div class="modal-body">
          <pre class="sq-review-sql">{{ review.sql }}</pre>
          <p data-test="sql-review-count"><strong>{{ t(`databases.sql.write.count.${review.answer.op}`, { n: review.answer.rows }) }}</strong></p>
          <p class="text-dim">{{ t('databases.sql.write.hint', { user: review.answer.writer }) }}</p>
          <p v-if="review.answer.noWhere" class="alert-error" data-test="sql-review-nowhere">{{ t('databases.sql.write.noWhere') }}</p>
          <p v-if="!review.answer.undo && review.answer.rows" class="gcloud-info-box" data-test="sql-review-noundo">{{ t(review.answer.op === 'insert' ? 'databases.sql.write.noUndoInsert' : 'databases.sql.write.noUndoRows') }}</p>
          <template v-for="part in reviewParts" :key="part.id">
            <h4 class="sq-review-h">{{ t(`databases.sql.write.${part.id}`) }}<small v-if="review.answer.rows > part.rows.length" class="text-dim"> · {{ t('databases.sql.write.first', { n: part.rows.length }) }}</small></h4>
            <div class="sq-grid-wrap sq-review-grid">
              <table class="cloud-table sq-grid" :data-test="`sql-review-${part.id}`">
                <thead><tr><th v-for="column in review.answer.columns" :key="column">{{ column }}</th></tr></thead>
                <tbody>
                  <tr v-for="(row, rowIndex) in part.rows" :key="rowIndex" :class="`sq-row-${part.id}`">
                    <td v-for="(value, columnIndex) in row" :key="columnIndex" :class="['sq-cell', { 'sq-null': value === null, 'sq-changed': part.changed?.[rowIndex]?.[columnIndex] }]">{{ value === null ? 'NULL' : value }}</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </template>
          <label v-if="review.answer.production" class="field-label sq-review-confirm">
            <span>{{ t('databases.edit.typeTable', { table: review.answer.table }) }}</span>
            <input v-model="review.confirm" class="ctrl-input" :placeholder="review.answer.table" data-test="sql-review-confirm" />
          </label>
          <p v-if="review.error" class="alert-error" role="alert" data-test="sql-review-error">{{ review.error }}</p>
        </div>
        <div class="modal-footer">
          <button class="btn" type="button" data-test="sql-review-cancel" @click="closeReview">{{ t('common.cancel') }}</button>
          <button v-if="review.stale" class="btn" type="button" data-test="sql-review-again" :disabled="review.busy" @click="previewWrite(review.sql)">{{ t('databases.sql.write.again') }}</button>
          <button class="btn primary" type="button" data-test="sql-review-apply"
            :disabled="review.busy || review.stale || !review.answer.rows || (review.answer.production && review.confirm !== review.answer.table)" @click="applyWrite">
            {{ t('databases.sql.write.apply', { n: review.answer.rows }) }}
          </button>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { prettyValue } from '../../utils/dataEdits'
import { KEYWORDS, MSSQL_SNIPPETS, SNIPPETS, completionContext, expandSnippet, formatSql, highlight, splitStatements, statementAt, writeKind } from '../../utils/sqlText'
import * as mongoText from '../../utils/mongoText'
import * as redisText from '../../utils/redisText'
import * as firestoreText from '../../utils/firestoreText'

const props = defineProps({
  profileId: { type: String, required: true },
  schemas: { type: Array, default: () => [] },
  tables: { type: Array, default: () => [] },
  engine: { type: String, default: 'mysql' },
  // A workspace tab (#560) keeps its own draft; the history stays one per connection.
  draftId: { type: String, default: '' },
  initialSchema: { type: String, default: '' },
  initialText: { type: String, default: '' },
})

const { t } = useI18n()
const { apiFetch } = useApi()

const HISTORY_MAX = 100
const SYSTEM = new Set(['information_schema', 'performance_schema', 'mysql', 'sys', 'pg_catalog', 'admin', 'config', 'local', 'INFORMATION_SCHEMA', 'guest'])
const draftKey = () => `kua.sqlEditor.draft.${props.profileId}${props.draftId ? `.${props.draftId}` : ''}`
const historyKey = () => `kua.sqlEditor.history.${props.profileId}`
const read = (key, fallback) => { try { return JSON.parse(localStorage.getItem(key) || 'null') ?? fallback } catch { return fallback } }
const write = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)) } catch { /* this computer's convenience only */ } }

const text = ref('')
const schema = ref('')
const limit = ref(100)
const running = ref(false)
const needsDesktop = ref(false)
const results = ref([])
// MongoDB (#623): documents as a table (one column per top-level field) or as JSON.
const view = ref('table')
const activeResult = ref(0)
const cell = ref(null)
const cellPanel = ref(null)
const history = ref([])
const historyOpen = ref(false)
const historyFilter = ref('')
const cursor = ref(0)
const editorHeight = ref(220)
const columnsBySchema = reactive({})
// MongoDB (#623): the collections of each database, read with its fields when it is chosen.
const collectionsBySchema = reactive({})
const suggest = reactive({ items: [], active: 0, start: 0, top: 0, left: 0 })

const input = ref(null)
const layer = ref(null)
const gutter = ref(null)
const measure = ref(null)
const editorBox = ref(null)

// SQLite (#549) quotes names with double quotes, as PostgreSQL does; SQL Server (#627) has its own.
// DynamoDB's PartiQL (#625) quotes names with double quotes too.
const engineLexer = computed(() => (props.engine === 'mssql' ? 'mssql' : ['postgres', 'sqlite', 'dynamodb'].includes(props.engine) ? 'postgres' : 'mysql'))
const isMongo = computed(() => props.engine === 'mongo')
// Redis and Valkey (#624): one read command per line, in the tab's database.
const isRedis = computed(() => ['redis', 'valkey'].includes(props.engine))
// DynamoDB (#625): PartiQL SELECT, with its cost, and a scan only once confirmed.
const isDynamo = computed(() => props.engine === 'dynamodb')
// Firestore (#626): chained reads, billed per document, with the estimate before and the cost after.
const isFirestore = computed(() => props.engine === 'firestore')
// A database a SELECT moved to that the tree does not list (it holds no keys yet).
const extraSchemas = ref([])
/**
 * The language of the connection (#623): SQL for MySQL, MariaDB, PostgreSQL and SQLite; mongosh
 * for MongoDB. Each one splits, highlights and formats its own text.
 */
const lang = computed(() => (isRedis.value
  ? { split: value => redisText.splitStatements(value), at: (value, position) => redisText.statementAt(value, position), highlight: value => redisText.highlight(value), format: value => redisText.formatRedis(value), writeKind: () => null, comment: '#' }
  : isDynamo.value
  // PartiQL quotes names like PostgreSQL ("table"."index"); its writes go to the server, which refuses them.
  ? { split: value => splitStatements(value, engineLexer.value), at: (value, position) => statementAt(value, position, engineLexer.value), highlight: value => highlight(value, engineLexer.value), format: value => formatSql(value, engineLexer.value), writeKind: () => null, comment: '--' }
  : isFirestore.value
  ? { split: value => firestoreText.splitStatements(value), at: (value, position) => firestoreText.statementAt(value, position), highlight: value => firestoreText.highlight(value), format: value => firestoreText.formatFirestore(value), writeKind: () => null, comment: '//' }
  : isMongo.value
  ? { split: value => mongoText.splitStatements(value), at: (value, position) => mongoText.statementAt(value, position), highlight: value => mongoText.highlight(value), format: value => mongoText.formatMongo(value), writeKind: () => null, comment: '//' }
  : { split: value => splitStatements(value, engineLexer.value), at: (value, position) => statementAt(value, position, engineLexer.value), highlight: value => highlight(value, engineLexer.value), format: value => formatSql(value, engineLexer.value), writeKind, comment: '--' }))
const schemaNames = computed(() => [...props.schemas.map(item => item.name), ...extraSchemas.value.filter(name => !props.schemas.some(item => item.name === name))])
// use <database> (MongoDB) and SELECT n (Redis) move the tab to another database.
// A SQL answer says 'select' for its rows: only on Redis does select name a database.
const switches = answer => answer?.statement === 'use' || (isRedis.value && answer?.statement === 'select')
const nextPage = item => (isRedis.value ? redisText.withCursor(item.sql, item.answer.cursor) : null)
// The next page: Redis asks again from the cursor in the command; DynamoDB sends its NextToken.
function runNext(item) {
  if (isDynamo.value || isFirestore.value) return run([item.sql], { extra: { cursor: item.answer.cursor } })
  const sql = nextPage(item)
  return sql ? run([sql]) : undefined
}
const usd = value => `$${Number(value).toFixed(10).replace(/\.?0+$/, '') || '0'}`
function costText(cost) {
  if (cost.reads !== undefined) return t(cost.billing === 'emulator' ? 'databases.sql.cost.emulatorReads' : 'databases.sql.cost.reads', { n: cost.reads, usd: usd(cost.usd) })
  if (cost.billing === 'local') return t('databases.sql.cost.local', { units: cost.readUnits })
  if (cost.billing === 'on-demand') return t('databases.sql.cost.onDemand', { units: cost.readUnits, usd: usd(cost.usd) })
  return t('databases.sql.cost.provisioned', { units: cost.readUnits })
}
// Firestore's list price per document read (lib/firestore/client.js READ_USD_PER_100K, us-central1).
const FIRESTORE_USD_PER_READ = 0.03 / 100000
const firestoreEstimate = computed(() => {
  const current = statements.value[currentIndex.value]
  if (!current) return ''
  const estimate = firestoreText.estimateOf(current.text, limit.value)
  if (estimate.kind === 'count') return t('databases.sql.estimate.count')
  return t('databases.sql.estimate.reads', { n: estimate.reads, usd: usd(estimate.reads * FIRESTORE_USD_PER_READ) })
})
// Fields Firestore returned in this tab, for completion: level 1 never reads a document.
const seenFields = reactive({})
function learnFields(answer) {
  if (!isFirestore.value || !answer?.documents?.length || !answer.collection) return
  const collection = String(answer.collection).split('/').pop()
  const known = new Set(seenFields[collection] || [])
  for (const doc of answer.documents) for (const name of Object.keys(doc)) if (name !== '__path__' && known.size < 300) known.add(name)
  seenFields[collection] = [...known]
}
function scanEstimate(answer) {
  const size = answer.tableBytes === null || answer.tableBytes === undefined ? '—' : answer.tableBytes >= 1048576 ? `${(answer.tableBytes / 1048576).toFixed(1)} MiB` : `${Math.ceil(answer.tableBytes / 1024)} KiB`
  const facts = { items: answer.tableItems ?? '—', size }
  if (!answer.estimate) return t('databases.sql.scan.size', facts)
  return t('databases.sql.scan.estimate', { ...facts, cost: costText(answer.estimate) })
}
// DynamoDB (#625): tables and their indexes ("table"."index") for completion, with their key attributes.
const dynamoTables = computed(() => props.tables.flatMap(table => [
  { ...table, ref: `"${table.name.replace(/"/g, '""')}"` },
  ...[...(table.globalIndexes || []), ...(table.localIndexes || [])].map(index => ({ schema: table.schema, name: `${table.name}.${index.name}`, type: 'index', ref: `"${table.name.replace(/"/g, '""')}"."${index.name.replace(/"/g, '""')}"` })),
]))
const highlighted = computed(() => lang.value.highlight(text.value))
const lineCount = computed(() => text.value.split('\n').length)
const cursorLine = computed(() => text.value.slice(0, cursor.value).split('\n').length)
const statements = computed(() => lang.value.split(text.value))
const currentIndex = computed(() => {
  const current = lang.value.at(text.value, cursor.value)
  return Math.max(0, statements.value.findIndex(item => item.start === current?.start))
})
const result = computed(() => results.value[activeResult.value] || null)
const cellValue = computed(() => (cell.value && result.value?.answer ? result.value.answer.rows[cell.value.row]?.[cell.value.column] : undefined))
// The panel takes room from the rows: the cell picked, and the panel where it stacks below, stay in sight.
async function pickCell(row, column, el) {
  cell.value = { row, column }
  await nextTick()
  cellPanel.value?.scrollIntoView?.({ block: 'nearest' })
  el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
}
const shownHistory = computed(() => {
  const filter = historyFilter.value.trim().toLowerCase()
  return filter ? history.value.filter(item => item.sql.toLowerCase().includes(filter)) : history.value
})
const suggestStyle = computed(() => ({ top: `${suggest.top}px`, left: `${suggest.left}px` }))
const tablesInSchema = computed(() => {
  const listed = props.tables.filter(item => item.schema === schema.value)
  if (isDynamo.value) return dynamoTables.value.filter(item => item.schema === schema.value)
  return listed.length || !isMongo.value ? listed : collectionsBySchema[schema.value] || []
})

// ── Draft, schema and history, per connection ────────────────────────────────
function defaultSchema() {
  const names = schemaNames.value
  if (props.initialSchema && names.includes(props.initialSchema)) return props.initialSchema
  if (props.engine === 'postgres' && names.includes('public')) return 'public'
  if (props.engine === 'mssql' && names.includes('dbo')) return 'dbo'
  return names.find(name => !SYSTEM.has(name)) || names[0] || ''
}
function loadDraft() {
  const draft = read(draftKey(), {})
  text.value = typeof draft.text === 'string' ? draft.text : props.initialText
  schema.value = schemaNames.value.includes(draft.schema) ? draft.schema : defaultSchema()
  history.value = read(historyKey(), [])
  results.value = []
  cell.value = null
}
let draftTimer = null
function saveDraft() {
  clearTimeout(draftTimer)
  draftTimer = setTimeout(() => write(draftKey(), { text: text.value, schema: schema.value }), 300)
}
function remember(entry) {
  // The same statement again moves to the top instead of repeating.
  history.value = [entry, ...history.value.filter(item => item.sql !== entry.sql)].slice(0, HISTORY_MAX)
  write(historyKey(), history.value)
}
function clearHistory() { history.value = []; write(historyKey(), []) }
function loadHistory(item) {
  text.value = item.sql
  if (item.schema && schemaNames.value.includes(item.schema)) schema.value = item.schema
  saveDraft()
  nextTick(() => { input.value?.focus(); setCursor(text.value.length) })
}

// ── The catalog, for completion ──────────────────────────────────────────────
async function loadColumns(name) {
  // Redis (#624): completion offers command names; the databases have no catalog to read.
  if (!name || columnsBySchema[name] || isRedis.value) return
  // Firestore (#626): the fields of its composite indexes and TTL policies, from the overview.
  if (isFirestore.value) {
    columnsBySchema[name] = props.tables.filter(table => table.schema === name).flatMap(table => (table.fields || []).map(field => ({ table: table.name, name: field, type: '' })))
    return
  }
  // DynamoDB (#625): the key attributes of each table and index, from the overview already read.
  if (isDynamo.value) {
    columnsBySchema[name] = props.tables.filter(table => table.schema === name).flatMap(table => [table, ...(table.globalIndexes || []), ...(table.localIndexes || [])]
      .flatMap(item => [item.partition, item.sort]).filter(Boolean).map(key => ({ table: table.name, name: key.name, type: { S: 'string', N: 'number', B: 'bytes' }[key.type] || key.type || '' })))
      .filter((column, index, all) => all.findIndex(other => other.table === column.table && other.name === column.name) === index)
    return
  }
  columnsBySchema[name] = []
  try {
    const described = await apiFetch(`/api/cloud/mysql/schemas/${encodeURIComponent(name)}`, { headers: { 'X-Profile-Id': props.profileId } })
    // MongoDB (#623): the field paths KUA sampled from each collection, with their types.
    if (isMongo.value) collectionsBySchema[name] = (described?.collections || []).map(item => ({ schema: name, name: item.name, type: item.type || 'collection' }))
    columnsBySchema[name] = isMongo.value
      ? (described?.collections || []).flatMap(item => (item.structure?.fields || []).map(field => ({ table: item.name, name: field.path, type: Object.keys(field.types || {}).join(' | ') })))
      : described?.columns?.items || []
  } catch { delete columnsBySchema[name] }
}

// ── Running ──────────────────────────────────────────────────────────────────
async function runOne(sql, { explain = false, extra = {} } = {}) {
  const started = Date.now()
  try {
    const answer = await apiFetch('/api/cloud/mysql/data/query', {
      method: 'POST',
      headers: { 'X-Profile-Id': props.profileId, 'Content-Type': 'application/json' },
      body: JSON.stringify({ sql, schema: schema.value, limit: limit.value, ...(explain ? { explain: true } : {}), ...extra }),
    })
    needsDesktop.value = false
    // use <database> (MongoDB) and SELECT n (Redis): the next statements run there.
    if (isRedis.value && answer.statement === 'select' && !schemaNames.value.includes(answer.database)) extraSchemas.value = [...extraSchemas.value, answer.database]
    if (switches(answer)) {
      if (!schemaNames.value.includes(answer.database)) return { sql, error: t('databases.sql.unknownDatabase', { name: answer.database }) }
      schema.value = answer.database
      saveDraft()
    }
    remember({ sql, schema: schema.value, at: new Date().toISOString(), ok: true, rows: answer.rowCount, ms: answer.elapsedMs })
    learnFields(answer)
    return { sql, answer }
  } catch (err) {
    if (err.details?.code === 'DESKTOP_REQUIRED') { needsDesktop.value = true; return { sql, error: t('databases.sql.desktopOnly'), stop: true } }
    remember({ sql, schema: schema.value, at: new Date().toISOString(), ok: false, ms: Date.now() - started })
    return { sql, error: err.message }
  }
}

async function run(list, { explain = false, extra = {} } = {}) {
  if (!list.length || running.value) return
  // One write on its own opens its review; among several statements, it stops the run.
  if (list.length === 1 && lang.value.writeKind(list[0])) return previewWrite(list[0])
  running.value = true
  cell.value = null
  closeSuggest()
  const out = []
  try {
    for (const sql of list) {
      const one = lang.value.writeKind(sql) ? { sql, error: t('databases.sql.write.alone') } : await runOne(sql, { explain, extra })
      out.push(one)
      results.value = [...out]
      activeResult.value = out.length - 1
      // A failed statement stops the rest, as the person would want before reading on; so does a
      // DynamoDB scan waiting for the person to confirm it.
      if (one.error || one.answer?.confirm) break
    }
  } finally { running.value = false }
}


// ── Writes (#560): reviewed from a run KUA rolls back, then applied as the write user ──
const review = ref(null) // { sql, schema, answer, confirm, error, stale, busy }
const post = (path, body) => apiFetch(path, { method: 'POST', headers: { 'X-Profile-Id': props.profileId, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
const reviewParts = computed(() => {
  const answer = review.value?.answer
  if (!answer) return []
  if (answer.op === 'insert') return answer.after.length ? [{ id: 'inserted', rows: answer.after }] : []
  if (answer.op === 'delete') return [{ id: 'deleted', rows: answer.before }]
  // The after rows, matched to the before rows by key, with the changed cells marked.
  const keyAt = (answer.primaryKey || []).map(name => answer.columns.indexOf(name))
  const keyOf = row => JSON.stringify(keyAt.map(index => row[index]))
  const before = new Map(answer.before.map(row => [keyOf(row), row]))
  const changed = answer.after.map(row => row.map((value, index) => before.has(keyOf(row)) && before.get(keyOf(row))[index] !== value))
  return [{ id: 'before', rows: answer.before }, { id: 'after', rows: answer.after, changed }]
})
async function previewWrite(sql) {
  closeSuggest()
  const current = { sql, schema: schema.value, answer: review.value?.sql === sql ? review.value.answer : null, confirm: review.value?.sql === sql ? review.value.confirm : '', error: '', stale: false, busy: true }
  running.value = true
  try {
    const answer = await post('/api/cloud/mysql/data/sql/preview', { sql, schema: schema.value })
    needsDesktop.value = false
    review.value = { ...current, answer, busy: false }
  } catch (err) {
    review.value = null
    if (err.details?.code === 'DESKTOP_REQUIRED') needsDesktop.value = true
    results.value = [{ sql, error: err.details?.code === 'DESKTOP_REQUIRED' ? t('databases.sql.desktopOnly') : err.message }]
    activeResult.value = 0
  } finally { running.value = false }
}
function closeReview() { if (!review.value?.busy) review.value = null }
async function applyWrite() {
  const current = review.value
  if (!current || current.busy) return
  current.busy = true
  current.error = ''
  try {
    const done = await post('/api/cloud/mysql/data/sql/apply', { sql: current.sql, schema: current.schema, expect: current.answer.rows, ...(current.answer.production ? { confirm: current.confirm } : {}) })
    remember({ sql: current.sql, schema: current.schema, at: new Date().toISOString(), ok: true, rows: done.rows, ms: 0 })
    results.value = [{ sql: current.sql, write: reactive({ ...done, production: current.answer.production, undoConfirm: '', undone: false, undoing: false, undoError: '' }) }]
    activeResult.value = 0
    review.value = null
  } catch (err) {
    current.error = err.message
    // The rows changed since the review: it has to be looked at again.
    current.stale = err.details?.code === 'row_changed'
    current.busy = false
  }
}
async function undoWrite(result) {
  const write = result.write
  write.undoing = true
  write.undoError = ''
  try {
    await post('/api/cloud/mysql/data/edits/undo', { undoId: write.undoId, ...(write.production ? { confirm: write.undoConfirm } : {}) })
    write.undone = true
  } catch (err) {
    write.undoError = err.message
  } finally { write.undoing = false }
}

function runCurrent() {
  const el = input.value
  const selected = el && el.selectionEnd > el.selectionStart ? text.value.slice(el.selectionStart, el.selectionEnd) : ''
  if (selected.trim()) return run(lang.value.split(selected).map(item => item.text))
  const current = lang.value.at(text.value, cursor.value)
  return run(current ? [current.text] : [])
}
// MongoDB (#623): the plan the server would choose for the statement under the cursor.
function explainCurrent() {
  onCursor()
  const current = lang.value.at(text.value, cursor.value)
  return run(current ? [current.text] : [], { explain: true })
}
const runAll = () => run(statements.value.slice(0, 20).map(item => item.text))

function format() {
  text.value = lang.value.format(text.value)
  saveDraft()
  nextTick(() => setCursor(text.value.length))
}

// ── Editing ──────────────────────────────────────────────────────────────────
function setCursor(position) {
  const el = input.value
  if (!el) return
  el.selectionStart = el.selectionEnd = position
  cursor.value = position
}
function replaceRange(start, end, value, caret = start + value.length) {
  text.value = text.value.slice(0, start) + value + text.value.slice(end)
  saveDraft()
  nextTick(() => setCursor(caret))
}
function onCursor() { cursor.value = input.value?.selectionStart ?? 0 }
function onKeyup(event) {
  onCursor()
  if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) closeSuggest()
}
function onInput(event) {
  onCursor()
  saveDraft()
  const typed = event.data
  // Firestore (#626): an opening quote offers the collections, fields or operators that go inside it.
  if (typed && (/[A-Za-z0-9_.]/.test(typed) || (isFirestore.value && /["']/.test(typed)))) refreshSuggest(false)
  else closeSuggest()
}
function syncScroll() {
  if (layer.value) { layer.value.scrollTop = input.value.scrollTop; layer.value.scrollLeft = input.value.scrollLeft }
  if (gutter.value) gutter.value.style.transform = `translateY(${-input.value.scrollTop}px)`
  closeSuggest()
}

function onKeydown(event) {
  const mod = event.ctrlKey || event.metaKey
  if (suggest.items.length) {
    if (event.key === 'ArrowDown') { event.preventDefault(); suggest.active = (suggest.active + 1) % suggest.items.length; return }
    if (event.key === 'ArrowUp') { event.preventDefault(); suggest.active = (suggest.active - 1 + suggest.items.length) % suggest.items.length; return }
    if ((event.key === 'Enter' && !mod) || event.key === 'Tab') { event.preventDefault(); accept(suggest.items[suggest.active]); return }
    if (event.key === 'Escape') { event.preventDefault(); closeSuggest(); return }
  }
  if (mod && event.key === 'Enter') { event.preventDefault(); onCursor(); if (event.shiftKey) runAll(); else runCurrent(); return }
  if (mod && event.key === ' ') { event.preventDefault(); refreshSuggest(true); return }
  if (event.shiftKey && event.altKey && (event.key === 'F' || event.key === 'f')) { event.preventDefault(); format(); return }
  if (mod && event.key === '/') { event.preventDefault(); toggleComment(); return }
  if (event.key === 'Tab') {
    event.preventDefault()
    const el = input.value
    replaceRange(el.selectionStart, el.selectionEnd, '  ')
  }
}

// Ctrl+/ comments or uncomments the lines of the selection.
function toggleComment() {
  const el = input.value
  const from = text.value.lastIndexOf('\n', el.selectionStart - 1) + 1
  let to = text.value.indexOf('\n', el.selectionEnd)
  if (to < 0) to = text.value.length
  const lines = text.value.slice(from, to).split('\n')
  const mark = lang.value.comment
  const commented = lines.every(line => line.trimStart().startsWith(mark) || !line.trim())
  const unmark = { '//': /^(\s*)\/\/ ?/, '#': /^(\s*)# ?/ }[mark] || /^(\s*)-- ?/
  const next = lines.map(line => (commented ? line.replace(unmark, '$1') : line.trim() ? `${mark} ${line}` : line)).join('\n')
  replaceRange(from, to, next, from + next.length)
}

// ── Completion ───────────────────────────────────────────────────────────────
// MongoDB (#623): collections after db., methods after a collection or a call, operators after $,
// and otherwise the sampled fields of the collection the statement reads.
function mongoSuggestions(forced, position) {
  const context = mongoText.completionContext(text.value, position)
  const prefix = context.prefix.toLowerCase()
  if (!forced && !prefix && !['db', 'collection', 'cursor'].includes(context.where)) return null
  const match = label => !prefix || label.toLowerCase().startsWith(prefix)
  const items = []
  const fields = (columnsBySchema[schema.value] || []).filter(field => field.table === context.collection)
  if (context.where === 'db') {
    for (const table of tablesInSchema.value) if (match(table.name)) items.push({ kind: 'table', label: table.name, detail: t('databases.sql.kind.collection') })
    for (const name of mongoText.DB_METHODS) if (match(name)) items.push({ kind: 'keyword', label: name, detail: '()' })
  } else if (context.where === 'collection') {
    for (const name of mongoText.COLLECTION_METHODS) if (match(name)) items.push({ kind: 'keyword', label: name, detail: '()' })
  } else if (context.where === 'cursor') {
    for (const name of mongoText.CURSOR_METHODS) if (match(name)) items.push({ kind: 'keyword', label: name, detail: '()' })
  } else if (context.where === 'operator') {
    for (const name of mongoText.OPERATORS) if (match(name)) items.push({ kind: 'keyword', label: name })
    for (const field of fields) if (match(`$${field.name}`)) items.push({ kind: 'column', label: `$${field.name}`, detail: field.type })
  } else {
    if (prefix.length >= 2 || forced) for (const snippet of mongoText.SNIPPETS) if (match(snippet.label)) items.push({ kind: 'snippet', label: snippet.label, detail: snippet.detail, snippet })
    for (const field of fields) if (match(field.name)) items.push({ kind: 'column', label: field.name, detail: field.type })
    for (const name of mongoText.CONSTRUCTORS) if (prefix && match(name)) items.push({ kind: 'keyword', label: name, detail: '()' })
    if (prefix && match('db')) items.push({ kind: 'keyword', label: 'db' })
  }
  return { items, start: context.start }
}

// Firestore (#626): collections in collection("…"), fields in where/orderBy/select, operators, methods.
function firestoreSuggestions(forced, position) {
  const context = firestoreText.completionContext(text.value, position)
  if (!context.where) return null
  const prefix = context.prefix.toLowerCase()
  if (!forced && !prefix && !['method', 'collection', 'field', 'operator'].includes(context.where)) return null
  const match = label => !prefix || label.toLowerCase().startsWith(prefix)
  const items = []
  if (context.where === 'root') for (const name of firestoreText.ROOTS) { if (match(name)) items.push({ kind: 'keyword', label: name, insert: firestoreText.methodText(name) }) }
  else if (context.where === 'method') for (const name of firestoreText.METHODS) { if (match(name)) items.push({ kind: 'keyword', label: name, insert: firestoreText.methodText(name) }) }
  else if (context.where === 'operator') for (const op of firestoreText.OPERATORS) { if (match(op)) items.push({ kind: 'keyword', label: op }) }
  else if (context.where === 'collection') for (const table of tablesInSchema.value) { if (match(table.name)) items.push({ kind: 'table', label: table.name }) }
  else if (context.where === 'field') {
    const names = [...(columnsBySchema[schema.value] || []).filter(column => column.table === context.collection).map(column => column.name), ...(seenFields[context.collection] || [])]
    for (const name of names) if (match(name)) items.push({ kind: 'column', label: name })
  }
  return { items, start: context.start }
}

// Redis (#624): the commands the editor runs as the first word, their subcommands as the second.
function redisSuggestions(forced, position) {
  const context = redisText.completionContext(text.value, position)
  const prefix = context.prefix.toUpperCase()
  if (context.where === 'none' || context.where === 'argument' || (!forced && !prefix)) return null
  const items = []
  if (context.where === 'command') {
    for (const command of redisText.COMMANDS) if (command.name.startsWith(prefix)) items.push({ kind: 'keyword', label: command.name, detail: command.args })
  } else {
    for (const command of redisText.COMMANDS) {
      const [first, second] = command.name.split(' ')
      if (first === context.command && second?.startsWith(prefix)) items.push({ kind: 'keyword', label: second, detail: command.args })
    }
  }
  return { items, start: context.start }
}

function refreshSuggest(forced) {
  const position = input.value?.selectionStart ?? 0
  if (isFirestore.value) {
    const found = firestoreSuggestions(forced, position)
    const unique = (found?.items || []).filter((item, index, all) => all.findIndex(other => other.kind === item.kind && other.label === item.label) === index).slice(0, 12)
    if (!unique.length) { closeSuggest(); return }
    suggest.items = unique
    suggest.active = 0
    suggest.start = found.start
    placeSuggest(position)
    return
  }
  if (isRedis.value) {
    const found = redisSuggestions(forced, position)
    const items = (found?.items || []).slice(0, 12)
    if (!items.length) { closeSuggest(); return }
    suggest.items = items
    suggest.active = 0
    suggest.start = found.start
    placeSuggest(position)
    return
  }
  if (isMongo.value) {
    const found = mongoSuggestions(forced, position)
    const unique = (found?.items || []).filter((item, index, all) => all.findIndex(other => other.kind === item.kind && other.label === item.label) === index).slice(0, 12)
    if (!unique.length) { closeSuggest(); return }
    suggest.items = unique
    suggest.active = 0
    suggest.start = found.start
    placeSuggest(position)
    return
  }
  const context = completionContext(text.value, position, engineLexer.value)
  const prefix = context.prefix.toLowerCase()
  if (!forced && !prefix && !context.qualifier) { closeSuggest(); return }
  const columns = columnsBySchema[schema.value] || []
  const items = []
  const match = label => !prefix || label.toLowerCase().startsWith(prefix)
  if (context.qualifier) {
    const table = context.tables[context.qualifier] || context.qualifier
    for (const column of columns.filter(item => item.table === table)) if (match(column.name)) items.push({ kind: 'column', label: column.name, detail: column.type })
  } else {
    const used = new Set(Object.values(context.tables))
    if (prefix.length >= 2 || forced) for (const snippet of (props.engine === 'mssql' ? MSSQL_SNIPPETS : isDynamo.value ? [] : SNIPPETS)) if (match(snippet.label)) items.push({ kind: 'snippet', label: snippet.label, detail: snippet.detail, snippet })
    for (const column of columns.filter(item => used.has(item.table))) if (match(column.name)) items.push({ kind: 'column', label: column.name, detail: `${column.table} · ${column.type}` })
    for (const table of tablesInSchema.value) if (match(table.name)) items.push({ kind: 'table', label: table.name, detail: table.type === 'view' ? t('databases.data.view') : table.type === 'index' ? t('databases.sql.index') : '', ...(table.ref ? { ref: table.ref } : {}) })
    for (const keyword of KEYWORDS) if (prefix && match(keyword) && keyword.toLowerCase() !== prefix) items.push({ kind: 'keyword', label: keyword })
  }
  const unique = items.filter((item, index) => items.findIndex(other => other.kind === item.kind && other.label === item.label) === index).slice(0, 12)
  if (!unique.length) { closeSuggest(); return }
  suggest.items = unique
  suggest.active = 0
  suggest.start = context.start
  placeSuggest(position)
}

// The list opens under the cursor: the editor's font is monospace, so line and column give the place.
function placeSuggest(position) {
  const before = text.value.slice(0, position).split('\n')
  const line = before.length
  const column = before[before.length - 1].length
  const charWidth = measure.value?.getBoundingClientRect().width || 7.8
  const style = input.value ? getComputedStyle(input.value) : null
  const lineHeight = parseFloat(style?.lineHeight) || 19
  const padding = parseFloat(style?.paddingTop) || 8
  suggest.top = line * lineHeight + padding - (input.value?.scrollTop || 0) + 2
  suggest.left = Math.max(0, column * charWidth + padding - (input.value?.scrollLeft || 0))
}

function accept(item) {
  if (!item) return
  const position = input.value?.selectionStart ?? cursor.value
  let value = item.label
  // Firestore (#626): inside quotes a name goes as it is (its quotes escaped); a method opens its call.
  if (isFirestore.value) {
    replaceRange(suggest.start, position, item.insert || item.label.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/'/g, "\\'"))
    closeSuggest()
    return
  }
  if (isRedis.value) {
    replaceRange(suggest.start, position, `${item.label} `)
    closeSuggest()
    return
  }
  if (isMongo.value) {
    // A field with dots or dashes goes in quotes as a key; collections and methods as they are.
    if (item.kind === 'snippet') {
      const context = mongoText.completionContext(text.value, position)
      const collection = context.collection || tablesInSchema.value[0]?.name
      const field = (columnsBySchema[schema.value] || []).find(column => column.table === collection && column.name !== '_id')?.name
      value = mongoText.expandSnippet(item.snippet, { collection, other: tablesInSchema.value.find(table => table.name !== collection)?.name, field })
    } else if (item.kind === 'column' && !item.label.startsWith('$') && /[^\w$]/.test(item.label)) value = mongoText.quoteSingle(item.label)
    else if (item.kind === 'table' && /[^\w$]/.test(item.label)) {
      // db.<collection> needs an identifier: other names go through getCollection('…').
      const dot = text.value.lastIndexOf('db', suggest.start)
      replaceRange(dot, position, mongoText.collectionRef(item.label))
      closeSuggest()
      return
    }
    replaceRange(suggest.start, position, value)
    closeSuggest()
    return
  }
  if (item.kind === 'snippet') {
    const firstTable = tablesInSchema.value[0]?.name
    const columns = (columnsBySchema[schema.value] || []).filter(column => column.table === firstTable)
    value = expandSnippet(item.snippet, { table: firstTable, other: tablesInSchema.value[1]?.name, column: columns[1]?.name || columns[0]?.name })
  } else if (item.ref) value = item.ref
  else if (item.kind === 'keyword') value = `${item.label} `
  // DynamoDB (#625): attribute names are quoted, so a reserved word or a dash never breaks the statement.
  else if (isDynamo.value && item.kind === 'column') value = `"${item.label.replace(/"/g, '""')}"`
  else if (/[^A-Za-z0-9_]/.test(item.label)) value = props.engine === 'mssql' ? `[${item.label.replace(/]/g, ']]')}]` : props.engine === 'postgres' ? `"${item.label.replace(/"/g, '""')}"` : `\`${item.label.replace(/`/g, '``')}\``
  replaceRange(suggest.start, position, value)
  closeSuggest()
}
function closeSuggest() { suggest.items = [] }
let blurTimer = null
function closeSoon() { clearTimeout(blurTimer); blurTimer = setTimeout(closeSuggest, 150) }

// ── Results ──────────────────────────────────────────────────────────────────
const firstLine = sql => { const line = String(sql).split('\n').find(item => item.trim()) || ''; return line.length > 120 ? `${line.slice(0, 120)}…` : line }
async function copy(value) { try { await navigator.clipboard.writeText(value === null ? 'NULL' : String(value)) } catch { /* clipboard refused */ } }
function csvField(value) {
  if (value === null) return ''
  const shown = String(value)
  return /[",\n\r]/.test(shown) ? `"${shown.replace(/"/g, '""')}"` : shown
}
// The documents (or the plan) as the server gave them, in relaxed Extended JSON.
const jsonOf = answer => JSON.stringify(answer.plan || answer.documents, null, 2)
function exportResult(formatName) {
  const answer = result.value?.answer
  if (!answer) return
  const names = answer.columns.map(column => column.name)
  const content = formatName === 'json' && answer.documents ? jsonOf(answer) : formatName === 'csv'
    ? [names.map(csvField).join(','), ...answer.rows.map(row => row.map(csvField).join(','))].join('\n')
    : JSON.stringify(answer.rows.map(row => Object.fromEntries(names.map((name, index) => [name, row[index]]))), null, 2)
  const link = document.createElement('a')
  link.href = URL.createObjectURL(new Blob([content], { type: formatName === 'csv' ? 'text/csv' : 'application/json' }))
  link.download = `query-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.${formatName}`
  link.click()
  URL.revokeObjectURL(link.href)
}

// ── Resizing the editor ──────────────────────────────────────────────────────
let resizeFrom = null
function startResize(event) {
  resizeFrom = { y: event.clientY, height: editorHeight.value }
  window.addEventListener('mousemove', onResize)
  window.addEventListener('mouseup', stopResize)
}
function onResize(event) { if (resizeFrom) editorHeight.value = Math.max(120, Math.min(700, resizeFrom.height + event.clientY - resizeFrom.y)) }
function stopResize() { resizeFrom = null; window.removeEventListener('mousemove', onResize); window.removeEventListener('mouseup', stopResize) }

onMounted(loadDraft)
onBeforeUnmount(() => { stopResize(); clearTimeout(draftTimer); write(draftKey(), { text: text.value, schema: schema.value }) })
watch(() => props.profileId, () => { for (const kept of [columnsBySchema, collectionsBySchema]) Object.keys(kept).forEach(key => delete kept[key]); extraSchemas.value = []; loadDraft() })
watch(schemaNames, names => { if (!names.includes(schema.value)) schema.value = defaultSchema() })
watch(schema, name => loadColumns(name), { immediate: true })
watch([results, activeResult, cell, view, historyOpen, () => history.value.length, needsDesktop, review], () => nextTick(() => createIcons({ icons })), { deep: true })

defineExpose({ text, run, runCurrent, runAll })
</script>

<style scoped>
.sq-written { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 10px; border: 1px solid var(--border); border-radius: 6px; }
.sq-written :deep(svg) { width: 16px; height: 16px; color: #3fb950; }
.sq-backup { font-size: 12px; overflow-wrap: anywhere; }
.sq-confirm { width: 160px; }
.sq-review { width: min(1000px, 95vw); }
.sq-review-sql { margin: 0 0 8px; padding: 8px; background: var(--bg-panel); border-radius: 4px; white-space: pre-wrap; font-size: 12px; max-height: 140px; overflow: auto; }
.sq-review-h { margin: 12px 0 4px; font-size: 12.5px; }
.sq-review-grid { max-height: 220px; }
.sq-row-deleted td { text-decoration: line-through; opacity: .8; }
.sq-row-inserted td { color: #3fb950; }
.sq-changed { background: rgba(14, 157, 232, .18); font-weight: 600; }
.sq-review-confirm { display: grid; gap: 4px; margin-top: 12px; }
.sq { display: grid; gap: 10px; font-variant-ligatures: none; }
.sq-bar { display: flex; gap: 8px; align-items: flex-end; flex-wrap: wrap; }
.sq-field { display: grid; gap: 4px; font-size: 12px; color: var(--text-dim); min-width: 160px; }
.sq-inline { min-width: 0; }
.sq-spacer { flex: 1; }
.sq-bar .btn.active { border-color: var(--accent); color: var(--accent); }
.sq-main { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; }
.sq-main.with-history { grid-template-columns: minmax(0, 1fr) 300px; }
.sq-left { display: grid; gap: 6px; min-width: 0; align-content: start; }
.sq-editor { display: flex; border: 1px solid var(--border); border-radius: 6px; background: var(--bg); overflow: hidden; }
.sq-editor:focus-within { border-color: var(--accent); }
.sq-gutter { width: 40px; flex: none; overflow: hidden; background: var(--bg-panel); border-right: 1px solid var(--border); }
.sq-gutter-inner { padding: 8px 6px 8px 0; text-align: right; font-family: var(--font-mono, monospace); font-size: 12px; line-height: 19px; color: var(--text-dim); }
.sq-gutter-inner .current { color: var(--text); }
.sq-code { position: relative; flex: 1; min-width: 0; }
.sq-layer, .sq-input { position: absolute; inset: 0; margin: 0; padding: 8px; border: 0; font-family: var(--font-mono, monospace); font-size: 12px; line-height: 19px; white-space: pre; tab-size: 2; overflow: auto; font-variant-ligatures: none; }
.sq-layer { color: var(--text); pointer-events: none; overflow: hidden; }
.sq-input { background: transparent; color: transparent; caret-color: var(--text); resize: none; outline: none; }
.sq-input::selection { background: color-mix(in srgb, var(--accent) 35%, transparent); color: transparent; }
.sq-measure { position: absolute; visibility: hidden; font-family: var(--font-mono, monospace); font-size: 12px; white-space: pre; }
:deep(.sx-kw) { color: var(--accent); font-weight: 600; }
:deep(.sx-str) { color: var(--green); }
:deep(.sx-num) { color: var(--yellow); }
:deep(.sx-com) { color: var(--text-dim); font-style: italic; }
:deep(.sx-id) { color: var(--purple, #c4a7ff); }
.sq-view { display: inline-flex; gap: 2px; }
.sq-view .btn.active { background: var(--bg-hover, rgba(255, 255, 255, 0.08)); }
.sq-json { margin: 0; padding: 10px 12px; max-height: 520px; overflow: auto; font-family: var(--mono, ui-monospace, monospace); font-size: 12px; white-space: pre; }
.sq-suggest { position: absolute; z-index: 5; margin: 0; padding: 4px 0; list-style: none; min-width: 260px; max-width: 480px; max-height: 240px; overflow: auto; background: var(--bg-panel); border: 1px solid var(--border); border-radius: 6px; box-shadow: 0 8px 24px rgb(0 0 0 / 35%); font-size: 12px; }
.sq-suggest li { display: flex; gap: 8px; align-items: center; padding: 3px 8px; cursor: pointer; }
.sq-suggest li.active { background: color-mix(in srgb, var(--accent) 22%, transparent); }
.sq-kind { font-size: 10px; text-transform: uppercase; width: 52px; flex: none; color: var(--text-dim); }
.sq-kind.table { color: var(--accent); }
.sq-kind.column { color: var(--green); }
.sq-kind.snippet { color: var(--yellow); }
.sq-label { font-family: var(--font-mono, monospace); }
.sq-hint { margin-left: auto; color: var(--text-dim); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.sq-resize { height: 6px; margin-top: -4px; cursor: row-resize; border-radius: 3px; }
.sq-resize:hover { background: var(--border); }
.sq-status { display: flex; flex-wrap: wrap; gap: 2px 6px; font-size: 11px; color: var(--text-dim); }
.sq-status > span { white-space: nowrap; }
.sq-results { display: grid; gap: 6px; container-type: inline-size; }
.sq-out { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; align-items: start; }
.sq-out.with-cell { grid-template-columns: minmax(0, 1fr) minmax(260px, 32%); }
@container (max-width: 760px) { .sq-out.with-cell { grid-template-columns: minmax(0, 1fr); } }
.sq-tabs { display: flex; gap: 4px; }
.sq-tab { display: inline-flex; gap: 4px; align-items: center; padding: 3px 10px; border: 1px solid var(--border); border-radius: 6px 6px 0 0; background: var(--bg-panel); color: var(--text-dim); cursor: pointer; font-size: 12px; }
.sq-tab.active { color: var(--text); border-color: var(--accent); }
.sq-tab.error { color: var(--red); }
.sq-tab i { width: 12px; height: 12px; }
.sq-meta { display: flex; gap: 8px; align-items: center; font-size: 12px; }
.sq-sql { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 60%; color: var(--text-dim); }
.sq-cut { color: var(--yellow); }
.sq-op-query { color: #3fb950; }
.sq-op-scan { color: var(--yellow); }
.sq-scan p { margin: 0 0 6px; }
.sq-error { white-space: pre-wrap; font-family: var(--font-mono, monospace); font-size: 12px; }
.sq-grid-wrap { overflow: auto; max-height: 50vh; border: 1px solid var(--border); border-radius: 6px; }
.sq-grid { margin: 0; font-size: 12px; }
.sq-grid thead th { text-transform: none; letter-spacing: normal; position: sticky; top: 0; background: var(--bg-panel); z-index: 1; white-space: nowrap; }
.sq-num { color: var(--text-dim); text-align: right; width: 1%; }
.sq-cell { max-width: 320px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: var(--font-mono, monospace); cursor: pointer; }
.sq-cell.selected { outline: 1px solid var(--accent); outline-offset: -1px; }
.sq-null { color: var(--text-dim); font-style: italic; }
.sq-detail { min-width: 0; border: 1px solid var(--border); border-radius: 6px; background: var(--bg-panel); }
.sq-detail-head strong { min-width: 0; overflow-wrap: anywhere; }
.sq-detail-head { display: flex; gap: 8px; align-items: center; padding: 6px 10px; border-bottom: 1px solid var(--border); font-size: 12px; }
.sq-value { margin: 0; padding: 10px; max-height: calc(50vh - 42px); overflow: auto; white-space: pre-wrap; word-break: break-word; font-size: 12px; }
.sq-history { border: 1px solid var(--border); border-radius: 6px; background: var(--bg-panel); padding: 8px; display: grid; gap: 6px; align-content: start; max-height: 75vh; overflow: auto; }
.sq-history-head { display: flex; align-items: center; gap: 6px; }
.sq-history-note { font-size: 11px; margin: 0; }
.sq-history-item { display: grid; gap: 2px; text-align: left; padding: 6px; border: 1px solid transparent; border-radius: 6px; background: none; color: var(--text); cursor: pointer; font-size: 11px; }
.sq-history-item:hover { border-color: var(--border); background: var(--bg); }
.sq-history-item code { white-space: pre-wrap; max-height: 3.6em; overflow: hidden; word-break: break-word; font-size: 11px; }
.sq-history-item i { width: 11px; height: 11px; vertical-align: -1px; }
.sq-history-item i.ok { color: var(--green); }
.sq-history-item i.bad { color: var(--red); }
</style>
