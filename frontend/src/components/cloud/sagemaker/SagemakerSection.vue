<template>
  <section class="sm-section" :aria-labelledby="`sm-title-${source}`" :data-test="`sagemaker-${source}`">
    <h3 :id="`sm-title-${source}`">
      {{ title }}
      <span v-if="rows !== null" class="text-dim" data-test="section-count">{{ rows.length === total ? total : t('awsFilter.resultsOf', { n: rows.length, total }) }}</span>
    </h3>

    <div v-for="issue in issues" :key="`${issue.source}-${issue.stage}`" class="activity-notice" role="status" data-test="section-issue">
      <span>{{ issueText(issue) }}</span>
      <button v-if="issue.access" type="button" class="btn sm" @click="emit('request-access', issue)">{{ t('awsAccess.requestAccess') }}</button>
    </div>
    <div v-if="truncated" class="activity-notice" role="status" data-test="section-truncated">{{ t('sagemaker.truncated', { n: total }) }}</div>
    <div v-if="notRead" class="activity-notice" role="status" data-test="section-not-read">{{ t('sagemaker.detailLimit', { n: notRead }) }}</div>

    <div v-if="rows && !rows.length" class="empty-row">{{ total ? t('awsv.lit.noMatches') : t('sagemaker.empty') }}</div>
    <div v-else-if="rows !== null" class="sm-scroll">
      <table class="cloud-table" :aria-labelledby="`sm-title-${source}`">
        <thead><tr>
          <th v-for="column in columns" :key="column.key" scope="col" :class="thClass(column.key)" :aria-sort="ariaSort(column.key)" :title="column.hint ? t(column.hint) : null">
            <button type="button" class="th-sort" @click="sortBy(column.key)">{{ t(column.label) }} <span class="sort-icon" aria-hidden="true">{{ sortIcon(column.key) }}</span></button>
          </th>
          <th v-if="$slots.detail" scope="col">{{ t('th.actions') }}</th>
        </tr></thead>
        <tbody>
          <template v-for="(row, index) in sortRows(rows, sortValue)" :key="rowKey(row)">
            <tr>
              <td v-for="column in columns" :key="column.key">
                <span :class="column.cls ? column.cls(row) : null">{{ column.text(row) }}</span>
                <span v-if="column.key === 'status' && row.hasFailureReason" class="sm-note"> · {{ t('sagemaker.failureReason') }}</span>
              </td>
              <td v-if="$slots.detail">
                <button
                  type="button" class="btn sm" :aria-expanded="expanded === rowKey(row)" :aria-controls="`sm-${source}-${index}`"
                  :aria-label="t('sagemaker.detailsOf', { name: row.name })" @click="toggle(row)"
                >{{ t(expanded === rowKey(row) ? 'sagemaker.hideDetails' : 'sagemaker.details') }}</button>
              </td>
            </tr>
            <tr v-if="$slots.detail && expanded === rowKey(row)" :id="`sm-${source}-${index}`" class="sm-detail">
              <td :colspan="columns.length + 1"><slot name="detail" :row="row" /></td>
            </tr>
          </template>
        </tbody>
      </table>
    </div>
  </section>
</template>

<script setup>
import { computed, ref } from 'vue'
import { useI18n } from '../../../composables/useI18n'
import { useSortable } from '../../../composables/useSortable'
import { rowKey } from './inventory'

const props = defineProps({
  source: { type: String, required: true },
  title: { type: String, required: true },
  // Null when the source could not be read: the issue says why, and no "nothing here" is shown.
  rows: { type: Array, default: null },
  total: { type: Number, default: 0 },
  // [{ key, label, hint, text(row), cls(row), sort(row) }]
  columns: { type: Array, required: true },
  issues: { type: Array, default: () => [] },
  truncated: Boolean,
})
const emit = defineEmits(['request-access'])

const { t } = useI18n()
const { sortBy, sortRows, sortIcon, thClass, ariaSort } = useSortable()
const expanded = ref(null)

const notRead = computed(() => (props.rows || []).filter(row => row.detail === 'not_read').length)

function toggle(row) {
  expanded.value = expanded.value === rowKey(row) ? null : rowKey(row)
}

function sortValue(row, key) {
  const column = props.columns.find(item => item.key === key)
  return (column.sort ? column.sort(row) : column.text(row)) ?? ''
}

function issueText(issue) {
  const what = t(`sagemaker.source.${issue.source}`)
  const params = { what, n: issue.affected ?? '', message: issue.error?.message || '' }
  const denied = issue.error?.kind === 'denied'
  if (issue.stage === 'detail') return t(denied ? 'sagemaker.detailDenied' : 'sagemaker.detailFailed', params)
  return t(denied ? 'sagemaker.listDenied' : 'sagemaker.listFailed', params)
}
</script>

<style scoped>
.sm-section { margin-bottom: 22px; }
.sm-section h3 { margin: 0 0 8px; font-size: 13px; }
.sm-section h3 .text-dim { font-weight: 400; margin-left: 4px; }
.sm-scroll { overflow-x: auto; }
.sm-note { font-size: 11px; color: var(--text-dim); }
.sm-detail > td, .cloud-table tr.sm-detail:hover > td { background: var(--bg-row); }
</style>
