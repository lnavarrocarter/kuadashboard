<template>
  <section class="kgd" data-test="github-delivery">
    <header class="kgd-head">
      <span><strong>{{ t('kuapps.githubTab.title') }}</strong><small>{{ t('kuapps.githubTab.hint') }}</small></span>
      <div v-if="data?.enabled && data.repositories.length" class="kgd-filters">
        <select v-if="data.repositories.length > 1" v-model="repository" :aria-label="t('kuapps.githubTab.repository')" data-test="delivery-repository" @change="load()">
          <option value="">{{ t('kuapps.githubTab.allRepositories', { count: data.repositories.length }) }}</option>
          <option v-for="name in data.repositories" :key="name" :value="name">{{ name }}</option>
        </select>
        <div class="kgd-range" role="group" :aria-label="t('kuapps.githubTab.range')">
          <button v-for="value in [7, 30, 90]" :key="value" type="button" :class="{ active: days === value }" :aria-pressed="days === value" :data-test="`delivery-days-${value}`" @click="setDays(value)">{{ t('kuapps.githubTab.days', { count: value }) }}</button>
        </div>
        <button class="btn sm" type="button" :disabled="loading" data-test="delivery-refresh" @click="load(true)">{{ t('kuapps.githubTab.refresh') }}</button>
      </div>
    </header>

    <p v-if="error" class="kgd-error" role="alert">{{ error }}</p>
    <p v-if="loading" class="kgd-note" role="status">{{ t('kuapps.githubTab.loading') }}</p>

    <div v-if="data && (!data.enabled || !data.repositories.length)" class="kgd-empty" data-test="delivery-setup">
      <p>{{ t(data.enabled ? 'kuapps.githubTab.noRepositories' : 'kuapps.githubTab.off') }}</p>
      <button class="btn sm primary" type="button" data-test="delivery-configure" @click="$emit('configure')">{{ t('kuapps.githubTab.configure') }}</button>
    </div>

    <div v-else-if="data?.summary" :class="['kgd-body', { stale: loading }]">
      <div v-if="data.errors.length || data.truncated.length" class="kgd-warnings" data-test="delivery-warnings">
        <p v-for="(item, index) in data.errors" :key="`e${index}`" class="kgd-error">{{ t('kuapps.githubTab.partError', { repository: item.repository, section: t(`kuapps.githubTab.section.${item.section}`), error: item.error }) }}</p>
        <p v-for="item in data.truncated" :key="`${item.repository}${item.section}`" class="kgd-note">{{ t('kuapps.githubTab.truncated', { repository: item.repository, section: t(`kuapps.githubTab.section.${item.section}`).toLowerCase() }) }}</p>
      </div>

      <dl class="kgd-tiles">
        <div v-for="tile in tiles" :key="tile.id" class="kgd-tile" :data-test="`delivery-tile-${tile.id}`">
          <dt>{{ tile.label }}</dt><dd><b>{{ tile.value }}</b><small>{{ tile.detail }}</small></dd>
        </div>
      </dl>

      <section class="kgd-card wide" data-test="delivery-pulls">
        <header>
          <h4>{{ t('kuapps.githubTab.section.pullRequests') }}</h4>
          <div class="kgd-range" role="group" :aria-label="t('kuapps.githubTab.section.pullRequests')">
            <button v-for="item in ['open', 'merged']" :key="item" type="button" :class="{ active: pulls === item }" :aria-pressed="pulls === item" :data-test="`delivery-pulls-${item}`" @click="pulls = item">{{ t(`kuapps.githubTab.pulls.${item}`) }}</button>
          </div>
        </header>
        <p v-if="!data.pullRequests[pulls].length" class="kgd-note">{{ t(failed('pullRequests') ? 'kuapps.githubTab.notRead' : `kuapps.githubTab.noPulls.${pulls}`) }}</p>
        <div v-else class="kgd-scroll"><table>
          <thead><tr><th>{{ t('kuapps.githubTab.col.pull') }}</th><th>{{ t('kuapps.githubTab.col.author') }}</th><th>{{ t('kuapps.githubTab.col.checks') }}</th><th>{{ t('kuapps.githubTab.col.review') }}</th><th class="num">{{ t('kuapps.githubTab.col.size') }}</th><th class="num">{{ t(pulls === 'open' ? 'kuapps.githubTab.col.age' : 'kuapps.githubTab.col.took') }}</th></tr></thead>
          <tbody>
            <tr v-for="item in data.pullRequests[pulls]" :key="`${item.repository}${item.number}`">
              <td class="grow"><ExternalText :url="item.url">#{{ item.number }} {{ item.title }}</ExternalText><small>{{ [repoName(item.repository), item.draft && t('kuapps.githubTab.draft')].filter(Boolean).join(' · ') }}</small></td>
              <td>{{ who(item.author) }}</td>
              <td><StateText :state="CHECKS[item.checks] || 'none'" /></td>
              <td>{{ reviewText(item) }}<small v-if="item.reviewers.length">{{ item.reviewers.map(login => `@${login}`).join(', ') }}</small></td>
              <td class="num">{{ item.additions == null ? '—' : `+${item.additions} −${item.deletions}` }}</td>
              <td class="num">{{ pulls === 'open' ? age(item.createdAt) : duration(hours(item.createdAt, item.mergedAt)) }}</td>
            </tr>
          </tbody>
        </table></div>
      </section>

      <section class="kgd-card" data-test="delivery-environments">
        <header><h4>{{ t('kuapps.githubTab.section.deploys') }}</h4></header>
        <ul v-if="data.environments.length">
          <li v-for="item in data.environments" :key="`${item.repository}${item.name}`">
            <div class="kgd-row"><ExternalText :url="item.latest.url"><strong>{{ item.name }}</strong></ExternalText><StateText :state="item.latest.state" /></div>
            <small>{{ [repoName(item.repository), item.latest.title, who(item.latest.actor), when(item.latest.at)].filter(Boolean).join(' · ') }}</small>
            <small>{{ t('kuapps.githubTab.deployCount', { count: item.deploys, failures: item.failures }) }}<template v-if="item.source === 'workflow'"> · {{ t('kuapps.githubTab.fromWorkflow') }}</template></small>
          </li>
        </ul>
        <p v-for="name in data.withoutDeploys" :key="name" class="kgd-note">{{ t('kuapps.githubTab.withoutDeploys', { repository: name }) }}</p>
        <p v-if="!data.environments.length && !data.withoutDeploys.length" class="kgd-note">{{ t('kuapps.githubTab.notRead') }}</p>
      </section>

      <section class="kgd-card" data-test="delivery-quality">
        <header><h4>{{ t('kuapps.githubTab.quality') }}</h4></header>
        <h5>{{ t('kuapps.githubTab.section.coverage') }}</h5>
        <ul>
          <li v-for="item in data.coverage" :key="item.repository">
            <div class="kgd-row"><span>{{ repoName(item.repository) }}</span><ExternalText v-if="item.percent != null" :url="item.url"><strong>{{ number(item.percent) }} %</strong></ExternalText><span v-else class="kgd-dim">{{ t('kuapps.githubTab.noCoverage') }}</span></div>
            <small v-if="item.percent != null">{{ item.source }} · {{ String(item.sha).slice(0, 7) }} · {{ when(item.at) }}</small>
          </li>
        </ul>
        <p v-if="data.coverage.some(item => item.percent == null)" class="kgd-note">{{ t('kuapps.githubTab.coverageHint') }}</p>
        <h5>{{ t('kuapps.githubTab.scanning') }}</h5>
        <ul>
          <li v-for="item in data.scanning" :key="item.repository">
            <div class="kgd-row"><span>{{ repoName(item.repository) }}</span><ExternalText v-if="item.state === 'ok'" :url="item.url"><strong>{{ t('kuapps.githubTab.alerts', { count: `${item.open}${item.more ? '+' : ''}` }) }}</strong></ExternalText><span v-else class="kgd-dim">{{ t(`kuapps.githubTab.scan.${item.state}`) }}</span></div>
            <small v-if="item.state === 'ok' && item.open">{{ severities(item.counts) }}<template v-if="item.more"> · {{ t('kuapps.githubTab.firstAlerts', { count: item.open }) }}</template></small>
          </li>
        </ul>
      </section>

      <section class="kgd-card wide" data-test="delivery-workflows">
        <header><h4>{{ t('kuapps.githubTab.section.workflows') }}</h4></header>
        <p v-if="!data.workflows.length" class="kgd-note">{{ t(failed('workflows') ? 'kuapps.githubTab.notRead' : 'kuapps.githubTab.noRuns') }}</p>
        <div v-else class="kgd-scroll"><table>
          <thead><tr><th>{{ t('kuapps.githubTab.col.workflow') }}</th><th>{{ t('kuapps.githubTab.col.last') }}</th><th>{{ t('kuapps.githubTab.col.recent') }}</th><th class="num">{{ t('kuapps.githubTab.col.runs') }}</th><th class="num">{{ t('kuapps.githubTab.col.success') }}</th><th class="num">{{ t('kuapps.githubTab.col.duration') }}</th></tr></thead>
          <tbody>
            <tr v-for="item in data.workflows" :key="`${item.repository}${item.name}`">
              <td class="grow">{{ item.name }}<small>{{ repoName(item.repository) }}</small></td>
              <td><ExternalText :url="item.last.url"><StateText :state="item.last.state" /></ExternalText><small>{{ when(item.last.at) }}</small></td>
              <td><span class="kgd-runs"><component :is="run.url ? 'a' : 'span'" v-for="run in item.recent" :key="run.number" :href="run.url || undefined" target="_blank" rel="noopener noreferrer" :class="tone(run.state)" :title="runLabel(run)" :aria-label="runLabel(run)">{{ glyph(run.state) }}</component></span></td>
              <td class="num">{{ item.runs }}</td>
              <td class="num">{{ item.successPercent == null ? '—' : `${number(item.successPercent)} %` }}</td>
              <td class="num">{{ item.medianMinutes == null ? '—' : `${number(item.medianMinutes)} min` }}</td>
            </tr>
          </tbody>
        </table></div>
      </section>

      <section class="kgd-card wide" data-test="delivery-people">
        <header><h4>{{ t('kuapps.githubTab.people') }}</h4><small>{{ t('kuapps.githubTab.peopleHint') }}</small></header>
        <p v-if="!data.people.length" class="kgd-note">{{ t('kuapps.githubTab.noPeople') }}</p>
        <div v-else class="kgd-scroll"><table>
          <thead><tr><th>{{ t('kuapps.githubTab.col.person') }}</th><th class="num">{{ t('kuapps.githubTab.col.opened') }}</th><th class="num">{{ t('kuapps.githubTab.col.merged') }}</th><th class="num">{{ t('kuapps.githubTab.col.reviewed') }}</th><th class="num">{{ t('kuapps.githubTab.col.deploys') }}</th><th class="num">{{ t('kuapps.githubTab.col.lastActivity') }}</th></tr></thead>
          <tbody>
            <tr v-for="item in data.people" :key="item.login">
              <td class="grow">{{ who(item) }}</td><td class="num">{{ item.opened }}</td><td class="num">{{ item.merged }}</td><td class="num">{{ item.reviewed }}</td><td class="num">{{ item.deploys }}</td><td class="num">{{ when(item.lastAt) }}</td>
            </tr>
          </tbody>
        </table></div>
      </section>
      <p class="kgd-note wide">{{ t('kuapps.githubTab.readAt', { when: when(data.retrievedAt) }) }}</p>
    </div>
  </section>
</template>

<script setup>
import { computed, h, ref, watch } from 'vue'
import { api } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { settings } from '../../composables/useSettings'

// The GitHub tab of a KUA Application: what its repositories delivered and how (#238). Read-only.
const props = defineProps({ applicationId: { type: String, required: true } })
defineEmits(['configure'])
const { t } = useI18n()
const data = ref(null)
const loading = ref(false)
const error = ref('')
const days = ref(30)
const repository = ref('')
const pulls = ref('open')
let sequence = 0

const GOOD = new Set(['success', 'replaced'])
const BAD = new Set(['failure', 'timed_out', 'startup_failure'])
const ACTIVE = new Set(['running', 'waiting', 'action_required'])
const STATES = new Set([...GOOD, ...BAD, ...ACTIVE, 'cancelled', 'skipped', 'neutral', 'none', 'unknown'])
const CHECKS = { success: 'success', failure: 'failure', error: 'failure', pending: 'running', expected: 'running' }
const tone = state => (GOOD.has(state) ? 'good' : BAD.has(state) ? 'bad' : ACTIVE.has(state) ? 'active' : 'idle')
const glyph = state => ({ good: '✓', bad: '✕', active: '●', idle: '–' })[tone(state)]
const stateLabel = state => t(`kuapps.githubTab.state.${STATES.has(state) ? state : 'unknown'}`)
// A state is always an icon and a word, never only a color.
const StateText = ({ state }) => h('span', { class: ['kgd-state', tone(state)] }, [h('i', { 'aria-hidden': 'true' }, glyph(state)), stateLabel(state)])
StateText.props = ['state']
const ExternalText = ({ url }, { slots }) => (url ? h('a', { class: 'kgd-link', href: url, target: '_blank', rel: 'noopener noreferrer' }, slots.default?.()) : h('span', slots.default?.()))
ExternalText.props = ['url']

const locale = () => (settings.lang === 'es' ? 'es' : 'en-US')
const number = value => new Intl.NumberFormat(locale(), { maximumFractionDigits: 1 }).format(value)
const when = iso => (iso ? new Date(iso).toLocaleString(locale(), { dateStyle: 'short', timeStyle: 'short' }) : '')
const hours = (from, to) => (Date.parse(to) - Date.parse(from)) / 3600000
const duration = value => {
  if (value == null || !Number.isFinite(value)) return '—'
  if (value < 1) return value < 0.1 ? '< 6 min' : `${Math.round(value * 60)} min`
  return value < 48 ? `${number(value)} h` : `${number(value / 24)} d`
}
const age = iso => duration(Math.max(0, hours(iso, data.value.retrievedAt)))
const count = value => (value == null ? '—' : number(value))
const percent = value => (value == null ? '—' : `${number(value)} %`)
const who = person => (person ? `@${person.login}${person.bot ? ' (bot)' : ''}` : '')
const repoName = name => (data.value.repositories.length > 1 ? name : '')
const runLabel = run => `#${run.number} · ${stateLabel(run.state)} · ${when(run.at)}`
const failed = section => data.value.errors.some(item => item.section === section)
const severities = counts => Object.entries(counts).filter(([, value]) => value).map(([name, value]) => `${value} ${t(`kuapps.githubTab.severity.${name}`)}`).join(' · ')
const reviewText = item => {
  if (item.decision === 'changes_requested') return t('kuapps.githubTab.review.changes')
  if (item.decision === 'approved' || item.approvals) return t('kuapps.githubTab.review.approved', { count: item.approvals })
  if (item.reviewers.length) return t('kuapps.githubTab.review.commented')
  return t(item.decision === 'review_required' ? 'kuapps.githubTab.review.required' : 'kuapps.githubTab.review.none')
}

const tiles = computed(() => {
  const { summary } = data.value
  const label = id => t(`kuapps.githubTab.tile.${id}`)
  return [
    { id: 'deploys', label: label('deploys'), value: count(summary.deploys), detail: t('kuapps.githubTab.tile.deploysDetail', { perWeek: count(summary.deploysPerWeek), lead: duration(summary.leadTimeHours) }) },
    { id: 'failures', label: label('failures'), value: percent(summary.deployFailurePercent), detail: t('kuapps.githubTab.tile.failuresDetail', { count: summary.deploys == null ? '—' : summary.failedDeploys }) },
    { id: 'workflows', label: label('workflows'), value: percent(summary.workflowSuccessPercent), detail: t('kuapps.githubTab.tile.workflowsDetail', { count: count(summary.workflowRuns) }) },
    { id: 'pulls', label: label('pulls'), value: count(summary.openPullRequests), detail: t('kuapps.githubTab.tile.pullsDetail', { merged: count(summary.mergedPullRequests), time: duration(summary.mergeHours) }) },
    { id: 'reviews', label: label('reviews'), value: percent(summary.reviewedPercent), detail: t('kuapps.githubTab.tile.reviewsDetail', { time: duration(summary.firstReviewHours) }) },
  ]
})

async function load(refresh = false) {
  const current = ++sequence
  loading.value = true
  error.value = ''
  try {
    const query = new URLSearchParams({ days: String(days.value) })
    if (repository.value) query.set('repository', repository.value)
    if (refresh) query.set('refresh', 'true')
    const result = await api('GET', `/api/kua-apps/applications/${encodeURIComponent(props.applicationId)}/github/delivery?${query}`)
    if (current === sequence) data.value = result
  } catch (err) {
    // What is on screen belongs to another filter: an error must not leave it there as the answer.
    if (current === sequence) { error.value = err.message; if (data.value) data.value = { ...data.value, summary: null } }
  } finally {
    if (current === sequence) loading.value = false
  }
}
function setDays(value) { days.value = value; load() }
watch(() => props.applicationId, () => { data.value = null; repository.value = ''; load() }, { immediate: true })
</script>

<style scoped>
.kgd { display: grid; align-content: start; gap: 14px; font-size: 13px; }
.kgd-head, .kgd-card > header, .kgd-row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.kgd-head > span { display: grid; gap: 2px; }
.kgd small, .kgd-note, .kgd-dim { color: var(--text-dim); font-size: 12px; line-height: 1.5; }
.kgd-filters { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.kgd-filters select { height: 27px; max-width: 280px; padding: 0 8px; border: 1px solid var(--border); border-radius: 5px; background: var(--surface); color: var(--text); font-size: 12px; }
.kgd-range { display: flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
.kgd-range button { height: 25px; padding: 0 10px; border: 0; border-right: 1px solid var(--border); background: var(--bg-panel); color: var(--text-dim); font-size: 12px; cursor: pointer; }
.kgd-range button:last-child { border-right: 0; }
.kgd-range button.active { background: var(--accent); color: #fff; }
.kgd-range button:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.kgd-error { margin: 0; color: var(--red); font-size: 12px; }
.kgd-note, .kgd-warnings p { margin: 0; }
.kgd-empty { display: grid; justify-items: start; gap: 10px; padding: 16px; border: 1px dashed var(--border); border-radius: 7px; }
.kgd-empty p { margin: 0; }
.kgd-body { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); align-items: start; gap: 12px; }
.kgd-body.stale { opacity: .6; }
.kgd-tiles, .kgd-warnings, .wide { grid-column: 1 / -1; }
.kgd-tiles { margin: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 10px; }
.kgd-tile, .kgd-card { min-width: 0; padding: 11px 13px; border: 1px solid var(--border); border-radius: 7px; background: var(--bg-panel); }
.kgd-tile dt { color: var(--text-dim); font-size: 12px; }
.kgd-tile dd { margin: 4px 0 0; display: grid; gap: 3px; }
.kgd-tile b { font-size: 20px; }
.kgd-card { display: grid; gap: 9px; }
.kgd h4, .kgd h5 { margin: 0; font-size: 13px; }
.kgd h5 { color: var(--text-dim); font-size: 12px; }
.kgd ul { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.kgd li { display: grid; gap: 2px; overflow-wrap: anywhere; }
.kgd li + li { padding-top: 8px; border-top: 1px solid var(--border); }
.kgd-scroll { overflow: auto; max-height: 380px; }
.kgd table { width: 100%; border-collapse: collapse; }
.kgd th { position: sticky; top: 0; padding: 4px 10px 6px 0; background: var(--bg-panel); color: var(--text-dim); font-size: 12px; font-weight: 500; text-align: left; white-space: nowrap; }
.kgd td { padding: 7px 10px 7px 0; border-top: 1px solid var(--border); vertical-align: top; white-space: nowrap; }
.kgd td.grow { width: 50%; min-width: 220px; white-space: normal; overflow-wrap: anywhere; }
.kgd td small { display: block; }
.kgd .num { text-align: right; font-variant-numeric: tabular-nums; }
.kgd :deep(.kgd-link) { color: var(--text); text-decoration: none; }
.kgd :deep(.kgd-link:hover) { color: var(--accent); text-decoration: underline; }
.kgd :deep(.kgd-state) { display: inline-flex; align-items: center; gap: 5px; white-space: nowrap; }
.kgd :deep(.kgd-state i) { font-style: normal; font-weight: 700; }
.kgd :deep(.good i), .kgd-runs .good { color: var(--green); }
.kgd :deep(.bad i), .kgd-runs .bad { color: var(--red); }
.kgd :deep(.active i), .kgd-runs .active { color: var(--yellow); }
.kgd :deep(.idle i), .kgd-runs .idle { color: var(--text-dim); }
.kgd-runs { display: inline-flex; gap: 2px; }
.kgd-runs > * { width: 18px; height: 20px; display: inline-grid; place-items: center; border-radius: 4px; background: var(--bg-hover); font-size: 11px; font-weight: 700; text-decoration: none; }
.kgd-runs > a:hover, .kgd-runs > a:focus-visible { outline: 2px solid var(--accent); }
@media (max-width: 900px) { .kgd-body { grid-template-columns: minmax(0, 1fr); } }
</style>
