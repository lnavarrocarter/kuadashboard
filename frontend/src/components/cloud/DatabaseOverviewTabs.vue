<template>
  <!-- The overview of a connection holds its health and its advisor: three tabs, one section. -->
  <div v-if="OVERVIEW_SECTIONS.includes(active)" class="dot-tabs" role="tablist" :aria-label="t('sidebar.overview')" data-test="db-overview-tabs">
    <button v-for="(id, index) in OVERVIEW_SECTIONS" :key="id" ref="buttons" type="button" role="tab" :aria-selected="active === id" :tabindex="active === id ? 0 : -1"
      :class="['dot-tab', { active: active === id }]" :data-test="`db-overview-tab-${id}`" @click="emit('select', id)"
      @keydown.right.prevent="move(index + 1)" @keydown.left.prevent="move(index - 1)">{{ t(OVERVIEW_LABELS[id]) }}</button>
  </div>
</template>

<script setup>
import { ref } from 'vue'
import { useI18n } from '../../composables/useI18n'
import { OVERVIEW_SECTIONS, OVERVIEW_LABELS } from '../../utils/databaseSections'

defineProps({ active: { type: String, default: 'overview' } })
const emit = defineEmits(['select'])
const { t } = useI18n()
const buttons = ref([])

function move(index) {
  const next = (index + OVERVIEW_SECTIONS.length) % OVERVIEW_SECTIONS.length
  emit('select', OVERVIEW_SECTIONS[next])
  buttons.value[next]?.focus()
}
</script>

<style scoped>
.dot-tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--border); }
.dot-tab { padding: 7px 14px; margin-bottom: -1px; border: 0; border-bottom: 2px solid transparent; background: none; color: var(--text-dim); font: inherit; font-size: 13px; cursor: pointer; }
.dot-tab:hover { color: var(--text); }
.dot-tab.active { color: var(--text); border-bottom-color: var(--accent); }
.dot-tab:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
</style>
