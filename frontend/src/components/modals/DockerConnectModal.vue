<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @mousedown.self="$emit('close')">
      <div class="modal-box dk-connect" data-test="docker-connect">
        <div class="modal-header">
          <span><i data-lucide="container"></i> {{ profileId ? t('docker.connect.editTitle') : t('docker.connect.title') }}</span>
          <button class="btn-close" :aria-label="t('docker.detail.close')" @click="$emit('close')">✕</button>
        </div>

        <div class="modal-body dk-body">
          <label class="field-label">
            <span>{{ t('docker.connect.name') }}</span>
            <input v-model="name" class="ctrl-input" :placeholder="t('docker.connect.namePlaceholder')" data-test="docker-name" />
          </label>

          <div class="auth-mode-tabs">
            <button v-for="mode in ['local', 'ssh', 'tcp']" :key="mode" type="button" :class="['auth-mode-tab', { active: keys.DOCKER_TRANSPORT === mode }]" :data-test="`docker-transport-${mode}`" @click="setTransport(mode)">{{ t(`docker.connect.transport.${mode}`) }}</button>
          </div>
          <p class="text-dim dk-help">{{ t(`docker.connect.help.${keys.DOCKER_TRANSPORT}`) }}</p>

          <template v-if="keys.DOCKER_TRANSPORT === 'local'">
            <div class="dk-sockets" data-test="docker-sockets">
              <label class="dk-socket">
                <input v-model="keys.DOCKER_SOCKET" type="radio" value="" /> {{ t('docker.connect.auto') }}
              </label>
              <label v-for="s in shownSockets" :key="s.socket" class="dk-socket">
                <input v-model="keys.DOCKER_SOCKET" type="radio" :value="s.socket" :disabled="s.state !== 'ok'" />
                <code>{{ s.socket }}</code>
                <span :class="['dk-sstate', s.state]">{{ t(`docker.connect.socket.${s.state}`) }}<template v-if="s.engine"> · {{ s.engine }} {{ s.version }}</template></span>
              </label>
              <button type="button" class="btn sm" :disabled="detecting" @click="detect">{{ detecting ? t('common.loading') : t('docker.connect.detect') }}</button>
            </div>
            <div v-if="deniedAccess?.fixes?.length" class="dk-access" data-test="docker-access">
              <p>{{ deniedAccess.group ? t('docker.access.introGroup', { socket: deniedAccess.socket, group: deniedAccess.group }) : t('docker.access.intro', { socket: deniedAccess.socket }) }}</p>
              <div v-for="fix in deniedAccess.fixes" :key="fix.kind" class="dk-fix">
                <span>{{ t(`docker.access.${fix.kind}`) }}</span>
                <div class="dk-fix-cmd"><code>{{ fix.command }}</code><button type="button" class="btn sm" :data-test="`docker-access-copy-${fix.kind}`" @click="copyCommand(fix.command)">{{ copied === fix.command ? t('docker.access.copied') : t('docker.access.copy') }}</button></div>
                <small class="text-dim">{{ t(`docker.access.${fix.kind}Note`, { group: deniedAccess.group }) }}</small>
              </div>
              <small class="text-dim">{{ t('docker.access.never') }}</small>
            </div>
            <label class="field-label">
              <span>{{ t('docker.connect.socketPath') }}</span>
              <input v-model="keys.DOCKER_SOCKET" class="ctrl-input mono-xs" placeholder="/var/run/docker.sock · //./pipe/docker_engine" data-test="docker-socket" />
            </label>
          </template>

          <template v-else-if="keys.DOCKER_TRANSPORT === 'ssh'">
            <div class="dk-row">
              <label class="field-label dk-grow"><span>{{ t('docker.connect.sshHost') }}</span><input v-model="keys.DOCKER_SSH_HOST" class="ctrl-input" placeholder="docker-01.lan" data-test="docker-ssh-host" /></label>
              <label class="field-label dk-port"><span>{{ t('docker.connect.port') }}</span><input v-model="keys.DOCKER_SSH_PORT" class="ctrl-input" placeholder="22" /></label>
            </div>
            <label class="field-label"><span>{{ t('docker.connect.sshUser') }}</span><input v-model="keys.DOCKER_SSH_USER" class="ctrl-input" placeholder="kua" data-test="docker-ssh-user" /></label>
            <div class="auth-mode-tabs">
              <button type="button" :class="['auth-mode-tab', { active: sshAuth === 'key' }]" @click="sshAuth = 'key'">{{ t('docker.connect.key') }}</button>
              <button type="button" :class="['auth-mode-tab', { active: sshAuth === 'password' }]" @click="sshAuth = 'password'">{{ t('docker.connect.password') }}</button>
            </div>
            <template v-if="sshAuth === 'key'">
              <label class="field-label"><span>{{ t('docker.connect.privateKey') }}</span><textarea v-model="keys.DOCKER_SSH_PRIVATE_KEY" class="ctrl-input mono-xs" rows="4" :placeholder="profileId ? t('docker.connect.keepSecret') : '-----BEGIN OPENSSH PRIVATE KEY-----'" data-test="docker-ssh-key"></textarea></label>
              <label class="field-label"><span>{{ t('docker.connect.passphrase') }}</span><input v-model="keys.DOCKER_SSH_PASSPHRASE" type="password" class="ctrl-input" /></label>
            </template>
            <label v-else class="field-label"><span>{{ t('docker.connect.password') }}</span><input v-model="keys.DOCKER_SSH_PASSWORD" type="password" class="ctrl-input" :placeholder="profileId ? t('docker.connect.keepSecret') : ''" data-test="docker-ssh-password" /></label>
            <label class="field-label"><span>{{ t('docker.connect.remoteSocket') }}</span><input v-model="keys.DOCKER_SSH_SOCKET" class="ctrl-input mono-xs" placeholder="/var/run/docker.sock" /></label>
            <label class="field-label"><span>{{ t('docker.connect.hostKey') }}</span><input v-model="keys.DOCKER_SSH_HOST_KEY" class="ctrl-input mono-xs" placeholder="SHA256:…" data-test="docker-ssh-host-key" /></label>
          </template>

          <template v-else>
            <label class="field-label"><span>{{ t('docker.connect.url') }}</span><input v-model="keys.DOCKER_HOST_URL" class="ctrl-input mono-xs" placeholder="https://docker-01.lan:2376" data-test="docker-url" /></label>
            <label class="field-label"><span>{{ t('docker.connect.ca') }}</span><textarea v-model="keys.DOCKER_TLS_CA" class="ctrl-input mono-xs" rows="3" placeholder="-----BEGIN CERTIFICATE-----"></textarea></label>
            <label class="field-label"><span>{{ t('docker.connect.cert') }}</span><textarea v-model="keys.DOCKER_TLS_CERT" class="ctrl-input mono-xs" rows="3" placeholder="-----BEGIN CERTIFICATE-----"></textarea></label>
            <label class="field-label"><span>{{ t('docker.connect.tlsKey') }}</span><textarea v-model="keys.DOCKER_TLS_KEY" class="ctrl-input mono-xs" rows="3" :placeholder="profileId ? t('docker.connect.keepSecret') : '-----BEGIN PRIVATE KEY-----'"></textarea></label>
          </template>

          <label class="field-label">
            <span>{{ t('docker.connect.aiAccess') }}</span>
            <select v-model="keys.DOCKER_AI_ACCESS" class="ctrl-select" data-test="docker-ai-access">
              <option v-for="level in ['off', 'inventory', 'logs', 'actions']" :key="level" :value="level">{{ t(`docker.connect.ai.${level}`) }}</option>
            </select>
            <small class="text-dim">{{ t('docker.connect.aiHint') }}</small>
          </label>

          <div class="gcloud-info-box dk-warning">{{ t('docker.connect.rootWarning') }}</div>

          <div v-if="result" class="gcloud-info-box" data-test="docker-test-ok">{{ t('docker.connect.ok', { engine: result.engine === 'podman' ? 'Podman' : 'Docker', version: result.version, ms: result.latencyMs }) }}<template v-if="result.socket"> · <code>{{ result.socket }}</code></template></div>
          <div v-if="testError" class="alert-error" role="alert" data-test="docker-test-error">
            <span>{{ testError.message }}</span>
            <template v-if="testError.fingerprint">
              <code>{{ testError.fingerprint }}</code>
              <span class="text-dim">{{ t('docker.connect.compareKey') }}</span>
              <button type="button" class="btn sm primary" data-test="docker-pin" @click="pinHostKey">{{ t('docker.connect.pin') }}</button>
            </template>
            <div v-if="testError.access?.fixes?.length" class="dk-access" data-test="docker-access">
              <p>{{ testError.access.group ? t('docker.access.introGroup', { socket: testError.access.socket, group: testError.access.group }) : t('docker.access.intro', { socket: testError.access.socket }) }}</p>
              <div v-for="fix in testError.access.fixes" :key="fix.kind" class="dk-fix">
                <span>{{ t(`docker.access.${fix.kind}`) }}</span>
                <div class="dk-fix-cmd"><code>{{ fix.command }}</code><button type="button" class="btn sm" :data-test="`docker-access-copy-${fix.kind}`" @click="copyCommand(fix.command)">{{ copied === fix.command ? t('docker.access.copied') : t('docker.access.copy') }}</button></div>
                <small class="text-dim">{{ t(`docker.access.${fix.kind}Note`, { group: testError.access.group }) }}</small>
              </div>
              <small class="text-dim">{{ t('docker.access.never') }}</small>
            </div>
          </div>
        </div>

        <div class="modal-footer">
          <button type="button" class="btn" :disabled="testing" data-test="docker-test" @click="test">{{ testing ? t('common.loading') : t('docker.connect.test') }}</button>
          <button type="button" class="btn primary" :disabled="!name.trim() || saving" data-test="docker-save" @click="save">{{ t('docker.connect.save') }}</button>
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

// Docker hosts (#197): a local socket (detected), a remote socket over SSH, or TCP with mutual TLS.
// "Test" reads only the host's version; an unknown SSH host key is shown to compare and pin.
const props = defineProps({
  show: { type: Boolean, default: false },
  // Editing a stored host: its settings come without secrets; an empty secret keeps the stored one.
  profileId: { type: String, default: '' },
  profileName: { type: String, default: '' },
})
const emit = defineEmits(['close', 'save'])
const { t } = useI18n()
const { apiFetch } = useApi()

const EMPTY = { DOCKER_AI_ACCESS: 'inventory', DOCKER_TRANSPORT: 'local', DOCKER_SOCKET: '', DOCKER_SSH_HOST: '', DOCKER_SSH_PORT: '', DOCKER_SSH_USER: '', DOCKER_SSH_PASSWORD: '', DOCKER_SSH_PRIVATE_KEY: '', DOCKER_SSH_PASSPHRASE: '', DOCKER_SSH_HOST_KEY: '', DOCKER_SSH_SOCKET: '', DOCKER_HOST_URL: '', DOCKER_TLS_CA: '', DOCKER_TLS_CERT: '', DOCKER_TLS_KEY: '' }
const FIELDS = {
  local: ['DOCKER_SOCKET'],
  ssh: ['DOCKER_SSH_HOST', 'DOCKER_SSH_PORT', 'DOCKER_SSH_USER', 'DOCKER_SSH_PASSWORD', 'DOCKER_SSH_PRIVATE_KEY', 'DOCKER_SSH_PASSPHRASE', 'DOCKER_SSH_HOST_KEY', 'DOCKER_SSH_SOCKET'],
  tcp: ['DOCKER_HOST_URL', 'DOCKER_TLS_CA', 'DOCKER_TLS_CERT', 'DOCKER_TLS_KEY'],
}
const name = ref('')
const keys = reactive({ ...EMPTY })
const sshAuth = ref('key')
const sockets = ref([])
const detecting = ref(false)
const testing = ref(false)
const saving = ref(false)
const result = ref(null)
const testError = ref(null)

// Missing sockets are noise: only those that exist (answering or not) are listed.
const shownSockets = computed(() => sockets.value.filter(s => s.state !== 'missing'))
// A refused socket says how to get access (#619), unless another one answers (or the test already said it).
const deniedAccess = computed(() => sockets.value.some(s => s.state === 'ok') || testError.value?.access ? null : sockets.value.find(s => s.state === 'denied' && s.access?.fixes?.length)?.access || null)
const copied = ref('')
async function copyCommand(command) {
  try { await navigator.clipboard.writeText(command); copied.value = command } catch { copied.value = '' }
}

/** Only the keys of the chosen transport, without empty ones; the other auth's secret is dropped. */
function chosenKeys() {
  const out = { DOCKER_TRANSPORT: keys.DOCKER_TRANSPORT, DOCKER_AI_ACCESS: keys.DOCKER_AI_ACCESS }
  for (const key of FIELDS[keys.DOCKER_TRANSPORT]) {
    if (keys.DOCKER_TRANSPORT === 'ssh' && sshAuth.value === 'key' && key === 'DOCKER_SSH_PASSWORD') continue
    if (keys.DOCKER_TRANSPORT === 'ssh' && sshAuth.value === 'password' && ['DOCKER_SSH_PRIVATE_KEY', 'DOCKER_SSH_PASSPHRASE'].includes(key)) continue
    if (String(keys[key] || '').trim()) out[key] = key.endsWith('_KEY') || key.endsWith('_CA') || key.endsWith('_CERT') ? keys[key] : keys[key].trim()
  }
  return out
}

function setTransport(mode) {
  keys.DOCKER_TRANSPORT = mode
  result.value = null
  testError.value = null
  if (mode === 'local' && !sockets.value.length) detect()
}

async function detect() {
  detecting.value = true
  try { sockets.value = (await apiFetch('/api/cloud/docker/detect')).sockets } catch (e) { testError.value = { message: e.message } } finally { detecting.value = false }
}

async function test() {
  testing.value = true
  result.value = null
  testError.value = null
  try {
    result.value = await apiFetch('/api/cloud/docker/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys: chosenKeys(), ...(props.profileId ? { profileId: props.profileId } : {}) }) })
  } catch (e) {
    testError.value = { message: e.message, fingerprint: e.details?.code === 'host_key_unknown' || e.details?.code === 'host_key_changed' ? e.details.fingerprint : null, access: e.details?.access || null }
  } finally { testing.value = false }
}

function pinHostKey() {
  keys.DOCKER_SSH_HOST_KEY = testError.value.fingerprint
  test()
}

async function save() {
  saving.value = true
  try { emit('save', { id: props.profileId || null, name: name.value.trim(), provider: 'docker', category: 'docker', keys: chosenKeys() }) } finally { saving.value = false }
}

watch(() => props.show, async open => {
  if (!open) return
  name.value = props.profileName || ''
  Object.assign(keys, EMPTY)
  sshAuth.value = 'key'
  result.value = null
  testError.value = null
  if (props.profileId) {
    try {
      const { settings, secrets } = await apiFetch('/api/cloud/docker/connection', { headers: { 'X-Profile-Id': props.profileId } })
      Object.assign(keys, settings)
      if (secrets.includes('DOCKER_SSH_PASSWORD') && !secrets.includes('DOCKER_SSH_PRIVATE_KEY')) sshAuth.value = 'password'
    } catch (e) { testError.value = { message: e.message } }
  }
  if (keys.DOCKER_TRANSPORT === 'local') detect()
  nextTick(() => createIcons({ icons }))
}, { immediate: true })
</script>

<style scoped>
.dk-connect { width: min(620px, 96vw); }
.dk-body { display: grid; gap: 10px; }
.dk-help { margin: 0; font-size: 12px; }
.dk-row { display: flex; gap: 8px; }
.dk-grow { flex: 1; }
.dk-port { width: 90px; }
.dk-sockets { display: grid; gap: 4px; }
.dk-access { display: grid; gap: 8px; padding: 10px 12px; border: 1px solid var(--border); border-radius: 6px; font-size: 13px; }
.dk-access p { margin: 0; }
.alert-error .dk-access { color: var(--text); background: var(--bg-2, transparent); }
.dk-fix { display: grid; gap: 4px; }
.dk-fix-cmd { display: flex; gap: 8px; align-items: center; }
.dk-fix-cmd code { flex: 1; padding: 4px 6px; background: var(--bg-3, rgba(127,127,127,.12)); border-radius: 4px; user-select: all; }
.dk-socket { display: flex; gap: 8px; align-items: center; font-size: 13px; }
.dk-sstate { font-size: 12px; color: var(--text-dim); }
.dk-sstate.ok { color: var(--green); }
.dk-sstate.denied, .dk-sstate.failed { color: var(--yellow); }
.dk-warning { font-size: 12px; }
.alert-error { display: grid; gap: 6px; }
/* The same segmented tabs as the profile dialog (ProfileModal.vue), whose styles are scoped. */
.auth-mode-tabs { display: flex; gap: 4px; background: var(--bg-alt, #1e1e2e); border: 1px solid var(--border, #333); border-radius: 8px; padding: 4px; }
.auth-mode-tab { flex: 1; padding: 6px 10px; border: none; border-radius: 5px; cursor: pointer; font-size: 12px; font-weight: 500; background: transparent; color: var(--text-dim, #888); transition: background 0.15s, color 0.15s; }
.auth-mode-tab.active { background: var(--accent, #5b6ef5); color: #fff; }
.auth-mode-tab:hover:not(.active) { background: var(--bg, #2a2a3a); color: var(--text, #ddd); }
</style>
