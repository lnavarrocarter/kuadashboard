<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @mousedown.self="close">
      <div class="modal-box dk-action" data-test="docker-action">
        <div class="modal-header">
          <span><i data-lucide="container"></i> {{ title }}</span>
          <button class="btn-close" :aria-label="t('docker.detail.close')" @click="close">✕</button>
        </div>

        <div class="modal-body dk-action-body">
          <!-- An agent's request -->
          <template v-if="request">
            <dl class="dk-action-facts">
              <div><dt>{{ t('docker.requests.host') }}</dt><dd>{{ request.hostName }}</dd></div>
              <div><dt>{{ t('docker.requests.requestedBy') }}</dt><dd>{{ request.requestedBy === 'mcp' ? t('docker.requests.agent') : request.requestedBy }} · {{ when(request.createdAt) }}</dd></div>
              <div><dt>{{ t('docker.requests.status') }}</dt><dd :class="`dk-status-${request.status}`">{{ t(`docker.requests.state.${request.status}`) }}</dd></div>
            </dl>
            <p v-if="request.reason" class="dk-action-reason" data-test="docker-action-reason">“{{ request.reason }}”</p>
          </template>

          <!-- One container -->
          <template v-if="action !== 'cleanup'">
            <p class="dk-action-target"><strong>{{ target?.name }}</strong> <span class="text-dim mono-xs">{{ String(target?.id || '').slice(0, 12) }}</span> <span v-if="target?.image" class="text-dim mono-xs">{{ target.image }}</span></p>
            <p>{{ t(`docker.actions.effect.${action}`) }}</p>
            <label v-if="action === 'remove' && !request && !result" class="field-label">
              <span>{{ t('docker.actions.typeName', { name: target?.name }) }}</span>
              <input v-model="typed" class="ctrl-input" autocomplete="off" spellcheck="false" data-test="docker-action-confirm" />
            </label>
          </template>

          <!-- Cleanup: what is removed and the space it frees -->
          <template v-else>
            <p v-if="loading" class="text-dim">{{ t('common.loading') }}</p>
            <template v-else-if="items">
              <p>{{ t('docker.actions.effect.cleanup') }}</p>
              <section v-for="kind in KINDS" :key="kind" class="dk-cleanup-kind" :data-test="`docker-cleanup-${kind}`">
                <h4>
                  <label v-if="!request && !result"><input type="checkbox" :checked="allChosen(kind)" :disabled="!items[kind].length" @change="chooseAll(kind, $event.target.checked)" /> {{ t(`docker.actions.kind.${kind}`) }}</label>
                  <span v-else>{{ t(`docker.actions.kind.${kind}`) }}</span>
                  <small class="text-dim">{{ items[kind].length }} · {{ bytes(sum(items[kind])) }}</small>
                </h4>
                <p v-if="kind === 'volumes' && items.volumes.length" class="dk-warn dk-small">{{ t('docker.actions.volumesWarning') }}</p>
                <ul>
                  <li v-for="item in items[kind]" :key="keyOf(kind, item)">
                    <label>
                      <input v-if="!request && !result" v-model="chosen[kind]" type="checkbox" :value="keyOf(kind, item)" />
                      <span class="mono-xs">{{ item.name || item.shortId }}</span>
                      <small class="text-dim">{{ item.image || item.status || item.compose || '' }} {{ item.sizeBytes !== null && item.sizeBytes !== undefined ? `· ${bytes(item.sizeBytes)}` : '' }}</small>
                    </label>
                  </li>
                  <li v-if="!items[kind].length" class="text-dim">{{ t('docker.actions.nothing') }}</li>
                </ul>
              </section>
              <p class="fw-medium" data-test="docker-cleanup-total">{{ t('docker.actions.frees', { size: bytes(request ? items.bytes : chosenBytes) }) }}</p>
            </template>
          </template>

          <!-- What happened -->
          <div v-if="result" class="dk-action-result" data-test="docker-action-result">
            <p :class="`dk-status-${result.status}`"><strong>{{ t(`docker.requests.state.${result.status}`) }}</strong>
              <template v-if="result.state"> · {{ result.state }}</template>
              <template v-if="result.freedBytes !== undefined"> · {{ t('docker.actions.freed', { size: bytes(result.freedBytes), count: result.removed.length }) }}</template>
            </p>
            <p v-if="result.error" class="dk-warn">{{ result.error }}</p>
            <ul v-if="result.skipped?.length" class="dk-small">
              <li v-for="item in result.skipped" :key="item.kind + item.name">{{ t('docker.actions.skipped', { name: item.name, reason: item.reason }) }}</li>
            </ul>
          </div>

          <div v-if="error" class="alert-error" role="alert" data-test="docker-action-error">{{ error }}</div>
          <p v-if="!canRun && !result && (!request || request.status === 'pending')" class="text-dim dk-small" data-test="docker-action-desktop-only">{{ t('docker.actions.desktopOnly') }}</p>
        </div>

        <div class="modal-footer">
          <template v-if="result || (request && request.status !== 'pending')">
            <button class="btn sm" type="button" @click="close">{{ t('docker.actions.close') }}</button>
          </template>
          <template v-else>
            <button v-if="request" class="btn sm" type="button" :disabled="busy" data-test="docker-action-reject" @click="reject">{{ t('docker.requests.reject') }}</button>
            <button v-else class="btn sm" type="button" @click="close">{{ t('docker.actions.cancel') }}</button>
            <button class="btn sm" :class="danger ? 'danger' : 'primary'" type="button" :disabled="!ready" data-test="docker-action-run" @click="run">
              {{ busy ? t('common.loading') : (request ? t('docker.requests.approve') : t(`docker.actions.confirm.${action}`)) }}
            </button>
          </template>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'

// One action on a Docker host (#198): the person's (a container action or a cleanup, run at once)
// or an agent's request (approved or rejected here). Running needs the desktop app: the server
// refuses it without the app's token.
const props = defineProps({
  show: { type: Boolean, default: false },
  profileId: { type: String, default: '' },
  action: { type: String, default: '' },
  container: { type: Object, default: null },
  request: { type: Object, default: null },
})
const emit = defineEmits(['close', 'done'])

const { t } = useI18n()
const { apiFetch } = useApi()
const KINDS = ['containers', 'images', 'volumes']
const typed = ref('')
const busy = ref(false)
const loading = ref(false)
const error = ref('')
const result = ref(null)
const preview = ref(null)
const chosen = reactive({ containers: [], images: [], volumes: [] })

const canRun = computed(() => typeof window !== 'undefined' && typeof window.kuaElectron?.desktopToken === 'function')
const action = computed(() => props.request?.action || props.action)
const target = computed(() => props.request?.target || props.container)
const items = computed(() => props.request?.items || preview.value)
const hostOf = computed(() => props.request?.profileId || props.profileId)
const danger = computed(() => ['remove', 'cleanup', 'stop'].includes(action.value))
const title = computed(() => (props.request ? t('docker.requests.title') : t(`docker.actions.title.${action.value}`)))
const keyOf = (kind, item) => (kind === 'volumes' ? item.name : item.id)
const sum = list => list.reduce((total, item) => total + (item.sizeBytes > 0 ? item.sizeBytes : 0), 0)
const chosenBytes = computed(() => (preview.value ? KINDS.reduce((total, kind) => total + sum(preview.value[kind].filter(item => chosen[kind].includes(keyOf(kind, item)))), 0) : 0))
const ready = computed(() => {
  if (busy.value || !canRun.value) return false
  if (props.request) return props.request.status === 'pending'
  if (action.value === 'remove') return typed.value === target.value?.name
  if (action.value === 'cleanup') return KINDS.some(kind => chosen[kind].length)
  return true
})
const allChosen = kind => items.value?.[kind].length > 0 && chosen[kind].length === items.value[kind].length
const chooseAll = (kind, on) => { chosen[kind] = on ? items.value[kind].map(item => keyOf(kind, item)) : [] }

function bytes(value) {
  if (!value) return '0 B'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  const power = Math.min(units.length - 1, Math.floor(Math.log(value) / Math.log(1024)))
  return `${(value / 1024 ** power).toFixed(power ? 1 : 0)} ${units[power]}`
}
const when = iso => (iso ? new Date(iso).toLocaleString() : '')

async function loadPreview() {
  loading.value = true
  try {
    preview.value = await apiFetch('/api/cloud/docker/actions/preview?action=cleanup', { headers: { 'X-Profile-Id': props.profileId } })
    // Stopped containers and untagged images are chosen; volumes hold data, so the person picks them.
    chosen.containers = preview.value.items.containers.map(item => item.id)
    chosen.images = preview.value.items.images.map(item => item.id)
    chosen.volumes = []
    preview.value = preview.value.items
  } catch (e) {
    error.value = e.message
  } finally {
    loading.value = false
  }
}

async function run() {
  busy.value = true
  error.value = ''
  try {
    const headers = { 'X-Profile-Id': hostOf.value }
    const plan = props.request
      ? await apiFetch(`/api/cloud/docker/actions/${encodeURIComponent(props.request.id)}/approve`, { method: 'POST', headers })
      : await apiFetch('/api/cloud/docker/actions/run', { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(action.value === 'cleanup'
        ? { action: 'cleanup', items: { ...chosen } }
        : { action: action.value, container: target.value.id, ...(action.value === 'remove' ? { confirm: typed.value } : {}) }) })
    result.value = { status: plan.status || plan.outcome?.status, ...plan.outcome }
    emit('done', plan)
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}

async function reject() {
  busy.value = true
  error.value = ''
  try {
    const plan = await apiFetch(`/api/cloud/docker/actions/${encodeURIComponent(props.request.id)}/reject`, { method: 'POST', headers: { 'X-Profile-Id': hostOf.value } })
    emit('done', plan)
    emit('close')
  } catch (e) {
    error.value = e.message
  } finally {
    busy.value = false
  }
}

function close() { emit('close') }

watch(() => props.show, open => {
  if (!open) return
  typed.value = ''
  error.value = ''
  result.value = null
  preview.value = null
  if (!props.request && props.action === 'cleanup') loadPreview()
  nextTick(() => createIcons({ icons }))
}, { immediate: true })
</script>

<style scoped>
.dk-action { width: min(620px, 94vw); }
.dk-action-body { display: grid; gap: 10px; max-height: 70vh; overflow: auto; }
.dk-action-body p { margin: 0; }
.dk-action-facts { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 0; }
.dk-action-facts dt { color: var(--text-dim); font-size: 12px; }
.dk-action-facts dd { margin: 0; }
.dk-action-reason { font-style: italic; }
.dk-cleanup-kind h4 { display: flex; gap: 8px; align-items: center; margin: 4px 0; font-size: 13px; }
.dk-cleanup-kind ul { list-style: none; margin: 0; padding: 0 0 0 4px; display: grid; gap: 2px; max-height: 160px; overflow: auto; }
.dk-cleanup-kind label { display: flex; gap: 6px; align-items: center; }
.dk-small { font-size: 12px; }
.dk-warn, .dk-status-partial { color: var(--yellow); }
.dk-status-applied { color: var(--green); }
.dk-status-failed, .dk-status-rejected { color: var(--red); }
.dk-action-result ul { margin: 4px 0 0; padding-left: 18px; }
</style>
