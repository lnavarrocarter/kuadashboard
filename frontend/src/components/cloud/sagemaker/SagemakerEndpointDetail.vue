<template>
  <div class="sm-endpoint" data-test="sagemaker-endpoint-detail">
    <dl>
      <div><dt>{{ t('sagemaker.config') }}</dt><dd>{{ orUnknown(endpoint.configName) }}</dd></div>
      <div><dt>{{ t('sagemaker.dataCapture') }}</dt><dd>{{ flagText(endpoint.dataCapture, endpoint) }}</dd></div>
      <div><dt>{{ t('sagemaker.async') }}</dt><dd>{{ flagText(endpoint.asyncInference, endpoint) }}</dd></div>
      <div><dt>{{ t('sagemaker.kms') }}</dt><dd>{{ kmsText }}</dd></div>
    </dl>

    <p v-if="!variants.length" class="text-dim">{{ t('sagemaker.variantsUnknown') }}</p>
    <table v-else class="cloud-table" :aria-label="t('sagemaker.variantsOf', { name: endpoint.name })">
      <thead><tr>
        <th scope="col">{{ t('sagemaker.variant') }}</th>
        <th scope="col">{{ t('sagemaker.model') }}</th>
        <th scope="col">{{ t('sagemaker.capacity') }}</th>
        <th scope="col">{{ t('sagemaker.autoscaling') }}</th>
      </tr></thead>
      <tbody>
        <tr v-for="variant in variants" :key="`${variant.shadow}-${variant.name}`" data-test="sagemaker-variant">
          <td>{{ variant.name }}<span v-if="variant.shadow" class="text-dim"> · {{ t('sagemaker.shadow') }}</span></td>
          <td class="text-dim">{{ variant.modelName || '—' }}</td>
          <td class="text-dim">{{ capacityText(variant) }}</td>
          <td class="text-dim">
            <div>{{ scalingText(variant.scaling) }}</div>
            <div v-for="target in variant.scaling.targets" :key="`${target.resourceId}-${target.dimension}`">
              {{ policiesText(target) }}<template v-if="isSuspended(target)"> · {{ t('sagemaker.suspended') }}</template>
            </div>
            <div v-if="variant.managedScaling">
              {{ t('sagemaker.managedScaling', { status: orUnknown(variant.managedScaling.status), min: orUnknown(variant.managedScaling.min), max: orUnknown(variant.managedScaling.max) }) }}
            </div>
          </td>
        </tr>
      </tbody>
    </table>

    <!-- CloudWatch is not read here: the application's own collection does it, once it is on. -->
    <section v-if="canAdd" class="sm-apm" data-test="sagemaker-apm">
      <p v-if="!estimate.metricsPerCollection" class="text-dim">{{ t('sagemaker.apm.unknown') }}</p>
      <template v-else>
        <p>{{ t('sagemaker.apm.explain') }}</p>
        <p data-test="sagemaker-apm-cost">
          {{ t('apm.cloudWatchMonthlyEstimate', {
            metrics: formatNumber(estimate.metricsPerCollection),
            requests: formatNumber(estimate.requestsPerMonth),
            usd: formatNumber(estimate.monthlyUsd, { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
          }) }}
          {{ t('sagemaker.apm.price') }}
        </p>
        <label><input v-model="accepted" type="checkbox" data-test="sagemaker-apm-consent" /> {{ t('kuapps.collectionCostConsent') }}</label>
        <button type="button" class="btn sm" data-test="sagemaker-apm-add" :disabled="!accepted || adding" @click="add">
          {{ t('sagemaker.apm.add') }}
        </button>
      </template>
    </section>
  </div>
</template>

<script setup>
import { computed, ref, watch } from 'vue'
import { formatNumber, useI18n } from '../../../composables/useI18n'
import { estimateCloudWatchMonthlyCost, sagemakerEndpointResource } from '../apm/metricCatalog'
import { useSagemakerText } from './useSagemakerText'
import { scalingOf } from './inventory'

const props = defineProps({
  endpoint: { type: Object, required: true },
  data: { type: Object, required: true },
  // Opened from a KUA Application: the endpoint can join it, read with this profile and region.
  applicationId: { type: String, default: '' },
  profileId: { type: String, default: '' },
  region: { type: String, default: '' },
  adding: { type: Boolean, default: false },
})
const emit = defineEmits(['add-to-application'])
const { t } = useI18n()

const canAdd = computed(() => !!(props.applicationId && props.profileId && props.region && props.endpoint.arn))
const resource = computed(() => sagemakerEndpointResource(props.endpoint))
const estimate = computed(() => estimateCloudWatchMonthlyCost([resource.value]))
// The consent is for this application, account, region, endpoint and variants: any other asks
// again, even at the same cost. Reading the same inventory again keeps it.
const consentScope = computed(() => JSON.stringify([
  props.applicationId, props.profileId, props.region, resource.value.arn, resource.value.metadata,
]))
// What was accepted, as the server checks it before it stores the variants.
function add() {
  if (!accepted.value) return
  emit('add-to-application', {
    endpoint: props.endpoint,
    consent: {
      applicationId: props.applicationId, arn: resource.value.arn, region: props.region,
      variants: resource.value.metadata.variants, metricsPerCollection: estimate.value.metricsPerCollection,
    },
  })
}
const accepted = ref(false)
watch(consentScope, () => { accepted.value = false }, { flush: 'sync' })

const { flagText, orUnknown, scalingText } = useSagemakerText()

const variants = computed(() => [
  ...(props.endpoint.variants || []).map(variant => ({ ...variant, shadow: false })),
  ...(props.endpoint.shadowVariants || []).map(variant => ({ ...variant, shadow: true })),
].map(variant => ({
  ...variant,
  scaling: scalingOf(props.data, target => target.endpointName === props.endpoint.name && target.variantName === variant.name),
})))

// Without the configuration, a missing key does not mean there is none.
const kmsText = computed(() => props.endpoint.kmsKeyId || t(props.endpoint.detail === 'loaded' ? 'sagemaker.kmsNone' : 'sagemaker.unknown'))

function capacityText(variant) {
  if (variant.serverless) {
    const { memoryMb, maxConcurrency, provisionedConcurrency } = variant.serverless
    const text = t('sagemaker.serverlessCapacity', { memory: orUnknown(memoryMb), max: orUnknown(maxConcurrency) })
    return provisionedConcurrency == null ? text : `${text} · ${t('sagemaker.provisioned', { n: provisionedConcurrency })}`
  }
  const count = t('sagemaker.currentOfDesired', { current: orUnknown(variant.currentCount), desired: orUnknown(variant.desiredCount) })
  return `${variant.instanceType || t('sagemaker.unknownType')} · ${count}`
}

function policiesText(target) {
  if (!target.policies) return t('sagemaker.policiesUnknown')
  if (!target.policies.length) return t('sagemaker.policiesNone')
  return target.policies.map(policy => [policy.name, policy.metric, policy.targetValue].filter(value => value != null).join(' · ')).join('; ')
}

const isSuspended = target => Object.values(target.suspended || {}).some(Boolean)
</script>

<style scoped>
.sm-endpoint { padding: 6px 0; }
.sm-apm { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; margin-top: 10px; font-size: 12px; }
.sm-apm p { margin: 0; }
.sm-endpoint dl { display: flex; flex-wrap: wrap; gap: 6px 24px; margin: 0 0 10px; font-size: 12px; }
.sm-endpoint dt { color: var(--text-dim); font-size: 11px; }
.sm-endpoint dd { margin: 0; overflow-wrap: anywhere; }
</style>
