<template>
  <div class="mysql-er" data-test="mysql-er">
    <p v-if="!diagram.nodes.length" class="empty-row" data-test="mysql-er-empty">{{ t('mysql.er.empty') }}</p>
    <VueFlow
      v-else
      :nodes="diagram.nodes"
      :edges="flowEdges"
      :nodes-draggable="true"
      :nodes-connectable="false"
      :elements-selectable="false"
      :min-zoom="0.2"
      :max-zoom="1.5"
      fit-view-on-init
      class="mysql-er-flow"
    >
      <Background pattern-color="var(--border)" :gap="24" />
      <Controls position="bottom-left" :show-interactive="false" />
      <template #node-table="{ data }">
        <div class="mysql-er-table" :data-test="`mysql-er-table-${data.name}`">
          <Handle type="target" :position="Position.Left" />
          <header>{{ data.name }}</header>
          <ul>
            <li v-for="column in data.columns" :key="column.name" :class="{ primary: column.primary }">
              <span class="mysql-er-key">{{ column.primary ? 'PK' : column.references ? 'FK' : '' }}</span>
              <span class="mysql-er-name">{{ column.name }}</span>
              <span class="mysql-er-type" :title="column.references ? t('mysql.er.references', { table: column.references }) : ''">{{ column.type }}{{ column.nullable ? '' : ' ·' }}</span>
            </li>
            <li v-if="data.hidden" class="mysql-er-more">{{ t('mysql.er.more', { count: data.hidden }) }}</li>
          </ul>
          <Handle type="source" :position="Position.Right" />
        </div>
      </template>
    </VueFlow>
    <p v-if="diagram.nodes.length" class="text-dim mysql-er-legend">{{ t('mysql.er.legend') }}</p>
  </div>
</template>

<script setup>
import { computed } from 'vue'
import { Background } from '@vue-flow/background'
import { Controls } from '@vue-flow/controls'
import { Handle, MarkerType, Position, VueFlow } from '@vue-flow/core'
import '@vue-flow/core/dist/style.css'
import '@vue-flow/core/dist/theme-default.css'
import '@vue-flow/controls/dist/style.css'
import { useI18n } from '../../composables/useI18n'
import { layoutErDiagram } from '../../lib/mysqlErLayout'

// ER diagram of one schema (#532), drawn with the same canvas library as Architecture.
const props = defineProps({
  schema: { type: Object, default: null },
  tables: { type: Array, default: () => [] },
})
const { t } = useI18n()

const diagram = computed(() => (props.schema ? layoutErDiagram(props.schema, props.tables) : { nodes: [], edges: [] }))
// A foreign key points from the child to the table it references.
const flowEdges = computed(() => diagram.value.edges.map(edge => ({
  ...edge,
  source: edge.target,
  target: edge.source,
  type: 'smoothstep',
  markerStart: MarkerType.ArrowClosed,
  // The column already says FK and names its table; a label box would cover the gap.
  label: undefined,
})))
</script>

<style scoped>
.mysql-er { display: grid; gap: 6px; }
.mysql-er-flow { height: 560px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg-panel); }
.mysql-er-table { width: 250px; background: var(--surface-raised, var(--bg-panel)); border: 1px solid var(--border); border-radius: 6px; font-size: 11px; }
.mysql-er-table header { padding: 6px 8px; font-weight: 600; border-bottom: 1px solid var(--border); }
.mysql-er-table ul { list-style: none; margin: 0; padding: 4px 0; }
.mysql-er-table li { display: grid; grid-template-columns: 22px 1fr auto; gap: 4px; padding: 0 8px; line-height: 18px; }
.mysql-er-table li.primary .mysql-er-name { font-weight: 600; }
.mysql-er-key { color: var(--accent); font-size: 10px; }
.mysql-er-type { color: var(--text-dim); font-family: var(--font-mono, monospace); max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.mysql-er-more { color: var(--text-dim); }
.mysql-er :deep(.vue-flow__controls) { border: 1px solid var(--border); border-radius: 6px; overflow: hidden; box-shadow: none; }
.mysql-er :deep(.vue-flow__controls-button) { background: var(--bg-panel); border-bottom-color: var(--border); }
.mysql-er :deep(.vue-flow__controls-button:hover) { background: var(--bg-hover); }
.mysql-er :deep(.vue-flow__controls-button svg) { fill: var(--text); }
.mysql-er-legend { font-size: 12px; margin: 0; }
</style>
