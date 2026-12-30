<template>
  <div data-test="aws-sagemaker">
    <p class="sm-hint">{{ t('sagemaker.hint') }}</p>
    <div v-if="awsStore.loading && !data" class="empty-row" role="status">{{ t('state.loading') }}</div>

    <template v-if="data">
      <p class="sm-now" data-test="sagemaker-in-service">
        {{ t('sagemaker.inService', { endpoints: countText('endpoints'), notebooks: countText('notebooks'), apps: countText('apps') }) }}
      </p>
      <div data-test="sagemaker-cost" role="status">
        <template v-if="estimate">
          <p class="sm-now" data-test="sagemaker-cost-total">{{ totalText }}</p>
          <p class="sm-hint">
            {{ t('sagemaker.costScope') }}
            {{ t('sagemaker.costSource', { region: prices.region, date: prices.publishedAt ? dateText(prices.publishedAt) : t('sagemaker.unknown') }) }}
            <a href="https://aws.amazon.com/sagemaker/ai/pricing/" target="_blank" rel="noopener noreferrer">{{ t('sagemaker.priceList') }}</a>
          </p>
        </template>
        <p v-else class="sm-hint">
          {{ t('sagemaker.cost') }}
          <a href="https://aws.amazon.com/sagemaker/ai/pricing/" target="_blank" rel="noopener noreferrer">{{ t('sagemaker.priceList') }}</a>
        </p>
        <p v-if="!estimate && awsStore.sagemakerPricesError" class="sm-hint status-err" data-test="sagemaker-prices-error">
          {{ t('sagemaker.pricesFailed', { message: awsStore.sagemakerPricesError }) }}
        </p>
      </div>
      <button
        v-if="!estimate" type="button" class="btn sm" data-test="sagemaker-prices" :disabled="awsStore.sagemakerPricesLoading || !data.region"
        @click="awsStore.fetchSagemakerPrices(data.region)"
      >{{ t(awsStore.sagemakerPricesLoading ? 'sagemaker.pricesLoading' : 'sagemaker.pricesGet') }}</button>

      <div class="sm-groups" role="group" :aria-label="t('sagemaker.groups')">
        <button
          v-for="group in groups" :key="group.id" type="button" class="btn sm" :class="{ primary: activeGroup === group.id }"
          :aria-pressed="activeGroup === group.id" :data-test="`sagemaker-group-${group.id}`" @click="activeGroup = group.id"
        >
          {{ t(`sagemaker.group.${group.id}`) }} ({{ group.count }})<template v-if="group.issues"> · {{ t('sagemaker.incomplete') }}</template>
        </button>
      </div>

      <template v-for="source in activeSources" :key="source">
        <SagemakerSection
          v-if="source === 'endpoints'" :source="source" :title="t(`sagemaker.source.${source}`)"
          :rows="sectionRows(data, source, search)" :total="total(source)" :columns="columnsOf(source)"
          :issues="issuesOf(data, source)" :truncated="isTruncated(source)" @request-access="openAccess"
        >
          <template #detail="{ row }">
            <SagemakerEndpointDetail
              :endpoint="row" :data="data" :adding="!!addingResourceId"
              :application-id="applicationId" :profile-id="profileId" :region="data.region || ''"
              @add-to-application="emit('add-to-application', $event)"
            />
          </template>
        </SagemakerSection>
        <SagemakerSection
          v-else :source="source" :title="t(`sagemaker.source.${source}`)"
          :rows="sectionRows(data, source, search)" :total="total(source)" :columns="columnsOf(source)"
          :issues="issuesOf(data, source)" :truncated="isTruncated(source)" @request-access="openAccess"
        />
      </template>
    </template>

    <AwsAccessRequestModal
      :show="!!accessIssue"
      :access="accessIssue?.access || null"
      :message="accessIssue?.error?.message || ''"
      :identity="awsStore.overview?.identity || null"
      @close="accessIssue = null"
    />
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { useAwsStore } from '../../../stores/useAwsStore'
import { useI18n } from '../../../composables/useI18n'
import AwsAccessRequestModal from '../AwsAccessRequestModal.vue'
import SagemakerSection from './SagemakerSection.vue'
import SagemakerEndpointDetail from './SagemakerEndpointDetail.vue'
import { useSagemakerText } from './useSagemakerText'
import { GROUPS, inServiceCount, issuesOf, scalingOf, sectionRows, statusClass } from './inventory'
import { PRICED_SOURCES, estimateCost } from './pricing'

const props = defineProps({
  search: { type: String, default: '' },
  // The KUA Application this view was opened from, if any, and the profile that reads it.
  applicationId: { type: String, default: '' },
  profileId: { type: String, default: '' },
  addingResourceId: { type: String, default: '' },
})
const emit = defineEmits(['add-to-application'])
const awsStore = useAwsStore()
const { t } = useI18n()
const { costText, dateText, flagText, instancesText, orUnknown, scalingText, usdText } = useSagemakerText()

const data = computed(() => awsStore.sagemaker)
const activeGroup = ref('inference')
const accessIssue = ref(null)
watch(() => awsStore.activeProfileId, () => { accessIssue.value = null })

const groups = computed(() => GROUPS.map(group => ({
  ...group,
  count: group.sources.reduce((sum, source) => sum + (sectionRows(data.value, source, props.search)?.length || 0), 0),
  issues: group.sources.some(source => issuesOf(data.value, source).length),
})))
const activeSources = computed(() => GROUPS.find(group => group.id === activeGroup.value).sources)

const total = source => data.value?.resources?.[source]?.length || 0
const isTruncated = source => !!data.value?.truncated?.includes(source)
const countText = source => inServiceCount(data.value, source) ?? '?'
function openAccess(issue) { accessIssue.value = issue }

// ─── Cost ────────────────────────────────────────────────────────────────────

// Prices are read only when asked for, and count only for the region they are from.
const prices = computed(() => {
  const read = awsStore.sagemakerPrices
  return read && read.region === data.value?.region ? read : null
})
const estimate = computed(() => (prices.value ? estimateCost(data.value, prices.value.rates) : null))
const totalText = computed(() => {
  const { usd, known, incomplete } = estimate.value
  if (!incomplete) return t('sagemaker.costTotal', { usd: usdText(usd) })
  return known ? t('sagemaker.costIncomplete', { usd: usdText(usd) }) : t('sagemaker.costUnknown')
})

// ─── Columns ─────────────────────────────────────────────────────────────────

const dim = () => 'text-dim'
const plain = (key, label) => ({ key, label, cls: dim, text: row => row[key] ?? '—' })
const date = (key, label, hint) => ({ key, label, hint, cls: dim, text: row => dateText(row[key]), sort: row => Date.parse(row[key]) || 0 })
const flag = (key, label) => ({ key, label, cls: dim, text: row => flagText(row[key], row) })
const NAME = { key: 'name', label: 'th.name', text: row => row.name || '—' }
const STATUS = { key: 'status', label: 'th.status', cls: row => statusClass(row.status), text: row => orUnknown(row.status) }
const INSTANCES = { key: 'instances', label: 'sagemaker.instances', cls: dim, text: instancesText }
const CREATED = date('createdAt', 'th.created')
// For what is billed while it is on: this date is not since when it has been on.
const CREATED_NOT_STARTED = date('createdAt', 'th.created', 'sagemaker.createdHint')
const JOB = [NAME, STATUS, INSTANCES, CREATED, date('endedAt', 'sagemaker.ended')]

const COLUMNS = {
  endpoints: [
    NAME, STATUS, INSTANCES,
    { key: 'scaling', label: 'sagemaker.autoscaling', cls: dim, text: row => scalingText(scalingOf(data.value, target => target.endpointName === row.name)) },
    flag('dataCapture', 'sagemaker.dataCapture'), CREATED_NOT_STARTED, date('updatedAt', 'th.updated'),
  ],
  inferenceComponents: [
    NAME, STATUS, plain('endpointName', 'sagemaker.endpoint'), plain('modelName', 'sagemaker.model'),
    {
      key: 'copies', label: 'sagemaker.copies', hint: 'sagemaker.copiesHint', cls: dim,
      text: row => t('sagemaker.currentOfDesired', { current: orUnknown(row.currentCopies), desired: orUnknown(row.desiredCopies) }),
    },
    { key: 'acceleratorsPerCopy', label: 'sagemaker.accelerators', hint: 'sagemaker.acceleratorsHint', cls: dim, text: row => orUnknown(row.acceleratorsPerCopy) },
    { key: 'scaling', label: 'sagemaker.autoscaling', cls: dim, text: row => scalingText(scalingOf(data.value, target => target.inferenceComponentName === row.name)) },
    CREATED,
  ],
  notebooks: [
    NAME, STATUS, INSTANCES, flag('directInternetAccess', 'sagemaker.internet'), flag('rootAccess', 'sagemaker.root'),
    CREATED_NOT_STARTED, date('updatedAt', 'sagemaker.lastChange', 'sagemaker.lastChangeHint'),
  ],
  apps: [
    NAME, plain('type', 'th.type'), { key: 'owner', label: 'sagemaker.spaceOrUser', cls: dim, text: row => row.space || row.userProfile || '—' },
    STATUS, INSTANCES, CREATED_NOT_STARTED, date('lastUserActivityAt', 'sagemaker.lastActivity', 'sagemaker.lastActivityHint'),
  ],
  spaces: [
    NAME, plain('domainId', 'sagemaker.domain'), STATUS, plain('appType', 'th.type'), plain('owner', 'sagemaker.owner'),
    { key: 'volumeGb', label: 'sagemaker.volume', cls: dim, text: row => (row.volumeGb == null ? '—' : `${row.volumeGb} GB`) }, CREATED,
  ],
  domains: [
    NAME, plain('id', 'sagemaker.domain'), STATUS, plain('authMode', 'sagemaker.auth'), plain('networkAccess', 'sagemaker.network'),
    plain('vpcId', 'sagemaker.vpc'), CREATED,
  ],
  trainingJobs: [...JOB, flag('spot', 'sagemaker.spot')],
  processingJobs: JOB,
  transformJobs: JOB,
  models: [NAME, CREATED],
  modelPackages: [
    { key: 'name', label: 'th.name', text: row => row.name || row.group || '—' }, plain('version', 'th.version'), STATUS,
    { key: 'approval', label: 'sagemaker.approval', cls: row => statusClass(row.approval), text: row => row.approval || '—' }, CREATED,
  ],
}

const costOf = row => estimate.value?.rows.get(row)
const COST = {
  key: 'costPerHour', label: 'sagemaker.costPerHour', hint: 'sagemaker.costHint', cls: dim,
  text: row => costText(costOf(row)), sort: row => (costOf(row)?.known ? costOf(row).usd : -1),
}

/** The cost goes after the instances, once there are prices. */
function columnsOf(source) {
  if (!estimate.value || !PRICED_SOURCES.includes(source)) return COLUMNS[source]
  return COLUMNS[source].flatMap(column => (column === INSTANCES ? [column, COST] : [column]))
}
</script>

<style scoped>
.sm-hint { margin: 0 0 8px; font-size: 11px; color: var(--text-dim); }
.sm-hint a { color: var(--accent); }
.sm-now { margin: 0 0 4px; font-size: 13px; }
.sm-groups { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 16px; }
</style>
