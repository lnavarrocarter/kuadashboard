<template>
  <div class="my-advisor" data-test="mysql-advisor">
    <!-- SQLite files (#549) and DynamoDB (#550) record no workload; Redis and MongoDB do since #603. -->
    <section v-if="!noWorkload" class="my-recording" data-test="mysql-advisor-recording">
      <div class="my-recording-head">
        <label class="my-switch">
          <input type="checkbox" :checked="recording" :disabled="saving" data-test="mysql-advisor-record" @change="setRecording($event.target.checked)">
          <span>{{ t('mysql.advisor.record') }}</span>
        </label>
        <div class="btn-toggle-group" role="group">
          <button v-for="option in WINDOWS" :key="option" type="button" :aria-pressed="hours === option" :class="['btn', 'sm', { active: hours === option }]"
                  :data-test="`mysql-advisor-window-${option}`" @click="hours = option">{{ t(`mysql.advisor.window.${option}`) }}</button>
        </div>
        <button type="button" class="btn sm" :disabled="busy" data-test="mysql-advisor-sample" @click="sampleNow">{{ t('mysql.advisor.sampleNow') }}</button>
        <button v-if="coverage.samples" type="button" class="btn sm" :disabled="busy" data-test="mysql-advisor-forget" @click="forget">{{ t('mysql.advisor.forget') }}</button>
      </div>
      <p class="text-dim my-hint">
        {{ t(recording ? 'mysql.advisor.recordingOn' : 'mysql.advisor.recordingOff') }}
        <template v-if="coverage.samples"> {{ t('mysql.advisor.coverage', { count: coverage.samples, since: when(coverage.since) }) }}</template>
      </p>
      <p v-if="lastError" class="alert-error" role="alert" data-test="mysql-advisor-sample-error">{{ t('mysql.advisor.sampleFailed', { message: lastError.message }) }}</p>
    </section>

    <p v-if="error" class="alert-error" role="alert">{{ error }}</p>
    <p v-if="loading && !report" class="text-dim">{{ t('mysql.advisor.loading') }}</p>

    <section v-if="workload?.enough" class="my-load" data-test="mysql-advisor-load">
      <div class="my-stat"><span class="text-dim">{{ t(isPostgres ? 'databases.postgres.tps' : isMssql ? 'databases.mssql.bps' : isRedis ? 'databases.redis.load.cps' : isMongo ? 'databases.mongo.load.ops' : 'mysql.advisor.qps') }}</span><strong>{{ workload.rates.qps }}</strong></div>
      <div class="my-stat"><span class="text-dim">{{ t('mysql.advisor.peakConnections') }}</span><strong>{{ workload.peak.threadsConnected }}</strong></div>
      <div class="my-stat"><span class="text-dim">{{ t(isPostgres ? 'databases.postgres.peakActive' : isRedis ? 'databases.redis.load.peakBlocked' : isMongo ? 'databases.mongo.load.peakActive' : 'mysql.advisor.peakRunning') }}</span><strong>{{ workload.peak.threadsRunning }}</strong></div>
      <div v-if="isRedis && hitRate !== null" class="my-stat" :class="{ 'my-warn': hitRate < 0.8 }" data-test="mysql-advisor-hit-rate"><span class="text-dim">{{ t('databases.redis.load.hitRate') }}</span><strong>{{ percent(hitRate) }}</strong></div>
      <div v-if="isRedis" class="my-stat" :class="{ 'my-warn': workload.counters.evicted_keys > 0 }"><span class="text-dim">{{ t('databases.redis.load.evicted') }}</span><strong>{{ workload.counters.evicted_keys }}</strong></div>
      <div v-if="isMongo && examinedPerReturned !== null" class="my-stat" :class="{ 'my-warn': examinedPerReturned >= 100 }" data-test="mysql-advisor-examined"><span class="text-dim">{{ t('databases.mongo.load.examinedPerReturned') }}</span><strong>{{ examinedPerReturned }}</strong></div>
      <div v-if="workload.restarts" class="my-stat my-warn"><span class="text-dim">{{ t('mysql.advisor.restarts') }}</span><strong>{{ workload.restarts }}</strong></div>
      <svg v-if="sparkline" class="my-spark" viewBox="0 0 200 40" preserveAspectRatio="none" role="img" :aria-label="t(isPostgres ? 'databases.postgres.tpsOverTime' : 'mysql.advisor.qpsOverTime')">
        <polyline :points="sparkline" fill="none" stroke="currentColor" stroke-width="1.5" vector-effect="non-scaling-stroke" />
      </svg>
    </section>

    <p v-if="outcome" ref="outcomeLine" :class="outcome.failed ? 'alert-error' : 'my-outcome'" role="status" data-test="mysql-advisor-outcome">{{ outcome.text }}</p>
    <section v-if="report" class="my-findings">
      <h4>{{ t('mysql.advisor.findings', { count: report.findings.length }) }}</h4>
      <p v-if="!report.findings.length" class="text-dim" data-test="mysql-advisor-clean">{{ t('mysql.advisor.clean') }}</p>
      <article v-for="item in report.findings" :key="item.id" class="my-finding" :class="`sev-${item.severity}`" :data-test="`mysql-advisor-finding-${item.id}`">
        <header>
          <span class="badge" :class="`my-sev-${item.severity}`">{{ t(`mysql.advisor.severity.${item.severity}`) }}</span>
          <strong>{{ t(`mysql.advisor.rule.${item.id}.title`, params(item)) }}</strong>
          <span class="text-dim my-meta">{{ t(`mysql.advisor.category.${item.category}`) }}</span>
        </header>
        <p class="my-body">{{ t(`mysql.advisor.rule.${item.id}.body`, params(item)) }}</p>
        <table v-if="item.items.length" class="cloud-table my-items">
          <thead><tr><th v-for="column in columnsOf(item)" :key="column">{{ t(`mysql.advisor.field.${column}`) }}</th></tr></thead>
          <tbody>
            <tr v-for="(row, index) in item.items" :key="index">
              <td v-for="column in columnsOf(item)" :key="column" :class="{ 'mono-xs': MONO.has(column) }">{{ cell(row[column], column) }}</td>
            </tr>
          </tbody>
        </table>
        <p v-if="item.truncated" class="text-dim my-hint">{{ t('mysql.advisor.more', { count: item.count - item.items.length }) }}</p>
        <details v-if="item.suggestions.length" class="my-suggest">
          <summary>{{ t('mysql.advisor.suggestions', { count: item.suggestions.length }) }}</summary>
          <template v-if="item.requestable">
            <div v-for="sql in item.suggestions" :key="sql" class="my-suggestion">
              <pre class="mono-xs my-sql" data-test="mysql-advisor-suggestions">{{ sql }};</pre>
              <button v-if="canRequest && item.requestable.includes(sql)" type="button" class="btn sm" :disabled="Boolean(requesting) || !report.hasWriter" data-test="mysql-advisor-request" @click="requestChange(item, sql)">{{ t('mysql.advisor.request') }}</button>
            </div>
            <p class="text-dim my-hint">{{ t(requestHint(item)) }}</p>
          </template>
          <template v-else>
            <pre class="mono-xs my-sql" data-test="mysql-advisor-suggestions">{{ item.suggestions.join(';\n') }};</pre>
            <p class="text-dim my-hint">{{ t('mysql.advisor.suggestionsHint') }}</p>
          </template>
        </details>
      </article>
      <ul v-if="report.sources.length" class="my-sources text-dim" data-test="mysql-advisor-sources">
        <li v-for="source in report.sources" :key="source.id">{{ t(`mysql.advisor.source.${source.reason}`, { check: t(`mysql.advisor.sourceName.${source.id}`), days: source.days ?? 0, need: source.needDays ?? 0, sampled: source.sampled ?? 0 }) }}</li>
      </ul>
    </section>

    <!-- Trends (#541): the regressions and spikes are findings above; here, where it is heading. -->
    <section v-if="trends" class="my-digests" data-test="mysql-advisor-trends">
      <h4>{{ t('mysql.advisor.trends') }}</h4>
      <p v-if="!trends.enough" class="text-dim my-hint">{{ t('mysql.advisor.trendsWait', { days: trends.days, need: trends.needDays }) }}</p>
      <template v-else>
        <p class="my-body">{{ trends.quietHour ? t('mysql.advisor.quietHour', { hour: hourRange(trends.quietHour.hour), qps: trends.quietHour.qps, seen: trends.quietHour.hoursObserved }) : t('mysql.advisor.quietHourUnknown') }}</p>
        <p v-if="trends.growth.days < trends.growth.needDays" class="text-dim my-hint">{{ t('mysql.advisor.growthWait', { days: trends.growth.days, need: trends.growth.needDays }) }}</p>
        <p v-else-if="!growthRows.length" class="text-dim my-hint">{{ t('mysql.advisor.growthNone') }}</p>
        <template v-else>
          <table class="cloud-table" data-test="mysql-advisor-growth">
            <thead><tr><th>{{ t('mysql.advisor.field.table') }}</th><th v-for="column in GROWTH" :key="column">{{ t(`mysql.advisor.field.${column}`) }}</th></tr></thead>
            <tbody>
              <tr v-for="row in growthRows" :key="row.name"><td class="mono-xs">{{ row.name }}</td><td v-for="column in GROWTH" :key="column">{{ cell(row[column], column) }}</td></tr>
            </tbody>
          </table>
          <p class="text-dim my-hint">{{ t('mysql.advisor.growthHint') }}</p>
        </template>
      </template>
    </section>

    <!-- Redis and MongoDB (#603): commands or collections, their calls and time; no rows per call. -->
    <section v-if="workload?.digests?.length && (isRedis || isMongo)" class="my-digests">
      <h4>{{ t(isRedis ? 'databases.redis.load.topCommands' : 'databases.mongo.load.topCollections') }}</h4>
      <table class="cloud-table" data-test="mysql-advisor-digests">
        <thead><tr>
          <th>{{ t(isRedis ? 'mysql.advisor.field.command' : 'mysql.advisor.field.collection') }}</th><th>{{ t('mysql.advisor.field.calls') }}</th><th>{{ t('mysql.advisor.field.avgMs') }}</th><th>{{ t('mysql.advisor.field.share') }}</th>
        </tr></thead>
        <tbody>
          <tr v-for="digest in workload.digests.slice(0, 15)" :key="`${digest.schema}:${digest.digest}`">
            <td class="mono-xs my-text" :title="digest.text">{{ digest.schema ? `${digest.schema} · ` : '' }}{{ digest.text }}</td>
            <td>{{ digest.calls }}</td><td>{{ digest.avgMs }}</td><td>{{ percent(digest.share) }}</td>
          </tr>
        </tbody>
      </table>
      <p class="text-dim my-hint">{{ t(isRedis ? 'databases.redis.load.commandsHint' : 'databases.mongo.load.collectionsHint') }}</p>
    </section>
    <section v-else-if="workload?.digests?.length" class="my-digests">
      <h4>{{ t('mysql.advisor.topStatements') }}</h4>
      <table class="cloud-table" data-test="mysql-advisor-digests">
        <thead><tr>
          <th>{{ t('mysql.advisor.field.text') }}</th><th>{{ t('mysql.advisor.field.calls') }}</th><th>{{ t('mysql.advisor.field.avgMs') }}</th>
          <th>{{ t('mysql.advisor.field.share') }}</th><th>{{ t(isPostgres ? 'databases.postgres.blocksPerRow' : isMssql ? 'databases.mssql.readsPerRow' : 'mysql.advisor.field.examinedPerSent') }}</th><th v-if="!isPostgres && !isMssql">{{ t('mysql.advisor.field.noIndexCalls') }}</th>
        </tr></thead>
        <tbody>
          <tr v-for="digest in workload.digests.slice(0, 15)" :key="`${digest.schema}:${digest.digest}`">
            <td class="mono-xs my-text" :title="digest.text">{{ digest.schema ? `${digest.schema} · ` : '' }}{{ digest.text }}</td>
            <td>{{ digest.calls }}</td><td>{{ digest.avgMs }}</td><td>{{ percent(digest.share) }}</td>
            <td :class="{ 'my-warn': !isPostgres && !isMssql && digest.examinedPerSent >= 100 }">{{ digest.examinedPerSent }}</td>
            <td v-if="!isPostgres && !isMssql" :class="{ 'my-warn': digest.noIndexCalls > 0 }">{{ digest.noIndexCalls }}</td>
          </tr>
        </tbody>
      </table>
      <p class="text-dim my-hint">{{ t(isPostgres ? 'databases.postgres.digestHint' : isMssql ? 'databases.mssql.digestHint' : 'mysql.advisor.digestHint') }}</p>
    </section>
  </div>
</template>

<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { useEnvStore } from '../../stores/useEnvStore'
import { useMysqlChanges } from '../../composables/useMysqlChanges'

// The MySQL advisor (#541): deterministic findings on the structure and on the workload KUA
// records while it is open, for this connection only when the person turns recording on.
const props = defineProps({ profileId: { type: String, default: '' }, engine: { type: String, default: 'mysql' } })

const { t } = useI18n()
const { apiFetch } = useApi()
const envStore = useEnvStore()
const shared = useMysqlChanges()

const WINDOWS = [1, 24, 168, 720]
const MONO = new Set(['text', 'index', 'coveredBy', 'columns', 'coveredColumns', 'type', 'key', 'command'])
const report = ref(null)
const workload = ref(null)
const hours = ref(24)
const loading = ref(false)
const busy = ref(false)
const saving = ref(false)
const requesting = ref('')
const outcome = ref(null)
const outcomeLine = ref(null)
const error = ref('')

const recording = computed(() => Boolean(report.value?.recording))
// PostgreSQL (#546) counts transactions and blocks, not queries and examined rows.
const isPostgres = computed(() => props.engine === 'postgres' || report.value?.server?.engine === 'postgres')
// SQL Server (#627): batch requests, and logical reads per row for its statements.
const isMssql = computed(() => props.engine === 'mssql' || report.value?.server?.engine === 'mssql')
const isRedis = computed(() => props.engine === 'redis' || props.engine === 'valkey')
// SQLite (#549) keeps no statement statistics to record either.
const isMongo = computed(() => props.engine === 'mongo')
const noWorkload = computed(() => ['sqlite', 'dynamodb', 'firestore'].includes(props.engine))
// Redis (#603): the share of lookups that found their key, in the window.
const hitRate = computed(() => {
  const counters = workload.value?.counters || {}
  const lookups = (counters.keyspace_hits || 0) + (counters.keyspace_misses || 0)
  return lookups ? counters.keyspace_hits / lookups : null
})
// MongoDB (#603): documents examined for each one returned, in the window.
const examinedPerReturned = computed(() => {
  const counters = workload.value?.counters || {}
  return counters.returned_documents ? Math.round((counters.scanned_objects || 0) / counters.returned_documents) : null
})
// Only the desktop app turns a suggestion into a request and approves it (#541).
const canRequest = computed(() => typeof window !== 'undefined' && typeof window.kuaElectron?.approveMysqlChange === 'function')
const GROWTH = ['bytes', 'perDayBytes', 'in30DaysBytes', 'in90DaysBytes']
const trends = computed(() => report.value?.trends || null)
const growthRows = computed(() => {
  const growth = trends.value?.growth
  if (!growth) return []
  return [
    ...(growth.total ? [{ name: t('mysql.advisor.growthTotal'), ...growth.total }] : []),
    ...growth.tables.slice(0, 10).map(row => ({ name: `${row.schema}.${row.table}`, ...row })),
  ]
})
const hourRange = hour => `${String(hour).padStart(2, '0')}:00–${String((hour + 1) % 24).padStart(2, '0')}:00`
const coverage = computed(() => report.value?.coverage || { samples: 0, since: null })
const lastError = computed(() => report.value?.lastError || null)
const headers = () => ({ headers: { 'X-Profile-Id': props.profileId } })
const when = value => (value ? new Date(value).toLocaleString() : '')
const percent = value => `${Math.round((value || 0) * 1000) / 10}%`

const sparkline = computed(() => {
  const points = workload.value?.series || []
  if (points.length < 2) return ''
  const max = Math.max(...points.map(point => point.qps || 0), 1)
  return points.map((point, index) => `${((index / (points.length - 1)) * 200).toFixed(1)},${(40 - ((point.qps || 0) / max) * 38).toFixed(1)}`).join(' ')
})

function sizeOf(value) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let size = Number(value)
  let unit = 0
  while (size >= 1024 && unit < units.length - 1) { size /= 1024; unit += 1 }
  return `${unit ? size.toFixed(1) : size} ${units[unit]}`
}
function params(item) {
  // Sizes and durations in the texts read as such (Redis, #547).
  const shown = Object.fromEntries(Object.entries(item.params || {}).map(([key, value]) => [key,
    /Bytes$/.test(key) && typeof value === 'number' ? sizeOf(value) : key === 'thresholdUs' && typeof value === 'number' ? `${value / 1000} ms` : value]))
  return { count: item.count, ...shown }
}
function columnsOf(item) {
  const keys = []
  for (const row of item.items) for (const key of Object.keys(row)) if (!keys.includes(key) && key !== 'digest') keys.push(key)
  return keys
}
function cell(value, column) {
  if (value == null) return '—'
  if (Array.isArray(value)) return value.join(', ')
  if (/^(share|used|deadShare)$/.test(column)) return percent(value)
  // Redis (#547): sizes, TTLs and slow-log durations.
  if (column === 'bytes' || /Bytes$/.test(column)) return sizeOf(value)
  if (column === 'at') return when(value)
  if (column === 'factor') return `×${value}`
  if (column === 'ttlMs') return value === -1 ? t('databases.redis.noTtl') : `${Math.round(value / 1000)} s`
  if (column === 'maxUs') return `${(value / 1000).toFixed(1)} ms`
  return value
}

async function load(refresh = false) {
  if (!props.profileId) return
  loading.value = true
  error.value = ''
  try {
    const query = `hours=${hours.value}${refresh ? '&refresh=1' : ''}`
    const [advice, recorded] = await Promise.all([
      apiFetch(`/api/cloud/mysql/advisor?${query}`, headers()),
      noWorkload.value ? Promise.resolve({}) : apiFetch(`/api/cloud/mysql/workload?hours=${hours.value}`, headers()),
    ])
    report.value = advice
    workload.value = recorded.workload || null
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
}

// Recording is a key of the connection (MYSQL_WORKLOAD); KUA samples it every 5 minutes while open.
async function setRecording(on) {
  saving.value = true
  error.value = ''
  try {
    const updated = await envStore.updateProfile(props.profileId, { keys: { MYSQL_WORKLOAD: on ? 'on' : 'off' } })
    if (!updated) throw new Error(envStore.error || t('mysql.policy.saveFailed'))
    if (on) await apiFetch('/api/cloud/mysql/workload/sample', { method: 'POST', ...headers() })
    await load()
  } catch (e) {
    error.value = e.message
  } finally {
    saving.value = false
  }
}

function requestHint(item) {
  if (!item.requestable.length) return 'mysql.advisor.requestManual'
  if (!canRequest.value) return 'mysql.advisor.requestDesktop'
  return report.value.hasWriter ? 'mysql.advisor.requestHint' : 'mysql.advisor.requestNoWriter'
}

// The suggestion becomes a request, and its native confirmation opens at once. Cancelled, it stays
// in Requests.
async function requestChange(item, sql) {
  requesting.value = sql
  outcome.value = null
  try {
    const plan = await apiFetch('/api/cloud/mysql/advisor/requests', {
      method: 'POST', headers: { ...headers().headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ finding: item.id, sql, hours: hours.value, reason: t(`mysql.advisor.rule.${item.id}.title`, params(item)) }),
    })
    shared.refresh()
    const result = await window.kuaElectron.approveMysqlChange(plan.id)
    if (result?.error) throw new Error(result.error)
    if (result?.cancelled || result?.plan?.status === 'pending') outcome.value = { text: t('mysql.advisor.requestWaiting') }
    else if (result?.plan?.status === 'applied') {
      outcome.value = { text: t('mysql.advisor.requestApplied', { sql }) }
      await load(true)
    } else throw new Error(result?.plan?.error || t(`mysql.changes.status.${result?.plan?.status || 'failed'}`))
  } catch (e) {
    outcome.value = { failed: true, text: e.message }
  } finally {
    requesting.value = ''
    shared.refresh()
    // The button may be far below, and its finding may be gone.
    await nextTick()
    outcomeLine.value?.scrollIntoView?.({ block: 'center' })
  }
}

async function sampleNow() {
  busy.value = true
  error.value = ''
  try {
    const answer = await apiFetch('/api/cloud/mysql/workload/sample', { method: 'POST', ...headers() })
    if (answer?.error) throw new Error(answer.error)
    await load(true)
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}

async function forget() {
  busy.value = true
  try {
    await apiFetch('/api/cloud/mysql/workload', { method: 'DELETE', ...headers() })
    await load()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}

watch(hours, () => load())
watch(() => props.profileId, () => { report.value = null; workload.value = null; outcome.value = null; load() })
onMounted(() => load())
defineExpose({ load })
</script>

<style scoped>
.my-advisor { display: grid; gap: 14px; align-content: start; }
.my-recording { display: grid; gap: 6px; }
.my-recording-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.my-switch { display: inline-flex; gap: 6px; align-items: center; font-weight: 600; }
.my-hint { font-size: 12px; margin: 0; }
.my-load { display: flex; flex-wrap: wrap; gap: 16px; align-items: center; }
.my-stat { display: grid; gap: 2px; font-size: 12px; }
.my-stat strong { font-size: 18px; }
.my-spark { width: 220px; height: 40px; color: var(--accent, #58a6ff); }
.my-findings, .my-digests { display: grid; gap: 10px; }
.my-findings > h4, .my-digests > h4 { margin: 0; font-size: 13px; }
.my-finding { border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; display: grid; gap: 6px; background: var(--bg-panel); }
.my-finding.sev-high { border-color: var(--danger, #e5534b); }
.my-finding header { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
.my-meta { margin-left: auto; font-size: 12px; }
.my-body { margin: 0; font-size: 13px; }
.my-sev-high { background: color-mix(in srgb, var(--danger, #e5534b) 25%, transparent); }
.my-sev-medium { background: color-mix(in srgb, var(--warning, #d29922) 25%, transparent); }
.my-items { font-size: 12px; }
.my-warn { color: var(--warning, #d29922); }
.my-sql { font-variant-ligatures: none; margin: 4px 0; padding: 8px; border-radius: 6px; background: var(--bg-base, #111); white-space: pre-wrap; word-break: break-word; }
.my-suggestion { display: flex; gap: 8px; align-items: center; }
.my-suggestion .my-sql { flex: 1; min-width: 0; }
.my-suggestion .btn { flex: none; }
.my-outcome { margin: 0; color: var(--success, #3fb950); }
.my-sources { margin: 0; padding-left: 18px; font-size: 12px; }
.my-text { max-width: 520px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
</style>
