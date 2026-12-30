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
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { useI18n } from '../../../composables/useI18n'
import { useSagemakerText } from './useSagemakerText'
import { scalingOf } from './inventory'

const props = defineProps({
  endpoint: { type: Object, required: true },
  data: { type: Object, required: true },
})
const { t } = useI18n()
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
.sm-endpoint dl { display: flex; flex-wrap: wrap; gap: 6px 24px; margin: 0 0 10px; font-size: 12px; }
.sm-endpoint dt { color: var(--text-dim); font-size: 11px; }
.sm-endpoint dd { margin: 0; overflow-wrap: anywhere; }
</style>
