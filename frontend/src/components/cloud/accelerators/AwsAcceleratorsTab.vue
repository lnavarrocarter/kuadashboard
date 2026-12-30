<template>
  <div data-test="aws-accelerators">
    <h2 class="accel-title">{{ t('accel.title') }}</h2>
    <p class="accel-hint">{{ t('accel.hint') }}</p>

    <div class="accel-controls">
      <fieldset class="accel-sources">
        <legend>{{ t('accel.sources') }}</legend>
        <label v-for="source in SOURCES" :key="source">
          <input v-model="selected" type="checkbox" :value="source" :data-test="`accel-pick-${source}`" />
          {{ t(`accel.source.${source}`) }}
        </label>
      </fieldset>
      <button type="button" class="btn sm primary" data-test="accel-read" :disabled="loading || !profileId || !selected.length" @click="load">
        {{ t(loading ? 'accel.reading' : data ? 'accel.readAgain' : 'accel.read') }}
      </button>
    </div>

    <div v-if="failure" class="alert-error" role="alert" data-test="accel-error">
      {{ failure.message }}
      <template v-if="data"> {{ t('accel.keptPrevious') }}</template>
      <button v-if="failure.access" type="button" class="btn sm" @click="openAccess(failure)">{{ t('awsAccess.requestAccess') }}</button>
    </div>
    <p v-if="discarded && !data" class="activity-notice" role="status" data-test="accel-discarded">{{ t('accel.discarded') }}</p>
    <p v-if="loading" class="accel-hint" role="status">{{ t('accel.reading') }}</p>
    <p v-else-if="!data && !failure" class="empty-row" data-test="accel-start">{{ t('accel.start') }}</p>

    <template v-if="data">
      <p class="accel-scope" data-test="accel-scope">{{ t('accel.scope', { region: data.region || t('sagemaker.unknown') }) }}</p>
      <div v-if="otherRegion" class="activity-notice" role="status" data-test="accel-other-region">{{ t('accel.otherRegion', { region: data.region, current: region }) }}</div>
      <p class="accel-hint">{{ t('accel.noTotal') }}</p>
      <p v-if="notRead.length" class="accel-hint" data-test="accel-not-read">{{ t('accel.sourcesNotRead', { list: notRead.map(source => t(`accel.source.${source}`)).join(', ') }) }}</p>
      <div v-for="(issue, index) in issuesOf(data, 'instanceTypes')" :key="index" class="activity-notice" role="status" data-test="accel-types-issue">
        <span>{{ t('accel.fromCatalog') }}</span>
        <button v-if="issue.access" type="button" class="btn sm" @click="openIssue(issue)">{{ t('awsAccess.requestAccess') }}</button>
      </div>

      <div class="accel-filters">
        <label>
          <span>{{ t('accel.search') }}</span>
          <input v-model="filters.query" type="search" class="ctrl-input" data-test="accel-search" :placeholder="t('accel.searchHint')" />
        </label>
        <label>
          <span>{{ t('accel.accelerator') }}</span>
          <select v-model="filters.kind" class="ctrl-select" data-test="accel-kind">
            <option value="">{{ t('awsFilter.any', { label: t('accel.accelerator') }) }}</option>
            <option v-for="kind in kindOptions(data)" :key="kind" :value="kind">{{ t(`accel.kind.${kind}`) }}</option>
          </select>
        </label>
        <label>
          <span>{{ t('th.state') }}</span>
          <select v-model="filters.state" class="ctrl-select" data-test="accel-state">
            <option value="">{{ t('awsFilter.any', { label: t('th.state') }) }}</option>
            <option v-for="state in stateOptions(data)" :key="state" :value="state">{{ stateText(state) }}</option>
          </select>
        </label>
        <button v-if="hasFilters" type="button" class="btn sm" data-test="accel-clear" @click="clearFilters">{{ t('awsFilter.clear') }}</button>
      </div>

      <AcceleratorSection
        v-for="source in shown" :key="source" :source="source" :view="data.sources[source]" :visible-rows="filteredRows(data, source, filters)"
        :columns="COLUMNS[source]" :issues="issuesOf(data, source)" :target="TARGETS[source]"
        @request-access="openIssue" @open-resource="emit('open-resource', $event)"
      />
    </template>

    <AwsAccessRequestModal
      :show="!!accessIssue" :access="accessIssue?.access || null" :message="accessIssue?.message || ''" :identity="identity"
      @close="accessIssue = null"
    />
  </div>
</template>

<script setup>
import { computed, onUnmounted, reactive, ref, watch } from 'vue'
import { api } from '../../../composables/useApi'
import { useI18n } from '../../../composables/useI18n'
import AwsAccessRequestModal from '../AwsAccessRequestModal.vue'
import AcceleratorSection from './AcceleratorSection.vue'
import { SOURCES, UNKNOWN, acceleratorsOf, filteredRows, issuesOf, kindOptions, stateClass, stateOf, stateOptions } from './inventory'
import { useAcceleratorText } from './useAcceleratorText'

const props = defineProps({
  profileId: { type: String, default: '' },
  // Changes when the profile is edited: its region or credentials may be others.
  profileVersion: { type: [String, Number], default: '' },
  accountId: { type: String, default: '' },
  region: { type: String, default: '' },
  identity: { type: Object, default: null },
})
const emit = defineEmits(['open-resource'])

const { t } = useI18n()
const { acceleratorText, dateText, endAlert, endText, instancesText, linkedText, orUnknown, usedText } = useAcceleratorText()

const selected = ref([...SOURCES])
const data = ref(null)
const failure = ref(null) // { message, access }
const loading = ref(false)
const discarded = ref(false)
const accessIssue = ref(null)
const filters = reactive({ query: '', kind: '', state: '' })
let generation = 0

const shown = computed(() => SOURCES.filter(source => data.value?.sources?.[source]))
const notRead = computed(() => SOURCES.filter(source => !shown.value.includes(source)))
const otherRegion = computed(() => !!data.value?.region && !!props.region && data.value.region !== props.region)
const hasFilters = computed(() => Object.values(filters).some(Boolean))
const stateText = state => (state === UNKNOWN ? t('sagemaker.unknown') : state)

function clearFilters() { Object.assign(filters, { query: '', kind: '', state: '' }) }
function openAccess({ access, message }) { accessIssue.value = { access, message } }
function openIssue(issue) { openAccess({ access: issue.access, message: issue.error?.message || '' }) }

// Only when the user asks: a reading takes many calls, which share the API rate of the account.
async function load() {
  if (!props.profileId || loading.value || !selected.value.length) return
  const current = ++generation
  loading.value = true
  failure.value = null
  const sources = SOURCES.filter(source => selected.value.includes(source)).join(',')
  try {
    const answer = await api('GET', `/api/cloud/aws/accelerators?sources=${sources}`, undefined, { headers: { 'X-Profile-Id': props.profileId } })
    if (current !== generation) return
    if (!answer?.sources) throw new Error(t('accel.badAnswer'))
    data.value = answer
    discarded.value = false
    clearFilters()
  } catch (error) {
    if (current === generation) failure.value = { message: error.message, access: error.details?.access || null }
  } finally {
    if (current === generation) loading.value = false
  }
}

/** Drops what was read, and the answer on its way: they belong to another account or region. */
function discard() {
  generation += 1
  discarded.value = !!data.value || loading.value
  data.value = null
  failure.value = null
  loading.value = false
  accessIssue.value = null
  clearFilters()
}

watch(() => [props.profileId, props.profileVersion, props.accountId, props.region], ([profile, version, account, region], [oldProfile, oldVersion, oldAccount, oldRegion]) => {
  // Account, region and version arrive after the profile: the first value is not a change.
  const changed = (value, old) => !!old && !!value && value !== old
  if (profile !== oldProfile || changed(version, oldVersion) || changed(account, oldAccount)) discard()
  else if (changed(region, oldRegion) && (loading.value || data.value?.region !== region)) discard()
})
onUnmounted(() => { generation += 1 })

// ─── Columns ─────────────────────────────────────────────────────────────────

const dim = () => 'text-dim'
const plain = (key, label) => ({ key, label, cls: dim, text: row => row[key] ?? '—' })
const date = (key, label, hint) => ({ key, label, hint, cls: dim, text: row => dateText(row[key]), sort: row => Date.parse(row[key]) || 0 })
const number = (key, label, hint) => ({ key, label, hint, text: row => orUnknown(row[key]) })
const STATE = { key: 'state', label: 'th.state', cls: row => stateClass(row.state || row.status), text: row => stateText(stateOf(row)) }
const acceleratorColumn = (source, label, hint) => ({
  key: 'accelerator', label, hint,
  text: row => acceleratorsOf(source, row).map(acceleratorText).join(', ') || t('accel.unknownAccelerator'),
})
const LINKED = { key: 'linked', label: 'accel.linkedInstances', hint: 'accel.linkedHint', cls: dim, text: row => linkedText(row.ec2Instances) }
const AWS_NAMES = { default: 'accel.reservationDefault', 'capacity-block': 'accel.reservationBlock' }
const reservationType = value => (Object.hasOwn(AWS_NAMES, value ?? '') ? t(AWS_NAMES[value]) : orUnknown(value))

const COLUMNS = {
  ec2: [
    { key: 'name', label: 'th.name', text: row => row.name || row.id || '—', note: row => (row.name ? row.id : null) },
    { key: 'instanceType', label: 'accel.instanceType', cls: dim, text: row => orUnknown(row.instanceType) },
    acceleratorColumn('ec2', 'accel.accelerator'), STATE,
    { key: 'lifecycle', label: 'accel.lifecycle', cls: dim, text: row => row.lifecycle ?? '—' }, plain('availabilityZone', 'accel.zone'),
    { key: 'owner', label: 'accel.eksCluster', cls: dim, text: row => row.clusters?.join(', ') || '—', note: row => row.nodegroup },
    plain('capacityReservationId', 'accel.reservation'), date('launchedAt', 'eksd.launched'),
  ],
  reservations: [
    { key: 'name', label: 'accel.reservation', text: row => row.id || '—', note: row => (row.ownerId ? t('accel.owner', { id: row.ownerId }) : null) },
    { key: 'kind', label: 'th.type', cls: dim, text: row => reservationType(row.type) },
    { key: 'instanceType', label: 'accel.instanceType', cls: dim, text: row => orUnknown(row.instanceType) },
    acceleratorColumn('reservations', 'accel.perInstance'), STATE, plain('availabilityZone', 'accel.zone'),
    number('totalInstances', 'accel.held', 'accel.heldHint'),
    { key: 'usedInstances', label: 'accel.used', hint: 'accel.usedHint', text: usedText }, number('availableInstances', 'accel.available'),
    LINKED, date('startsAt', 'accel.starts'),
    {
      key: 'ends', label: 'accel.ends', cls: dim, text: row => endText(row.expiration), warning: row => endAlert(row.expiration),
      sort: row => Date.parse(row.expiration?.endsAt) || Number.MAX_SAFE_INTEGER,
    },
  ],
  eks: [
    { key: 'name', label: 'th.name', text: row => row.name || '—' }, plain('cluster', 'accel.eksCluster'),
    {
      key: 'instanceTypes', label: 'accel.declaredTypes', cls: dim,
      text: row => {
        if (row.instanceTypes?.length) return row.instanceTypes.join(', ')
        if (row.detail === 'not_read') return t('sagemaker.notRead')
        return t(row.launchTemplate ? 'accel.launchTemplate' : 'sagemaker.unknown')
      },
    },
    { ...acceleratorColumn('eks', 'accel.perInstance'), note: row => (row.acceleratorStatus === 'possible' ? t('accel.possible') : null) },
    STATE, plain('capacityType', 'accel.lifecycle'),
    {
      key: 'desiredInstances', label: 'accel.desired', hint: 'accel.desiredHint', text: row => orUnknown(row.desiredInstances),
      note: row => t('accel.range', { min: orUnknown(row.minInstances), max: orUnknown(row.maxInstances) }),
    },
    LINKED,
  ],
  sagemaker: [
    { key: 'name', label: 'th.name', text: row => row.name || '—' }, { key: 'resource', label: 'th.type', cls: dim, text: row => t(`sagemaker.source.${row.resource}`) },
    STATE, { key: 'instances', label: 'sagemaker.instances', cls: dim, text: instancesText },
    acceleratorColumn('sagemaker', 'accel.perInstance'),
    { key: 'holds', label: 'accel.holds', hint: 'accel.holdsHint', cls: dim, text: row => (row.active == null ? t('sagemaker.unknown') : t(row.active ? 'ebs.yes' : 'ebs.no')) },
    date('createdAt', 'th.created', 'sagemaker.createdHint'),
  ],
}

/** The KUA tab that has the resource. Reservations have none. */
const TARGETS = {
  ec2: row => (row.id ? { tab: 'ec2', name: row.id } : null),
  eks: row => (row.cluster ? { tab: 'eks', name: row.cluster } : null),
  sagemaker: row => (row.name ? { tab: 'sagemaker', name: row.name } : null),
}
</script>

<style scoped>
.accel-title { margin: 0 0 4px; font-size: 14px; }
.accel-hint { margin: 0 0 8px; font-size: 11px; color: var(--text-dim); }
.accel-scope { margin: 12px 0 4px; font-size: 13px; }
.accel-controls, .accel-filters { display: flex; flex-wrap: wrap; align-items: end; gap: 10px; margin-bottom: 12px; }
.accel-sources { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 0; padding: 6px 10px; border: 1px solid var(--border); border-radius: 6px; font-size: 12px; }
.accel-sources legend { padding: 0 4px; font-size: 11px; color: var(--text-dim); }
.accel-sources label { display: inline-flex; align-items: center; gap: 5px; }
.accel-filters { margin: 12px 0 16px; }
.accel-filters label { display: grid; gap: 4px; font-size: 11px; color: var(--text-dim); }
</style>
