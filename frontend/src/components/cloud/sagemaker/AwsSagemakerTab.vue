<template>
  <div data-test="aws-sagemaker">
    <p class="sm-hint">{{ t('sagemaker.hint') }}</p>
    <div v-if="awsStore.loading && !data" class="empty-row" role="status">{{ t('state.loading') }}</div>

    <template v-if="data">
      <p class="sm-now" data-test="sagemaker-in-service">
        {{ t('sagemaker.inService', { endpoints: countText('endpoints'), notebooks: countText('notebooks'), apps: countText('apps') }) }}
      </p>
      <p class="sm-hint" data-test="sagemaker-cost">
        {{ t('sagemaker.cost') }}
        <a href="https://aws.amazon.com/sagemaker/ai/pricing/" target="_blank" rel="noopener noreferrer">{{ t('sagemaker.priceList') }}</a>
      </p>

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
          :rows="sectionRows(data, source, search)" :total="total(source)" :columns="COLUMNS[source]"
          :issues="issuesOf(data, source)" :truncated="isTruncated(source)" @request-access="openAccess"
        >
          <template #detail="{ row }"><SagemakerEndpointDetail :endpoint="row" :data="data" /></template>
        </SagemakerSection>
        <SagemakerSection
          v-else :source="source" :title="t(`sagemaker.source.${source}`)"
          :rows="sectionRows(data, source, search)" :total="total(source)" :columns="COLUMNS[source]"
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

const props = defineProps({ search: { type: String, default: '' } })
const awsStore = useAwsStore()
const { t } = useI18n()
const { dateText, flagText, instancesText, orUnknown, scalingText } = useSagemakerText()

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
</script>

<style scoped>
.sm-hint { margin: 0 0 8px; font-size: 11px; color: var(--text-dim); }
.sm-hint a { color: var(--accent); }
.sm-now { margin: 0 0 4px; font-size: 13px; }
.sm-groups { display: flex; flex-wrap: wrap; gap: 6px; margin: 12px 0 16px; }
</style>
