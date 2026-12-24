<template>
  <div class="my-detail" data-test="table-structure">
      <h3 class="my-detail-title" data-test="mysql-table-title">{{ schema }}.{{ table }}
        <small v-if="info">{{ info.engine || '' }} {{ info.collation || '' }}</small>
      </h3>
      <SectionState :section="detail.columns" name="columns" />
      <table v-if="detail.columns.available && tableColumns.length" class="cloud-table" data-test="mysql-columns">
        <thead><tr><th>#</th><th>{{ t('mysql.col.name') }}</th><th>{{ t('mysql.col.type') }}</th><th>{{ t('mysql.col.nullable') }}</th><th>{{ t('mysql.col.key') }}</th><th>{{ t('mysql.col.default') }}</th><th>{{ t('mysql.col.extra') }}</th></tr></thead>
        <tbody>
          <tr v-for="column in tableColumns" :key="column.name">
            <td class="mono-xs">{{ column.position }}</td>
            <td class="fw-medium">{{ column.name }}</td>
            <td class="mono-xs">{{ column.type }}</td>
            <td>{{ column.nullable ? t('mysql.yes') : t('mysql.no') }}</td>
            <td>{{ column.key || '—' }}</td>
            <td class="mono-xs">{{ column.default ?? '—' }}</td>
            <td class="mono-xs">{{ column.extra || '—' }}</td>
          </tr>
        </tbody>
      </table>
      <h4>{{ t('mysql.indexes') }}</h4>
      <SectionState :section="detail.indexes" name="indexes" />
      <table v-if="detail.indexes.available && tableIndexes.length" class="cloud-table" data-test="mysql-indexes">
        <thead><tr><th>{{ t('mysql.col.name') }}</th><th>{{ t('mysql.col.columns') }}</th><th>{{ t('mysql.col.unique') }}</th><th>{{ t('mysql.col.type') }}</th><th>{{ t('mysql.col.cardinality') }}</th></tr></thead>
        <tbody>
          <tr v-for="index in tableIndexes" :key="index.name">
            <td class="fw-medium">{{ index.name }}</td>
            <td class="mono-xs">{{ index.columns.join(', ') }}</td>
            <td>{{ index.unique ? t('mysql.yes') : t('mysql.no') }}</td>
            <td>{{ index.type }}</td>
            <td>{{ index.cardinality ?? '—' }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else-if="detail.indexes.available" class="text-dim" data-test="mysql-no-indexes">{{ t('mysql.empty.tableIndexes') }}</p>
      <h4>{{ t('mysql.foreignKeys') }}</h4>
      <table v-if="detail.foreignKeys.available && tableForeignKeys.length" class="cloud-table" data-test="mysql-foreign-keys">
        <thead><tr><th>{{ t('mysql.col.name') }}</th><th>{{ t('mysql.col.columns') }}</th><th>{{ t('mysql.col.references') }}</th><th>{{ t('mysql.col.onUpdate') }}</th><th>{{ t('mysql.col.onDelete') }}</th></tr></thead>
        <tbody>
          <tr v-for="fk in tableForeignKeys" :key="fk.name">
            <td class="fw-medium">{{ fk.name }}</td>
            <td class="mono-xs">{{ fk.columns.join(', ') }}</td>
            <td class="mono-xs">{{ fk.references.schema }}.{{ fk.references.table }} ({{ fk.references.columns.join(', ') }})</td>
            <td>{{ fk.onUpdate }}</td>
            <td>{{ fk.onDelete }}</td>
          </tr>
        </tbody>
      </table>
      <p v-else-if="detail.foreignKeys.available" class="text-dim" data-test="mysql-no-foreign-keys">{{ t('mysql.empty.tableForeignKeys') }}</p>
      <SectionState v-else :section="detail.foreignKeys" name="foreignKeys" />
  </div>
</template>

<script setup>
import { computed, h } from 'vue'
import { useI18n } from '../../composables/useI18n'

// The columns, indexes and foreign keys of one table, from the structure of its schema
// (GET /api/cloud/mysql/schemas/:schema). The Schemas section and the workspace tabs (#560) share it.
const props = defineProps({
  detail: { type: Object, required: true },
  schema: { type: String, required: true },
  table: { type: String, required: true },
  info: { type: Object, default: null },
})

const { t } = useI18n()

function sectionMessage(section, name) {
  if (section.reason === 'performance_schema_off') return t('mysql.performanceSchemaOff')
  return t('mysql.sectionUnavailable', { section: t(`mysql.section.${name}`), reason: t(`mysql.error.${section.reason}`) })
}
const SectionState = (sectionProps) => {
  const { section, name } = sectionProps
  if (!section) return null
  if (!section.available) return h('p', { class: 'my-unavailable', 'data-test': 'mysql-unavailable' }, sectionMessage(section, name))
  if (!section.items?.length && section.items) return h('div', { class: 'empty-row' }, t(`mysql.empty.${name}`))
  return null
}
SectionState.props = { section: Object, name: String }

const tableColumns = computed(() => (props.detail.columns?.items || []).filter(column => column.table === props.table))
const tableIndexes = computed(() => (props.detail.indexes?.items || []).filter(index => index.table === props.table))
const tableForeignKeys = computed(() => (props.detail.foreignKeys?.items || []).filter(fk => fk.table === props.table))
</script>

<style scoped>
.my-detail { display: grid; gap: 8px; min-width: 0; }
.my-detail h4 { margin: 8px 0 0; font-size: 13px; }
.my-detail-title { margin: 0; font-size: 15px; }
.my-detail-title small { color: var(--text-dim); font-weight: 400; font-size: 12px; }
</style>
