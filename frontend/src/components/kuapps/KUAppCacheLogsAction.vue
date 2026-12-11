<template>
  <div class="cache-logs-action" data-test="cache-logs-action">
    <button v-if="!estimate" class="btn sm" :disabled="busy" data-test="cache-logs-estimate" @click="loadEstimate">
      <i data-lucide="database"></i> {{ t('kuapps.cacheLogs.action') }}
    </button>
    <template v-else>
      <p class="cache-logs-summary">{{ summary }}</p>
      <div class="cache-logs-buttons">
        <button class="btn sm primary" :disabled="busy || estimate.budget?.full || !(estimate.groups || estimate.toResolve)" data-test="cache-logs-confirm" @click="start">
          {{ t('kuapps.cacheLogs.confirm') }}
        </button>
        <button class="btn sm" :disabled="busy" @click="estimate = null">{{ t('action.cancel') }}</button>
      </div>
    </template>
    <small v-if="error" class="alert-error">{{ error }}</small>
  </div>
</template>

<script setup>
// Caches the logs of an application's resources from where the "logs not cached" finding is
// shown (#358): the estimate and its cost first, nothing starts until the user confirms.
import { computed, ref } from 'vue'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { useToast } from '../../composables/useToast'

const props = defineProps({
  applicationId: { type: String, required: true },
  resourceIds: { type: Array, default: () => [] },
})
const emit = defineEmits(['started'])
const { t } = useI18n()
const { apiFetch } = useApi()
const { toast } = useToast()
const estimate = ref(null)
const busy = ref(false)
const error = ref('')

const endpoint = path => `/api/kua-apps/applications/${encodeURIComponent(props.applicationId)}/logs/${path}`
const request = () => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ resourceIds: props.resourceIds }) })

const summary = computed(() => {
  const value = estimate.value
  if (!value) return ''
  if (value.budget?.full) return t('kuapps.find.cacheLogsBudget')
  if (!value.groups && !value.toResolve) return t('kuapps.find.cacheLogsNone')
  const refresh = value.refreshMinutes ? t('kuapps.find.cacheLogsRefresh', { minutes: value.refreshMinutes }) : t('kuapps.find.cacheLogsOnce')
  const cost = value.cost?.transferUsdPerGb ? t('kuapps.find.cacheLogsCostAws') : t('kuapps.find.cacheLogsCostFree')
  const resolve = value.toResolve ? ` ${t('kuapps.find.cacheLogsResolve', { count: value.toResolve })}` : ''
  return `${t('kuapps.find.cacheLogsSummary', { count: value.groups, hours: value.firstLoadHours, refresh, cost })}${resolve}`
})

async function loadEstimate() {
  busy.value = true
  error.value = ''
  try {
    estimate.value = await apiFetch(endpoint('estimate'), request())
  } catch (requestError) {
    error.value = requestError.message
  } finally { busy.value = false }
}

async function start() {
  busy.value = true
  error.value = ''
  try {
    const result = await apiFetch(endpoint('cache'), request())
    if (result.status === 'budget') toast(t('kuapps.find.cacheLogsBudget'), 'warn')
    else toast(t('kuapps.find.cacheLogsStarted', { count: (result.groups || 0) + (result.toResolve || 0) }), 'success')
    estimate.value = null
    emit('started', result)
  } catch (requestError) {
    error.value = requestError.message
  } finally { busy.value = false }
}
</script>

<style scoped>
.cache-logs-action { display: flex; flex-direction: column; gap: 6px; margin-top: 6px; }
.cache-logs-summary { margin: 0; font-size: 11px; color: var(--text-dim); }
.cache-logs-buttons { display: flex; gap: 6px; }
</style>
