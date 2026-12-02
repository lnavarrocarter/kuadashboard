<template>
  <section class="agents-view" data-test="agents-view">
    <header class="agents-head">
      <div>
        <h2>{{ t('agents.title') }}</h2>
        <p>{{ t('agents.hint') }}</p>
      </div>
      <button class="btn sm" :disabled="loading" data-test="agents-refresh" @click="load">
        <i data-lucide="refresh-cw"></i> {{ t('agents.refresh') }}
      </button>
    </header>
    <p v-if="error" class="agents-error" role="alert">{{ error }}</p>
    <div v-if="loaded && !agents.length" class="agents-empty" data-test="agents-empty">
      <p>{{ t('agents.empty') }}</p>
      <p class="text-dim">{{ t('agents.emptyHint') }}</p>
    </div>
    <article v-for="agent in agents" :key="agent.id" class="agent-card" :class="`is-${agent.freshness}`" :data-test="`agent-${agent.id}`">
      <div class="agent-top">
        <div>
          <h3>
            <i :data-lucide="agent.hostType === 'windows' ? 'monitor' : 'server'"></i>
            {{ agent.name }}
            <small v-if="agent.version">v{{ agent.version }}</small>
          </h3>
          <p class="text-dim">
            {{ agent.hostType ? t(`agents.os.${agent.hostType}`) : t('agents.os.unknown') }} ·
            {{ t('agents.lastSeen', { age: age(agent.lastSeenAt) }) }}
          </p>
        </div>
        <span class="agent-freshness" :class="agent.freshness" data-test="agent-freshness">{{ t(`agents.freshness.${agent.freshness}`) }}</span>
      </div>

      <dl v-if="agent.host" class="agent-host">
        <dt>{{ t('agents.cpu') }}</dt>
        <dd>{{ percent(agent.host.cpuUtilization) }}</dd>
        <dt>{{ t('agents.memory') }}</dt>
        <dd>{{ agent.host.memoryUsage == null ? '—' : `${bytes(agent.host.memoryUsage)} / ${bytes(agent.host.memoryLimit)}` }}</dd>
        <dt>{{ t('agents.uptime') }}</dt>
        <dd>{{ duration(agent.host.uptimeSeconds) }}</dd>
        <dt>{{ t('agents.agentMemory') }}</dt>
        <dd>{{ agent.host.agentMemory == null ? '—' : bytes(agent.host.agentMemory) }}</dd>
        <template v-if="agent.host.bufferedBatches > 1">
          <dt>{{ t('agents.buffered') }}</dt>
          <dd class="warn" data-test="agent-buffered">{{ t('agents.bufferedValue', { count: agent.host.bufferedBatches }) }}</dd>
        </template>
        <template v-if="runtimes(agent.host)">
          <dt>{{ t('agents.runtimes') }}</dt>
          <dd data-test="agent-runtimes">{{ runtimes(agent.host) }} <span class="text-dim">· {{ t('agents.runtimesHint') }}</span></dd>
        </template>
        <template v-if="agent.host.droppedBatches > 0">
          <dt>{{ t('agents.dropped') }}</dt>
          <dd class="warn" data-test="agent-dropped">{{ t('agents.droppedValue', { count: agent.host.droppedBatches }) }}</dd>
        </template>
        <template v-if="agent.host.collectorErrors.length">
          <dt>{{ t('agents.collectorErrors') }}</dt>
          <dd class="warn" data-test="agent-collector-errors">{{ agent.host.collectorErrors.join(', ') }}</dd>
        </template>
      </dl>
      <p v-else-if="agent.status !== 'revoked'" class="text-dim" data-test="agent-no-samples">{{ t('agents.noSamples') }}</p>
      <!-- What KUA refused from this agent since it started (#375): limits and malformed data, by code. -->
      <p v-if="agent.refusals" class="warn" data-test="agent-refusals">
        {{ t('agents.refusals', { list: Object.entries(agent.refusals.codes).map(([code, count]) => `${code} × ${count}`).join(', '), when: agent.refusals.lastAt ? new Date(agent.refusals.lastAt).toLocaleString() : '' }) }}
      </p>

      <div v-if="agent.status !== 'revoked'" class="agent-integrations">
        <h4>{{ t('agents.integrations') }}</h4>
        <p v-if="!agent.integrations.length" class="text-dim" data-test="agent-no-integrations">{{ t('agents.noIntegrations') }}</p>
        <ul v-else>
          <li v-for="integration in agent.integrations" :key="integrationKey(integration)" :data-test="`integration-${integrationKey(integration)}`">
            <div class="integration-row">
              <strong>{{ t(`agents.integration.${integration.name}`) }}<template v-if="integration.instance"> · {{ integration.instance }}</template></strong>
              <span class="integration-status" :class="integration.status" data-test="integration-status">{{ t(`agents.status.${integration.status}`) }}</span>
              <span class="text-dim">{{ summary(integration) }}</span>
            </div>
            <p v-for="requirement in integration.requirements || []" :key="requirement" class="integration-action" data-test="integration-requirement">{{ requirementText(integration, requirement) }}</p>
            <p v-if="!(integration.requirements || []).length && action(integration)" class="integration-action" data-test="integration-action">{{ action(integration) }}</p>
          </li>
        </ul>
      </div>
    </article>
  </section>
</template>

<script setup>
import { nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { createIcons, icons } from 'lucide'
import { api } from '../composables/useApi'
import { useI18n } from '../composables/useI18n'
import { formatBytes } from '../lib/awsLogs'

// Agents (#376): each host agent with its freshness, host summary and, for every
// enabled integration, its coverage and the action that would fix it.
const { t } = useI18n()
const agents = ref([])
const loaded = ref(false)
const loading = ref(false)
const error = ref('')
const REFRESH_MS = 30_000
let timer = null

async function load() {
  loading.value = true
  error.value = ''
  try {
    agents.value = (await api('GET', '/api/observability/otlp/agents/overview'))?.agents || []
  } catch (e) {
    error.value = e.message
  } finally {
    loaded.value = true
    loading.value = false
    nextTick(() => createIcons({ icons }))
  }
}

const bytes = value => (value == null ? '—' : formatBytes(value))
const percent = value => (value == null ? '—' : `${Math.round(value * 100)}%`)

function duration(seconds) {
  if (seconds == null) return '—'
  const s = Math.max(0, Math.round(seconds))
  if (s < 3600) return `${Math.floor(s / 60)} min`
  if (s < 86400) return `${Math.floor(s / 3600)} h`
  return `${Math.floor(s / 86400)} d`
}

function age(iso) {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000))
  if (!Number.isFinite(seconds)) return '—'
  if (seconds < 60) return t('agents.age.seconds', { n: seconds })
  if (seconds < 3600) return t('agents.age.minutes', { n: Math.floor(seconds / 60) })
  if (seconds < 86400) return t('agents.age.hours', { n: Math.floor(seconds / 3600) })
  return t('agents.age.days', { n: Math.floor(seconds / 86400) })
}

// Java/Python processes the agent found (#381), by runtime.
function runtimes(host) {
  const found = Object.entries(host?.runtimes || {}).filter(([, count]) => count > 0)
  return found.map(([runtime, count]) => t('agents.runtime', { runtime: t(`agents.runtimeName.${runtime}`), count })).join(' · ')
}

const integrationKey = i => (i.instance ? `${i.name}-${i.instance}` : i.name)

// A database requirement names exactly what to grant or fix (#380).
function requirementText({ name }, requirement) {
  for (const key of [`agents.requirement.${name}.${requirement}`, `agents.requirement.${requirement}`]) {
    const text = t(key)
    if (text !== key) return text
  }
  return requirement
}

// Only what was actually read: a failing integration has no counts to show.
function summary({ name, status, summary: s = {} }) {
  if (status !== 'ok' && status !== 'partial') return ''
  if (name === 'nginx' && s.requests != null) return t('agents.summary.nginx', { requests: s.requests, active: s.activeConnections ?? '—' })
  if (name === 'docker' && s.containers) {
    return t('agents.summary.docker', { running: s.containers.running || 0, total: Object.values(s.containers).reduce((a, b) => a + b, 0), monitored: s.monitored || 0 })
  }
  if (name === 'otlp_relay') return t('agents.summary.otlp_relay', { forwarded: s.forwarded ?? 0, failed: s.failed ?? 0 })
  if (name === 'postgresql') return t('agents.summary.postgresql', { connections: s.connections ?? '—', max: s.maxConnections ?? '—', databases: s.databases ?? 0 })
  if (name === 'mysql') return t('agents.summary.mysql', { connections: s.connections ?? '—', max: s.maxConnections ?? '—', running: s.running ?? '—' })
  if (name === 'iis' && (s.sites || s.appPools)) {
    return t('agents.summary.iis', { sites: s.sites || 0, pools: Object.values(s.appPools || {}).reduce((a, b) => a + b, 0), running: s.appPools?.running || 0 })
  }
  return ''
}

// The specific action for this integration and status, else a generic one.
function action({ name, status }) {
  if (status === 'ok') return ''
  for (const key of [`agents.action.${name}.${status}`, `agents.action.${status}`]) {
    const text = t(key)
    if (text !== key) return text
  }
  return ''
}

onMounted(() => {
  load()
  timer = setInterval(load, REFRESH_MS)
})
onBeforeUnmount(() => clearInterval(timer))
</script>

<style scoped>
.agents-view { padding: 24px; max-width: 960px; margin: 0 auto; display: grid; gap: 14px; align-content: start; overflow: auto; }
.agents-head { display: flex; justify-content: space-between; gap: 16px; align-items: flex-start; }
.agents-head h2 { margin: 0 0 4px; font-size: 18px; }
.agents-head p, .agents-empty p { margin: 0; color: var(--text-dim); font-size: 13px; }
.agents-empty { background: var(--bg-panel); border: 1px dashed var(--border); border-radius: 10px; padding: 16px; display: grid; gap: 6px; }
.agents-error { color: var(--red); font-size: 13px; margin: 0; }
.agent-card { background: var(--bg-panel); border: 1px solid var(--border); border-radius: 10px; padding: 16px; display: grid; gap: 12px; }
.agent-card.is-offline, .agent-card.is-revoked { opacity: .75; }
.agent-top { display: flex; justify-content: space-between; gap: 16px; align-items: flex-start; }
.agent-top h3 { margin: 0 0 4px; font-size: 15px; display: flex; align-items: center; gap: 6px; }
.agent-top h3 i { width: 16px; height: 16px; }
.agent-top small { color: var(--text-dim); font-weight: 400; }
.agent-top p { margin: 0; font-size: 12px; }
.agent-freshness { font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px; border: 1px solid var(--border); white-space: nowrap; }
.agent-freshness.fresh { color: var(--green); border-color: var(--green); }
.agent-freshness.delayed { color: var(--yellow); border-color: var(--yellow); }
.agent-freshness.offline, .agent-freshness.unknown { color: var(--red); border-color: var(--red); }
.agent-freshness.revoked { color: var(--text-dim); }
.agent-host { margin: 0; display: grid; grid-template-columns: repeat(4, auto 1fr); gap: 6px 12px; font-size: 12px; }
.agent-host dt { color: var(--text-dim); }
.agent-host dd { margin: 0; }
.agent-host .warn, .integration-action { color: var(--yellow); }
.agent-integrations h4 { margin: 0 0 6px; font-size: 12px; color: var(--text-dim); text-transform: uppercase; letter-spacing: .04em; }
.agent-integrations ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.agent-integrations p { margin: 0; font-size: 12px; }
.integration-row { display: flex; gap: 10px; align-items: baseline; flex-wrap: wrap; font-size: 13px; }
.integration-status { font-size: 11px; font-weight: 600; }
.integration-status.ok { color: var(--green); }
.integration-status.partial, .integration-status.misconfigured { color: var(--yellow); }
.integration-status.forbidden, .integration-status.unreachable, .integration-status.not_installed { color: var(--red); }
.integration-status.unsupported { color: var(--text-dim); }
.integration-action { margin: 2px 0 0; font-size: 12px; }
@media (max-width: 720px) { .agent-host { grid-template-columns: auto 1fr; } }
</style>
