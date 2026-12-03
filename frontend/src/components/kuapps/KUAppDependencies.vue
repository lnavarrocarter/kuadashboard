<template>
  <section class="kdp" data-test="dependencies">
    <header class="kdp-heading">
      <span><strong>{{ t('kuapps.dependencies.title') }}</strong><small>{{ t('kuapps.dependencies.hint') }}</small></span>
      <button class="btn sm" :disabled="loading" data-test="dependencies-reload" @click="load">{{ t('kuapps.dependencies.reload') }}</button>
    </header>

    <!-- Which host agents' traces count for this application: another team's agents never do. -->
    <fieldset class="kdp-agents" data-test="dependencies-agents">
      <legend>{{ t('kuapps.dependencies.agents') }}</legend>
      <small>{{ t('kuapps.dependencies.agentsHint') }}</small>
      <p v-if="!agents.length" class="kdp-note">{{ t('kuapps.dependencies.noAgents') }}</p>
      <label v-for="agent in agents" :key="agent.id" class="kdp-agent">
        <input type="checkbox" :value="agent.id" v-model="selectedAgents" :disabled="busy" :data-test="`dependencies-agent-${agent.name}`" />
        <span>{{ agent.name }}</span>
      </label>
      <button v-if="agents.length" class="btn sm" :disabled="busy || !agentsChanged" data-test="dependencies-agents-save" @click="saveAgents">{{ t('kuapps.dependencies.saveAgents') }}</button>
    </fieldset>

    <p v-if="loading && !map" class="kdp-note">{{ t('common.loading') }}</p>
    <p v-if="error" class="kdp-warn" role="alert">{{ error }}</p>
    <p v-if="map && !map.projectIds.length" class="kdp-note">{{ t('kuapps.dependencies.noViews') }}</p>
    <p v-else-if="map && !map.relationships.length" class="kdp-note">{{ t('kuapps.dependencies.empty') }}</p>
    <p v-if="map?.refreshed?.pending" class="kdp-note">{{ t('kuapps.dependencies.pending') }}</p>

    <div v-if="map?.relationships.length" class="kdp-filters" role="group" :aria-label="t('kuapps.dependencies.filter')">
      <button v-for="item in filters" :key="item" :class="['btn', 'sm', { active: filter === item }]" :aria-pressed="filter === item" @click="filter = item">
        {{ t(`kuapps.dependencies.filters.${item}`) }} <b>{{ count(item) }}</b>
      </button>
    </div>

    <article v-for="item in visible" :key="item.key" class="kdp-item" :data-test="`dependency-${item.sourceName}-${item.targetName}`">
      <header class="kdp-item-head">
        <span class="kdp-name">
          <strong>{{ item.sourceName }} → {{ targetLabel(item) }}</strong>
          <small>
            {{ relation(item.relationType) }}
            <template v-if="item.viaNames?.length"> · {{ t('kuapps.dependencies.via', { nodes: item.viaNames.join(', ') }) }}</template>
            <template v-if="item.observedRelationType && item.observedRelationType !== item.relationType"> · {{ t('kuapps.dependencies.correctedFrom', { type: relation(item.observedRelationType) }) }}</template>
          </small>
        </span>
        <span :class="['kdp-chip', item.state]" :data-test="`dependency-state-${item.state}`">{{ t(`kuapps.dependencies.state.${item.state}`) }}</span>
      </header>

      <dl class="kdp-facts">
        <div><dt>{{ t('kuapps.dependencies.origin') }}</dt><dd>{{ t(`kuapps.dependencies.originLabel.${item.origin}`) }}</dd></div>
        <div><dt>{{ t('kuapps.dependencies.confidence') }}</dt><dd>{{ percent(item.confidence) }}</dd></div>
        <template v-if="item.observed">
          <div><dt>{{ t('kuapps.dependencies.firstSeen') }}</dt><dd>{{ when(item.firstSeen) }}</dd></div>
          <div><dt>{{ t('kuapps.dependencies.lastSeen') }}</dt><dd>{{ when(item.lastSeen) }} <small v-if="item.freshness?.stale">({{ t('kuapps.dependencies.stale') }})</small></dd></div>
          <div><dt>{{ t('kuapps.dependencies.observations') }}</dt><dd>{{ t('kuapps.dependencies.observationCount', { traces: item.observations, errors: item.errors }) }}</dd></div>
        </template>
        <div v-else><dt>{{ t('kuapps.dependencies.evidence') }}</dt><dd>{{ item.evidence.length ? item.evidence.join(', ') : '—' }}</dd></div>
      </dl>

      <p v-for="conflict in item.conflicts || []" :key="conflict" class="kdp-warn" :data-test="`dependency-conflict-${conflict}`">{{ t(`kuapps.dependencies.conflict.${conflict}`) }}</p>

      <details v-if="item.factors?.length" class="kdp-why">
        <summary>{{ t('kuapps.dependencies.why') }}</summary>
        <ul>
          <li v-for="factor in item.factors" :key="factor.factor">
            <span>{{ t(`kuapps.dependencies.factor.${factor.factor}`, { count: factor.count, days: factor.days, nodes: (factor.nodeIds || []).join(', ') }) }}</span>
            <code>{{ effect(factor.effect) }}</code>
          </li>
        </ul>
        <p v-if="item.samples?.length" class="kdp-note">{{ t('kuapps.dependencies.samples') }} <code v-for="sample in item.samples" :key="sample.traceId">{{ sample.traceId }}</code></p>
      </details>

      <div class="kdp-actions">
        <button v-if="item.state !== 'confirmed'" class="btn sm" :disabled="busy" :data-test="`dependency-confirm-${item.sourceName}-${item.targetName}`" @click="decide(item, 'confirmed')">{{ t('kuapps.dependencies.confirm') }}</button>
        <button v-if="item.state !== 'dismissed'" class="btn sm" :disabled="busy" :data-test="`dependency-dismiss-${item.sourceName}-${item.targetName}`" @click="decide(item, 'dismissed')">{{ t('kuapps.dependencies.dismiss') }}</button>
        <label v-if="item.observed" class="kdp-correct">
          <span>{{ t('kuapps.dependencies.correct') }}</span>
          <select :disabled="busy" :value="''" :data-test="`dependency-correct-${item.sourceName}-${item.targetName}`" @change="event => correct(item, event.target.value)">
            <option value="" disabled>—</option>
            <option v-for="type in relationTypes.filter(type => type !== item.relationType)" :key="type" :value="type">{{ relation(type) }}</option>
          </select>
        </label>
        <button v-if="item.decision" class="btn sm" :disabled="busy" :data-test="`dependency-undo-${item.sourceName}-${item.targetName}`" @click="decide(item, null)">{{ t('kuapps.dependencies.undo') }}</button>
      </div>
    </article>
  </section>
</template>

<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { api } from '../../composables/useApi'
import { isAborted, taskCoordinatorFor } from '../../lib/taskCoordinator'
import { useI18n } from '../../composables/useI18n'
import { useToast } from '../../composables/useToast'
import { settings } from '../../composables/useSettings'

// KUApps → Dependencies (#379): what the traces of the application's host agents show between
// its Architecture nodes, next to inventory and inferences. Decisions never change the evidence.
const props = defineProps({ applicationId: { type: String, required: true } })
const { t } = useI18n()
const { toast } = useToast()
const map = ref(null)
const agents = ref([])
const selectedAgents = ref([])
const loading = ref(false)
const busy = ref(false)
const error = ref('')
const filter = ref('all')
const filters = ['all', 'observed', 'review', 'inventory']
const relationTypes = ['calls', 'queries', 'sends_async']
const base = () => `/api/kua-apps/applications/${encodeURIComponent(props.applicationId)}/dependencies`
const when = iso => (iso ? new Date(iso).toLocaleString(settings.lang === 'es' ? 'es' : 'en-US', { dateStyle: 'short', timeStyle: 'short' }) : '')
// Architecture edges keep their own relation types; unknown ones read as words.
const relation = type => {
  const key = `kuapps.dependencies.relation.${type}`
  const label = t(key)
  return label === key ? String(type || '').replace(/_/g, ' ') : label
}
// A database its host agent names inside a VM (#463), otherwise the node.
const ENGINES = { postgresql: 'PostgreSQL', mysql: 'MySQL' }
const targetLabel = item => (item.hostedDatabase?.unidentified
  ? t('kuapps.dependencies.onVmUnidentified', { engine: ENGINES[item.hostedDatabase.engine] || item.hostedDatabase.engine || t('kuapps.dependencies.database'), node: item.targetName })
  : item.hostedDatabase
  ? t('kuapps.dependencies.hostedOn', { engine: ENGINES[item.hostedDatabase.engine] || item.hostedDatabase.engine, port: item.hostedDatabase.port, instance: item.hostedDatabase.instance, node: item.targetName })
  : item.targetName)
const percent = value => `${Math.round((Number(value) || 0) * 100)}%`
const effect = value => (typeof value === 'number' ? `${value >= 0 ? '+' : ''}${Math.round(value * 100)}` : '÷2')

const matches = (item, name) => name === 'all'
  || (name === 'observed' && item.observed)
  || (name === 'review' && (['candidate', 'stale'].includes(item.state) || item.conflicts?.length || item.state === 'inferred'))
  || (name === 'inventory' && !item.observed)
const count = name => (map.value?.relationships || []).filter(item => matches(item, name)).length
const visible = computed(() => (map.value?.relationships || []).filter(item => matches(item, filter.value)))
const agentsChanged = computed(() => [...selectedAgents.value].sort().join() !== [...(map.value?.agentIds || [])].sort().join())

async function load() {
  const applicationId = props.applicationId
  loading.value = true
  error.value = ''
  try {
    const [result, overview] = await Promise.all([
      taskCoordinatorFor(applicationId).read('kuapps.dependencies', ({ signal, task }) =>
        api('GET', base(), undefined, { signal, headers: { 'X-KUA-Task': task } })),
      api('GET', '/api/observability/otlp/agents').catch(() => []),
    ])
    if (applicationId !== props.applicationId) return
    map.value = result
    agents.value = (Array.isArray(overview) ? overview : []).filter(agent => agent.status === 'active' && agent.capabilities?.includes('traces'))
    selectedAgents.value = [...(result.agentIds || [])]
  } catch (err) {
    if (!isAborted(err)) error.value = err.message
  } finally {
    loading.value = false
  }
}

async function run(key, action, message) {
  busy.value = true
  try {
    await taskCoordinatorFor(props.applicationId).write(key, ({ task }) => action({ 'X-KUA-Task': task }))
    toast(message, 'success')
  } catch (err) {
    toast(err.message, 'error')
  } finally {
    busy.value = false
  }
}

const saveAgents = () => run('dependency-agents.bind',
  headers => api('PUT', `${base()}/agents`, { agentIds: selectedAgents.value }, { headers }), t('kuapps.dependencies.agentsSaved'))
const decide = (item, decision, relationType) => run('dependency.decide',
  headers => api('POST', `${base()}/${item.key}/decision`, { decision, ...(relationType ? { relationType } : {}) }, { headers }),
  t(`kuapps.dependencies.decided.${decision || 'cleared'}`, { name: `${item.sourceName} → ${item.targetName}` }))
const correct = (item, relationType) => (relationType ? decide(item, 'corrected', relationType) : null)

let subscription = () => {}
watch(() => props.applicationId, applicationId => {
  subscription()
  subscription = taskCoordinatorFor(applicationId).subscribe(parts => (parts.has('kuapps.dependencies') ? load() : null))
  load()
}, { immediate: true })
onBeforeUnmount(() => subscription())
defineExpose({ reload: load })
</script>

<style scoped>
.kdp { display: grid; gap: 10px; }
.kdp-heading { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
.kdp-heading > span { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.kdp-heading strong { font-size: 13px; }
.kdp-heading small, .kdp-note, .kdp-name small, .kdp-agents small, .kdp-facts dt { color: var(--text-dim); font-size: 12px; line-height: 1.5; }
.kdp-note, .kdp-warn { margin: 0; }
.kdp-warn { color: var(--yellow); font-size: 12px; }
.kdp-agents { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; margin: 0; padding: 10px; border: 1px solid var(--border); border-radius: 6px; }
.kdp-agents legend { padding: 0 4px; font-size: 12px; font-weight: 600; }
.kdp-agents > small { flex-basis: 100%; }
.kdp-agent { display: inline-flex; align-items: center; gap: 6px; font-size: 13px; }
.kdp-filters { display: flex; flex-wrap: wrap; gap: 6px; }
.kdp-filters .active { border-color: var(--accent); color: var(--accent); }
.kdp-item { display: grid; gap: 8px; padding: 10px; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); }
.kdp-item-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.kdp-name { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.kdp-name strong { font-size: 13px; overflow-wrap: anywhere; }
.kdp-chip { padding: 1px 7px; border: 1px solid currentColor; border-radius: 10px; font-size: 12px; white-space: nowrap; color: var(--text-dim); }
.kdp-chip.confirmed, .kdp-chip.observed { color: var(--green); }
.kdp-chip.candidate, .kdp-chip.stale, .kdp-chip.inferred { color: var(--yellow); }
.kdp-chip.declared { color: var(--accent); }
.kdp-facts { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 6px 12px; margin: 0; }
.kdp-facts div { display: flex; flex-direction: column; gap: 1px; min-width: 0; }
.kdp-facts dd { margin: 0; font-size: 13px; overflow-wrap: anywhere; }
.kdp-why summary { cursor: pointer; font-size: 12px; color: var(--text-dim); }
.kdp-why ul { list-style: none; margin: 6px 0; padding: 0; display: grid; gap: 4px; }
.kdp-why li { display: flex; justify-content: space-between; gap: 10px; font-size: 12px; }
.kdp-why code { font-size: 11px; margin-left: 4px; overflow-wrap: anywhere; }
.kdp-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.kdp-correct { display: inline-flex; align-items: center; gap: 6px; font-size: 12px; color: var(--text-dim); }
</style>
