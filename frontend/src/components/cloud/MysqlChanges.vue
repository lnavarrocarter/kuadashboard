<template>
  <div class="my-changes" data-test="mysql-changes">
    <div class="my-changes-head">
      <div class="btn-toggle-group" role="group">
        <button v-for="filter in ['pending', 'all']" :key="filter" type="button" :aria-pressed="statusFilter === filter"
                :class="['btn', 'sm', { active: statusFilter === filter }]" :data-test="`mysql-changes-${filter}`" @click="statusFilter = filter">
          {{ t(`mysql.changes.filter.${filter}`) }}<span v-if="filter === 'pending' && pendingCount"> ({{ pendingCount }})</span>
        </button>
      </div>
      <button v-if="canApproveAll && batchable.length > 1" type="button" class="btn btn-primary sm" :disabled="Boolean(busy)" data-test="mysql-changes-approve-all" @click="approveAll">
        {{ t('mysql.changes.approveAll', { count: batchable.length }) }}
      </button>
      <p class="text-dim my-hint">{{ t('mysql.changes.intro') }}</p>
    </div>
    <p v-if="error" class="alert-error" role="alert">{{ error }}</p>
    <p v-if="batchOutcome" :class="batchOutcome.stopped ? 'alert-error' : 'my-outcome'" role="status" data-test="mysql-changes-batch-outcome">{{ batchOutcome.text }}</p>
    <p v-if="!loading && !visible.length" class="text-dim" data-test="mysql-changes-empty">{{ t(statusFilter === 'pending' ? 'mysql.changes.nonePending' : 'mysql.changes.none') }}</p>

    <article v-for="plan in visible" :key="plan.id" class="my-change" :class="[`risk-${plan.risk?.level}`, `status-${plan.status}`]" :data-test="`mysql-change-${plan.id}`">
      <header>
        <span class="badge my-kind">{{ (plan.ddl || plan.kind).toUpperCase() }}</span>
        <strong class="mono-xs">{{ plan.setting ? plan.setting.variable : `${plan.table.schema}.${plan.table.name}` }}</strong>
        <span class="badge" :class="`my-risk-${plan.risk?.level}`">{{ t(`mysql.changes.risk.${plan.risk?.level || 'medium'}`) }}</span>
        <span v-if="plan.environment === 'production'" class="badge my-prod">{{ t('mysql.policy.production') }}</span>
        <span class="badge">{{ t(`mysql.changes.status.${plan.status}`) }}</span>
        <span class="text-dim my-meta">{{ connectionName(plan.profileId) }} · {{ t(plan.revertOf ? 'mysql.changes.byYou' : plan.requestedBy === 'ui' ? 'mysql.changes.byAdvisor' : plan.requestedBy === 'mcp' ? 'mysql.changes.byAgent' : 'mysql.changes.byApi') }} · {{ when(plan.createdAt) }}</span>
      </header>
      <p v-if="plan.reason" class="my-reason"><span class="text-dim">{{ t(plan.requestedBy === 'ui' && !plan.revertOf ? 'mysql.changes.advisorLabel' : 'mysql.changes.reasonLabel') }}</span> {{ plan.reason }}</p>
      <p v-if="plan.revertOf" class="my-reason" data-test="mysql-change-revert-of">{{ t('mysql.changes.revertOf', { id: plan.revertOf }) }}</p>
      <pre v-if="typeof plan.sql === 'string'" class="mono-xs my-sql" data-test="mysql-change-sql">{{ plan.sql }}</pre>
      <p v-else class="text-dim my-hint" data-test="mysql-change-sealed">{{ t('mysql.changes.sealed') }}</p>

      <ul class="my-facts">
        <li v-if="plan.engine === 'redis'" data-test="mysql-change-redis">{{ t('mysql.changes.redisWatch') }}</li>
        <li v-else-if="plan.engine === 'mongo'" data-test="mysql-change-mongo">{{ t('mysql.changes.mongoExact') }}</li>
        <li v-else-if="plan.engine === 'sqlite'" data-test="mysql-change-sqlite">{{ t('mysql.changes.sqliteCopy') }}</li>
        <li v-else-if="plan.engine === 'dynamodb'" data-test="mysql-change-dynamo">{{ t('mysql.changes.dynamoExact') }}</li>
        <li v-else-if="plan.engine === 'firestore'" data-test="mysql-change-firestore">{{ t('mysql.changes.firestoreExact') }}</li>
        <li v-else-if="plan.kind !== 'ddl'">{{ t('mysql.changes.expectedRows', { count: plan.expectedRows ?? '—' }) }}</li>
        <li v-if="plan.dynamo?.cost" data-test="mysql-change-dynamo-cost">{{ plan.dynamo.cost.billing === 'on-demand' ? t('mysql.changes.dynamoCost', { usd: plan.dynamo.cost.usd, write: plan.dynamo.cost.writeUnits, read: plan.dynamo.cost.readUnits }) : plan.dynamo.cost.billing === 'local' ? t('mysql.changes.dynamoCostLocal') : t('mysql.changes.dynamoCostProvisioned', { write: plan.dynamo.cost.writeUnits, read: plan.dynamo.cost.readUnits }) }}</li>
        <li v-if="plan.firestore?.cost" data-test="mysql-change-firestore-cost">{{ plan.firestore.cost.billing === 'local' ? t('mysql.changes.firestoreCostLocal') : t('mysql.changes.firestoreCost', { usd: plan.firestore.cost.usd }) }}</li>
        <li v-if="plan.setting" data-test="mysql-change-setting">{{ t('mysql.changes.setting', { before: plan.setting.before, value: plan.setting.value }) }}</li>
        <li v-if="plan.ddlImpact" :class="{ 'my-warn': plan.ddlImpact.algorithm === 'copy' || plan.ddlImpact.lock !== 'none' }" data-test="mysql-change-online">{{ online(plan.ddlImpact) }}</li>
        <li v-if="plan.tableInfo">{{ t('mysql.changes.tableSize', { rows: plan.tableInfo.rowsEstimate ?? '—', size: bytes((plan.tableInfo.dataBytes || 0) + (plan.tableInfo.indexBytes || 0)) }) }}</li>
        <li v-for="reason in plan.risk?.reasons || []" :key="reason" class="my-warn">{{ t(`mysql.changes.reason.${reason}`) }}</li>
        <li v-for="note in plan.notes || []" :key="note" class="my-warn">{{ t(`mysql.changes.note.${note}`) }}</li>
        <li v-if="plan.cascades?.length" class="my-warn" data-test="mysql-change-cascades">{{ t('mysql.changes.cascades', { tables: [...new Set(plan.cascades.map(cascade => cascade.table))].join(', ') }) }}</li>
        <li v-if="plan.triggers?.length" class="my-warn">{{ t('mysql.changes.triggers', { names: plan.triggers.map(trigger => trigger.name).join(', ') }) }}</li>
        <li v-for="warning in plan.warnings || []" :key="warning" class="my-warn" :data-test="`mysql-change-warning-${warning}`">{{ t(`mysql.changes.warning.${warning}`) }}</li>
        <li v-if="!plan.canApply" class="my-warn">{{ t('mysql.changes.noWriter') }}</li>
      </ul>

      <details v-if="plan.dryRun?.available && (plan.dryRun.before || plan.dryRun.after)" class="my-rehearsal">
        <summary>{{ plan.engine === 'firestore' ? t('mysql.changes.firestoreState') : plan.engine === 'dynamodb' ? t('mysql.changes.dynamoState') : plan.engine === 'mongo' ? t('mysql.changes.mongoState') : plan.engine === 'redis' ? t('mysql.changes.redisState') : t('mysql.changes.rehearsal', { count: plan.dryRun.affectedRows }) }}</summary>
        <div v-for="side in ['before', 'after']" :key="side">
          <template v-if="plan.dryRun[side]">
            <h5>{{ t(`mysql.changes.${side}`) }}</h5>
            <table class="cloud-table">
              <thead><tr><th v-for="column in plan.dryRun[side].columns" :key="column.name">{{ column.name }}</th></tr></thead>
              <tbody>
                <tr v-for="(row, index) in plan.dryRun[side].rows" :key="index"><td v-for="(value, column) in row" :key="column" class="mono-xs">{{ value ?? 'NULL' }}</td></tr>
                <tr v-if="!plan.dryRun[side].rows.length"><td :colspan="Math.max(1, plan.dryRun[side].columns.length)" class="text-dim">{{ t('mysql.changes.noRows') }}</td></tr>
              </tbody>
            </table>
          </template>
        </div>
        <p class="text-dim my-hint">{{ t('mysql.changes.maskedHint') }}</p>
      </details>

      <p v-if="plan.status === 'applied'" class="my-outcome" data-test="mysql-change-outcome">
        {{ plan.setting ? t('mysql.changes.appliedSetting', { variable: plan.setting.variable, value: plan.setting.value }) : ['analyze table', 'optimize table'].includes(plan.ddl) ? t('mysql.changes.appliedMaintenance') : t('mysql.changes.applied', { count: plan.affectedRows ?? 0 }) }}<span v-if="plan.binlog"> · binlog {{ plan.binlog.file }}:{{ plan.binlog.position }}</span>
      </p>
      <p v-else-if="plan.error" class="alert-error" data-test="mysql-change-outcome">{{ plan.error }}</p>

      <footer v-if="plan.status === 'applied' && plan.undo" class="my-actions" data-test="mysql-change-undo">
        <template v-if="plan.undo.available">
          <button v-if="canApprove" type="button" class="btn" :disabled="busy === plan.id" :data-test="`mysql-change-revert-${plan.id}`" @click="revert(plan)">{{ t('mysql.changes.undo') }}</button>
          <span class="text-dim my-hint">{{ plan.setting ? t('mysql.changes.undoSettingHint', { before: plan.setting.before }) : t('mysql.changes.undoHint', { count: plan.undo.rows }) }}<template v-if="!canApprove"> {{ t('mysql.changes.desktopOnly') }}</template></span>
        </template>
        <span v-else class="text-dim my-hint">{{ t(`mysql.changes.undoUnavailable.${plan.undo.reason}`) }}</span>
        <span v-if="plan.revertedBy" class="text-dim my-hint">{{ t('mysql.changes.undoneBy', { id: plan.revertedBy }) }}</span>
      </footer>

      <footer v-if="plan.status === 'pending'" class="my-actions">
        <template v-if="canApprove">
          <button type="button" class="btn btn-primary" :disabled="busy === plan.id || !plan.canApply" :data-test="`mysql-change-approve-${plan.id}`" @click="approve(plan)">{{ t('mysql.changes.approve') }}</button>
        </template>
        <span v-else class="text-dim" data-test="mysql-change-desktop-only">{{ t('mysql.changes.desktopOnly') }}</span>
        <button type="button" class="btn" :disabled="busy === plan.id" :data-test="`mysql-change-reject-${plan.id}`" @click="reject(plan)">{{ t('mysql.changes.reject') }}</button>
      </footer>
    </article>
  </div>
</template>

<script setup>
import { computed, onMounted, ref, watch } from 'vue'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { useEnvStore } from '../../stores/useEnvStore'
import { useMysqlChanges } from '../../composables/useMysqlChanges'

// Requests agents made to change a MySQL database (#534). Approving runs through the desktop app:
// it shows a native confirmation and only then asks the server to apply the change. The browser
// build can read and reject requests but not approve them.
const props = defineProps({ profileId: { type: String, default: '' } })

const { t } = useI18n()
const { apiFetch } = useApi()
const envStore = useEnvStore()
const shared = useMysqlChanges()

const plans = ref([])
const statusFilter = ref('pending')
const loading = ref(false)
const error = ref('')
const busy = ref('')

const canApprove = computed(() => typeof window !== 'undefined' && typeof window.kuaElectron?.approveMysqlChange === 'function')
// Approve all (#632): one native confirmation for the pending requests shown, up to 20, oldest
// first. Undos are approved from their own card, and a request with no write user cannot apply.
const MAX_BATCH = 20
const canApproveAll = computed(() => typeof window !== 'undefined' && typeof window.kuaElectron?.approveMysqlChanges === 'function')
const batchable = computed(() => plans.value
  .filter(plan => plan.status === 'pending' && plan.canApply && !plan.revertOf && (!props.profileId || plan.profileId === props.profileId))
  .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')))
  .slice(0, MAX_BATCH))
const batchOutcome = ref(null)
const visible = computed(() => plans.value.filter(plan => statusFilter.value === 'all' || plan.status === 'pending'))
const pendingCount = computed(() => plans.value.filter(plan => plan.status === 'pending').length)
const connectionName = id => envStore.mysqlProfiles?.find(profile => profile.id === id)?.name || id

function bytes(value) {
  if (!value) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const power = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)))
  return `${(value / 1024 ** power).toFixed(power ? 1 : 0)} ${units[power]}`
}
const when = iso => (iso ? new Date(iso).toLocaleString() : '')
function online(impact) {
  const values = { algorithm: t(`mysql.changes.algorithm.${impact.algorithm}`), lock: t(`mysql.changes.lock.${impact.lock}`) }
  if (impact.enforced) {
    return t('mysql.changes.onlineEnforced', {
      algorithm: impact.enforced.algorithm ? impact.enforced.algorithm.toUpperCase() : values.algorithm,
      lock: impact.enforced.lock ? impact.enforced.lock.toUpperCase() : values.lock,
    })
  }
  return t('mysql.changes.online', { ...values, rebuild: impact.rebuild ? t('mysql.changes.onlineRebuild') : '' })
}

async function load() {
  loading.value = true
  error.value = ''
  try {
    plans.value = (await apiFetch('/api/cloud/mysql/changes')).changes || []
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
}

function settle(plan) {
  plans.value = plans.value.map(item => (item.id === plan.id ? plan : item))
  shared.refresh()
}

async function approve(plan) {
  busy.value = plan.id
  error.value = ''
  try {
    const result = await window.kuaElectron.approveMysqlChange(plan.id)
    if (result?.cancelled) return
    if (result?.error) throw new Error(result.error)
    if (result?.plan) settle(result.plan)
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}

async function approveAll() {
  const ids = batchable.value.map(plan => plan.id)
  busy.value = 'all'
  error.value = ''
  batchOutcome.value = null
  try {
    const result = await window.kuaElectron.approveMysqlChanges(ids)
    if (result?.cancelled) return
    if (result?.error) throw new Error(result.code === 'too_long' ? t('mysql.changes.approveAllTooLong') : result.error)
    const results = result?.results || []
    results.forEach(item => { if (item.plan) settle(item.plan) })
    const applied = results.filter(item => item.plan?.status === 'applied').length
    const failed = results.find(item => item.error || (item.plan && item.plan.status !== 'applied'))
    const left = results.filter(item => item.skipped).length
    batchOutcome.value = failed
      ? { stopped: true, text: t('mysql.changes.approveAllStopped', { applied, table: tableOf(failed.id), error: failed.error || failed.plan?.error || t(`mysql.changes.status.${failed.plan.status}`), left }) }
      : { stopped: false, text: t('mysql.changes.approveAllDone', { applied }) }
    await load()
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}
const tableOf = id => {
  const plan = plans.value.find(item => item.id === id)
  return plan ? `${plan.table.schema}.${plan.table.name}` : id
}

async function reject(plan) {
  busy.value = plan.id
  error.value = ''
  try {
    settle(await apiFetch(`/api/cloud/mysql/changes/${encodeURIComponent(plan.id)}/reject`, { method: 'POST', headers: { 'X-Profile-Id': plan.profileId } }))
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = ''
  }
}

// Undo (#539): KUA proposes the statement that restores the rows; it is approved like any other.
async function revert(plan) {
  busy.value = plan.id
  error.value = ''
  try {
    const created = await apiFetch(`/api/cloud/mysql/changes/${encodeURIComponent(plan.id)}/revert`, { method: 'POST', headers: { 'X-Profile-Id': plan.profileId } })
    statusFilter.value = 'pending'
    await load()
    shared.refresh()
    if (created?.id) approve(created)
  } catch (e) {
    error.value = e.message
  } finally {
    if (busy.value === plan.id) busy.value = ''
  }
}

// New requests arrive through the shared poll.
watch(() => shared.state.pending.map(plan => plan.id).join(), load)
watch(() => props.profileId, load)
onMounted(load)
</script>

<style scoped>
.my-changes { display: grid; gap: 12px; align-content: start; }
.my-changes-head { display: grid; gap: 6px; justify-items: start; }
.my-change { border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; display: grid; gap: 8px; background: var(--bg-panel); }
.my-change.risk-high.status-pending { border-color: var(--danger, #e5534b); }
.my-change header { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.my-meta { font-size: 12px; margin-left: auto; }
.my-kind { font-family: var(--font-mono, monospace); }
.my-risk-high, .my-prod { background: color-mix(in srgb, var(--danger, #e5534b) 25%, transparent); }
.my-risk-medium { background: color-mix(in srgb, var(--warning, #d29922) 25%, transparent); }
.my-sql { font-variant-ligatures: none; font-feature-settings: "liga" 0, "calt" 0; unicode-bidi: plaintext; margin: 0; padding: 8px; border-radius: 6px; background: var(--bg-base, #111); white-space: pre-wrap; word-break: break-word; max-height: 220px; overflow: auto; }
.my-reason { margin: 0; }
.my-facts { margin: 0; padding-left: 18px; display: grid; gap: 2px; font-size: 12px; }
.my-warn { color: var(--warning, #d29922); }
.my-rehearsal h5 { margin: 8px 0 4px; }
.my-actions { display: flex; gap: 8px; align-items: center; }
.my-outcome { margin: 0; color: var(--success, #3fb950); }
.my-hint { font-size: 12px; margin: 0; }
</style>
