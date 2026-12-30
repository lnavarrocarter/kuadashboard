<template>
  <section class="accel-section" :aria-labelledby="titleId" :data-test="`accel-${source}`">
    <h3 :id="titleId">
      {{ t(`accel.source.${source}`) }}
      <span v-if="visibleRows" class="text-dim" data-test="section-count">{{ visibleRows.length === view.items.length ? visibleRows.length : t('awsFilter.resultsOf', { n: visibleRows.length, total: view.items.length }) }}</span>
      <span :class="STATUS_CLASS[view.status]" data-test="section-status">{{ t(`accel.status.${view.status}`) }}</span>
    </h3>
    <p class="accel-hint">{{ t(`accel.about.${source}`) }}</p>
    <p v-if="summary" class="accel-summary" data-test="section-summary">{{ summary }}</p>

    <div v-for="(issue, index) in issues" :key="index" class="activity-notice" role="status" data-test="section-issue">
      <span>{{ issueText(issue) }}</span>
      <button v-if="issue.access" type="button" class="btn sm" @click="emit('request-access', issue)">{{ t('awsAccess.requestAccess') }}</button>
    </div>
    <div v-if="view.truncated" class="activity-notice" role="status" data-test="section-truncated">{{ t('accel.truncated') }}</div>
    <div v-if="clustersMissing" class="activity-notice" role="status" data-test="section-clusters">{{ t('accel.clustersRead', { read: view.clusters.read, total: view.clusters.total ?? '?' }) }}</div>
    <div v-if="expiring" class="activity-notice" role="status" data-test="section-expiring">{{ t('accel.expiring', { n: expiring }) }}</div>

    <p v-if="!visibleRows" class="empty-row" data-test="section-unread">{{ t('accel.unread') }}</p>
    <p v-else-if="!visibleRows.length" class="empty-row" data-test="section-empty">{{ emptyText }}</p>
    <div v-else class="accel-scroll">
      <table class="cloud-table" :aria-labelledby="titleId">
        <thead><tr>
          <th v-for="column in columns" :key="column.key" scope="col" :class="thClass(column.key)" :aria-sort="ariaSort(column.key)" :title="column.hint ? t(column.hint) : null">
            <button type="button" class="th-sort" @click="sortBy(column.key)">{{ t(column.label) }} <span class="sort-icon" aria-hidden="true">{{ sortIcon(column.key) }}</span></button>
          </th>
          <th v-if="target" scope="col">{{ t('th.actions') }}</th>
        </tr></thead>
        <tbody>
          <tr v-for="row in sortRows(visibleRows, sortValue)" :key="rowKey(row)">
            <td v-for="column in columns" :key="column.key" :data-test="`cell-${column.key}`">
              <span :class="column.cls ? column.cls(row) : null">{{ column.text(row) }}</span>
              <div v-if="column.note?.(row)" class="accel-note">{{ column.note(row) }}</div>
              <div v-if="column.warning?.(row)" class="status-warn" :data-test="`warning-${column.key}`">{{ column.warning(row) }}</div>
            </td>
            <td v-if="target">
              <button
                v-if="target(row)" type="button" class="btn sm" data-test="open-resource"
                :aria-label="t('accel.openLabel', { name: target(row).name, service: t(`accel.service.${source}`) })" @click="emit('open-resource', target(row))"
              >{{ t('accel.open', { service: t(`accel.service.${source}`) }) }}</button>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <p class="accel-hint" data-test="section-footer">{{ footer }}</p>
  </section>
</template>

<script setup>
import { computed } from 'vue'
import { useI18n } from '../../../composables/useI18n'
import { useSortable } from '../../../composables/useSortable'
import { expiringCount, rowKey } from './inventory'
import { useAcceleratorText } from './useAcceleratorText'

const props = defineProps({
  source: { type: String, required: true },
  // The source as the backend answers it: { status, readAt, truncated, items | null, excluded, summary }
  view: { type: Object, required: true },
  // Rows after the filters. Null when the source could not be read, which is not "nothing here".
  visibleRows: { type: Array, default: null },
  // [{ key, label, hint, text(row), note(row), warning(row), cls(row), sort(row) }]
  columns: { type: Array, required: true },
  issues: { type: Array, default: () => [] },
  // row → { tab, name } of the KUA tab that has the resource, or null.
  target: { type: Function, default: null },
})
const emit = defineEmits(['request-access', 'open-resource'])

const { t } = useI18n()
const { sortBy, sortRows, sortIcon, thClass, ariaSort } = useSortable()
const { dateText, issueText, summaryText } = useAcceleratorText()

const STATUS_CLASS = { ok: 'status-ok', partial: 'status-warn', unavailable: 'status-err' }
const titleId = computed(() => `accel-title-${props.source}`)
// Of the whole source, whatever the filters show.
const summary = computed(() => summaryText(props.view.summary))
const expiring = computed(() => expiringCount(props.view.items))
const clustersMissing = computed(() => {
  const clusters = props.view.clusters
  return !!clusters && clusters.read !== clusters.total
})

const emptyText = computed(() => {
  if (props.view.items.length) return t('awsv.lit.noMatches')
  return t(props.view.status === 'ok' ? 'accel.empty' : 'accel.emptyPartial')
})

const footer = computed(() => [
  t('accel.readAt', { date: dateText(props.view.readAt) }),
  props.view.excluded?.withoutAccelerators ? t('accel.excluded', { n: props.view.excluded.withoutAccelerators }) : null,
  props.view.excluded?.ended ? t('accel.excludedEnded', { n: props.view.excluded.ended }) : null,
].filter(Boolean).join(' '))

function sortValue(row, key) {
  const column = props.columns.find(item => item.key === key)
  return (column.sort ? column.sort(row) : column.text(row)) ?? ''
}
</script>

<style scoped>
.accel-section { margin-bottom: 24px; }
.accel-section h3 { margin: 0 0 4px; font-size: 13px; }
.accel-section h3 span { margin-left: 6px; font-size: 12px; font-weight: 400; }
.accel-hint { margin: 0 0 8px; font-size: 11px; color: var(--text-dim); }
.accel-summary { margin: 0 0 8px; font-size: 13px; }
.accel-scroll { overflow-x: auto; margin-bottom: 6px; }
.accel-note { font-size: 11px; color: var(--text-dim); }
</style>
