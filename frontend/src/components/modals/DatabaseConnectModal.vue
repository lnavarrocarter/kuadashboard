<template>
  <Teleport to="body">
    <div v-if="show" class="modal-overlay" @mousedown.self="$emit('close')">
      <div class="modal-box db-connect" data-test="db-connect">
        <div class="modal-header">
          <span><i data-lucide="database"></i> {{ isEdit ? t('databases.connect.editTitle') : t('databases.connect.title') }}</span>
          <button class="btn-close" :aria-label="t('databases.connect.close')" @click="$emit('close')">✕</button>
        </div>

        <div class="modal-body db-body">
          <div class="db-row">
            <label class="field-label db-grow">
              <span class="db-label">{{ t('databases.connect.name') }}</span>
              <input v-model="form.name" class="ctrl-input" :placeholder="t('databases.connect.namePlaceholder')" data-test="db-name" />
            </label>
            <label class="field-label db-grow">
              <span class="db-label">{{ t('databases.connect.group') }}</span>
              <input v-model="form.group" class="ctrl-input" list="db-groups" :placeholder="t('databases.connect.groupPlaceholder')" data-test="db-group" />
              <datalist id="db-groups"><option v-for="group in groups" :key="group" :value="group" /></datalist>
            </label>
          </div>

          <div class="field-label">{{ t('databases.connect.serverType') }}</div>
          <div class="db-engines" role="radiogroup" :aria-label="t('databases.connect.serverType')">
            <button v-for="engine in ENGINES" :key="engine.id" type="button" role="radio"
              :class="['db-engine', { active: form.engine === engine.id }]" :aria-checked="form.engine === engine.id"
              :disabled="!engine.ready || (isEdit && !MYSQL_FAMILY.has(engine.id))" :title="engine.ready ? engine.label : t('databases.connect.soon', { issue: engine.issue })"
              :data-test="`db-engine-${engine.id}`" @click="chooseEngine(engine.id)">
              <i :data-lucide="engine.icon"></i> {{ engine.label }}
              <small v-if="!engine.ready" class="db-soon">{{ t('databases.connect.soonShort') }}</small>
            </button>
          </div>

          <div class="db-seg db-tabs" role="tablist">
            <button v-for="tab in TABS" :key="tab.id" type="button" role="tab" :aria-selected="activeTab === tab.id"
              :class="['db-seg-btn', { active: activeTab === tab.id }]" :data-test="`db-tab-${tab.id}`" @click="activeTab = tab.id">
              <i :data-lucide="tab.icon"></i> {{ t(tab.labelKey) }}
            </button>
          </div>

          <!-- Main -->
          <template v-if="activeTab === 'main'">
            <label class="db-switch">
              <input type="checkbox" v-model="useString" data-test="db-use-string" @change="onStringToggle" />
              {{ t('databases.connect.useString') }}
            </label>
            <template v-if="useString">
              <label class="field-label">
                <span class="db-label">{{ t('databases.connect.string') }}</span>
                <input v-model="connectionString" class="ctrl-input code-input" placeholder="mysql://kua_ro:password@db.example.lan:3306/shop?ssl-mode=VERIFY_IDENTITY" autocomplete="off" spellcheck="false" data-test="db-string" @input="applyString" />
              </label>
              <small v-if="stringError" class="text-red" data-test="db-string-error">{{ t(`databases.connect.stringError.${stringError}`) }}</small>
              <small v-else class="text-dim">{{ t('databases.connect.stringHint') }}</small>
            </template>
            <template v-else>
              <div class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.host') }} <span class="db-required">*</span></span>
                  <input v-model="form.host" class="ctrl-input" placeholder="127.0.0.1" :disabled="Boolean(form.socket)" data-test="db-host" />
                </label>
                <div class="field-label db-port">
                  <span class="db-label">{{ t('databases.connect.port') }}</span>
                  <div class="db-stepper">
                    <button type="button" class="btn btn-sm" :aria-label="t('databases.connect.portDown')" :disabled="Boolean(form.socket)" @click="stepPort(-1)">−</button>
                    <input v-model="form.port" class="ctrl-input" inputmode="numeric" :placeholder="String(defaultPort)" :disabled="Boolean(form.socket)" data-test="db-port" />
                    <button type="button" class="btn btn-sm" :aria-label="t('databases.connect.portUp')" :disabled="Boolean(form.socket)" @click="stepPort(1)">+</button>
                  </div>
                </div>
              </div>
              <div class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.user') }} <span class="db-required">*</span></span>
                  <input v-model="form.user" class="ctrl-input" placeholder="kua_ro" autocomplete="off" data-test="db-user" />
                </label>
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.password') }}</span>
                  <input v-model="form.password" class="ctrl-input" type="password" autocomplete="new-password" :placeholder="stored.MYSQL_PASSWORD ? t('databases.connect.keepPassword') : ''" data-test="db-password" />
                </label>
              </div>
              <div class="db-row">
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.database') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                  <input v-model="form.database" class="ctrl-input" placeholder="shop" data-test="db-database" />
                </label>
                <label class="field-label db-grow">
                  <span class="db-label">{{ t('databases.connect.socket') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
                  <input v-model="form.socket" class="ctrl-input code-input" placeholder="/var/run/mysqld/mysqld.sock" data-test="db-socket" />
                </label>
              </div>
              <small class="text-dim">{{ t('databases.connect.userHint') }}</small>
            </template>
            <div class="field-label">
              TLS
              <div class="db-seg" data-test="db-tls-modes">
                <button v-for="mode in TLS_MODES" :key="mode" type="button" :class="['db-seg-btn', { active: form.tls === mode }]" :disabled="Boolean(form.socket)" :data-test="`db-tls-${mode}`" @click="form.tls = mode">{{ t(`mysql.tls.${mode}`) }}</button>
              </div>
              <small class="text-dim">{{ form.socket ? t('databases.connect.socketPlain') : t(`mysql.tls.${form.tls}Hint`) }}</small>
            </div>
            <label v-if="form.tls !== 'off' && !form.socket" class="field-label">
              {{ t('databases.connect.ca') }} <small v-if="form.tls === 'verify'" class="text-dim">{{ t('databases.connect.optional') }}</small>
              <textarea v-model="form.ca" class="ctrl-input code-input" rows="3" placeholder="-----BEGIN CERTIFICATE-----" data-test="db-ca" />
            </label>
          </template>

          <!-- Tunnels and proxies arrive with #545 -->
          <div v-else-if="TRANSPORT_TABS.has(activeTab)" class="gcloud-info-box" data-test="db-transport-soon">
            {{ t('databases.connect.transportSoon', { issue: 545 }) }}
          </div>

          <!-- Agents -->
          <template v-else-if="activeTab === 'agents'">
            <div class="db-row">
              <label class="field-label db-grow">
                <span class="db-label">{{ t('mysql.form.environment') }}</span>
                <select v-model="form.environment" class="ctrl-select" data-test="db-environment">
                  <option value="development">{{ t('mysql.form.env.development') }}</option>
                  <option value="staging">{{ t('mysql.form.env.staging') }}</option>
                  <option value="production">{{ t('mysql.form.env.production') }}</option>
                </select>
              </label>
              <label class="field-label db-grow">
                <span class="db-label">{{ t('mysql.policy.title') }}</span>
                <select v-model="form.level" class="ctrl-select" data-test="db-level">
                  <option v-for="level in ['0', '1', '2', '3']" :key="level" :value="level">{{ level }} · {{ t(`mysql.policy.level.${level}`) }}</option>
                </select>
              </label>
            </div>
            <small class="text-dim">{{ t('databases.connect.levelHint') }}</small>
            <label class="field-label">
              <span class="db-label">{{ t('mysql.form.agentSchemas') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
              <input v-model="form.agentSchemas" class="ctrl-input" placeholder="shop, crm" data-test="db-agent-schemas" />
              <small class="text-dim">{{ t('mysql.form.agentSchemasHint') }}</small>
            </label>
            <label class="field-label">
              <span class="db-label">{{ t('mysql.form.maskColumns') }} <small class="text-dim">{{ t('databases.connect.optional') }}</small></span>
              <input v-model="form.maskColumns" class="ctrl-input" placeholder="salary, diagnosis" data-test="db-mask-columns" />
              <small class="text-dim">{{ t('mysql.form.maskColumnsHint') }}</small>
            </label>
            <div class="field-label">{{ t('mysql.form.writer') }}</div>
            <small class="text-dim">{{ t('mysql.form.writerHint') }}</small>
            <div class="db-row">
              <label class="field-label db-grow">
                <span class="db-label">{{ t('databases.connect.writeUser') }}</span>
                <input v-model="form.writeUser" class="ctrl-input" autocomplete="off" placeholder="kua_rw" data-test="db-write-user" />
              </label>
              <label class="field-label db-grow">
                <span class="db-label">{{ t('databases.connect.writePassword') }}</span>
                <input v-model="form.writePassword" class="ctrl-input" type="password" autocomplete="new-password" :placeholder="stored.MYSQL_WRITE_PASSWORD ? t('databases.connect.keepPassword') : ''" data-test="db-write-password" />
              </label>
            </div>
            <label class="db-switch">
              <input type="checkbox" v-model="form.allowDdl" data-test="db-allow-ddl" /> {{ t('mysql.form.allowDdl') }}
            </label>
          </template>

          <!-- Test result -->
          <div v-if="testing" class="db-result text-dim" data-test="db-testing"><i data-lucide="loader"></i> {{ t('databases.connect.testing') }}</div>
          <div v-else-if="result" :class="['db-result', result.ok ? 'ok' : 'bad']" data-test="db-result">
            <template v-if="result.ok">
              <strong>{{ t('databases.connect.ok', { version: result.version, ms: result.latencyMs }) }}</strong>
              <span>{{ result.performanceSchema === false ? t('databases.connect.psOff') : result.performanceSchema ? t('databases.connect.psOn') : '' }}</span>
              <span v-if="result.writer" :class="result.writer.ok ? '' : 'text-red'">{{ result.writer.ok ? t('databases.connect.writerOk') : t('databases.connect.writerBad', { error: result.writer.error }) }}</span>
              <details v-if="result.grants?.length">
                <summary>{{ t('databases.connect.grants', { n: result.grants.length }) }}</summary>
                <pre class="db-grants">{{ result.grants.join('\n') }}</pre>
              </details>
            </template>
            <template v-else>
              <strong>{{ t(`databases.connect.failed.${FAILURE_KINDS.has(result.code) ? result.code : 'failed'}`) }}</strong>
              <span>{{ result.error }}</span>
            </template>
          </div>
          <div v-if="saveError" class="db-result bad" data-test="db-save-error">{{ saveError }}</div>
        </div>

        <div class="modal-footer">
          <button class="btn" :disabled="busy || !canTest" data-test="db-test" @click="test()"><i data-lucide="plug-zap"></i> {{ t('databases.connect.test') }}</button>
          <span class="db-spacer"></span>
          <button class="btn" :disabled="busy || !canSave" data-test="db-save" @click="save(false)"><i data-lucide="save"></i> {{ t('databases.connect.save') }}</button>
          <button class="btn primary" :disabled="busy || !canSave" data-test="db-connect-button" @click="save(true)"><i data-lucide="plug"></i> {{ t('databases.connect.connect') }}</button>
          <button class="btn" data-test="db-close" @click="$emit('close')"><i data-lucide="x"></i> {{ t('databases.connect.close') }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup>
// The connect dialog of the Databases tab (#544, epic #552): name, group, server type and the
// connection by fields or URL, tested before it is saved. MySQL and MariaDB today; the other
// engines of the epic appear as coming soon. Raising what agents may do still needs the desktop
// app (#539): the server answers DESKTOP_REQUIRED and the dialog shows it.
import { computed, nextTick, reactive, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useApi } from '../../composables/useApi'
import { useI18n } from '../../composables/useI18n'
import { useEnvStore } from '../../stores/useEnvStore'
import { buildConnectionString, parseConnectionString } from '../../utils/connectionString'

const props = defineProps({
  show: { type: Boolean, default: false },
  // The id of the connection to edit; empty to create one.
  profileId: { type: String, default: '' },
})
const emit = defineEmits(['close', 'saved', 'connect'])

const { t } = useI18n()
const { apiFetch } = useApi()
const envStore = useEnvStore()

const ENGINES = [
  { id: 'mysql', label: 'MySQL', icon: 'database', ready: true, port: 3306 },
  { id: 'mariadb', label: 'MariaDB', icon: 'database', ready: true, port: 3306 },
  { id: 'postgres', label: 'PostgreSQL', icon: 'database', ready: false, issue: 546 },
  { id: 'redis', label: 'Redis', icon: 'layers', ready: false, issue: 547 },
  { id: 'mongodb', label: 'MongoDB', icon: 'leaf', ready: false, issue: 548 },
  { id: 'sqlite', label: 'SQLite', icon: 'file', ready: false, issue: 549 },
  { id: 'dynamodb', label: 'DynamoDB', icon: 'table', ready: false, issue: 550 },
  { id: 'firestore', label: 'Firestore', icon: 'flame', ready: false, issue: 550 },
]
const MYSQL_FAMILY = new Set(['mysql', 'mariadb'])
const TABS = [
  { id: 'main', icon: 'settings', labelKey: 'databases.connect.tab.main' },
  { id: 'ssh', icon: 'terminal', labelKey: 'databases.connect.tab.ssh' },
  { id: 'socks', icon: 'shuffle', labelKey: 'databases.connect.tab.socks' },
  { id: 'http', icon: 'globe', labelKey: 'databases.connect.tab.http' },
  { id: 'agents', icon: 'bot', labelKey: 'databases.connect.tab.agents' },
]
const TRANSPORT_TABS = new Set(['ssh', 'socks', 'http'])
const TLS_MODES = ['verify', 'verify-ca', 'off']
const FAILURE_KINDS = new Set(['invalid_credentials', 'unreachable', 'timeout', 'tls', 'invalid_profile', 'forbidden'])

const blank = () => ({
  name: '', group: '', engine: 'mysql', host: '', port: '', user: '', password: '', database: '', socket: '', tls: 'verify', ca: '',
  environment: 'development', level: '0', agentSchemas: '', maskColumns: '', writeUser: '', writePassword: '', allowDdl: false,
})
const form = reactive(blank())
const stored = reactive({ MYSQL_PASSWORD: false, MYSQL_WRITE_PASSWORD: false })
let original = {}
const activeTab = ref('main')
const useString = ref(false)
const connectionString = ref('')
const stringError = ref('')
const testing = ref(false)
const saving = ref(false)
const result = ref(null)
const saveError = ref('')

const isEdit = computed(() => Boolean(props.profileId))
const busy = computed(() => testing.value || saving.value)
const defaultPort = computed(() => ENGINES.find(engine => engine.id === form.engine)?.port || 3306)
const groups = computed(() => [...new Set(envStore.profiles.map(profile => profile.category).filter(Boolean))].sort())
const canTest = computed(() => Boolean((form.host.trim() || form.socket.trim()) && form.user.trim() && !stringError.value))
const canSave = computed(() => Boolean(form.name.trim() && canTest.value))

function chooseEngine(id) {
  form.engine = id
}
function stepPort(delta) {
  const current = Number.parseInt(form.port, 10) || defaultPort.value
  form.port = String(Math.min(65535, Math.max(1, current + delta)))
}
function applyString() {
  try {
    const fields = parseConnectionString(connectionString.value)
    stringError.value = ''
    Object.assign(form, {
      engine: fields.engine, host: fields.host, port: fields.port, user: fields.user, database: fields.database, socket: fields.socket,
      ...(fields.password ? { password: fields.password } : {}),
      ...(fields.tls ? { tls: fields.tls } : {}),
    })
  } catch (error) {
    stringError.value = ['empty', 'scheme', 'host'].includes(error.message) ? error.message : 'invalid'
  }
}
function onStringToggle() {
  stringError.value = ''
  if (useString.value) connectionString.value = form.host || form.socket ? buildConnectionString(form) : ''
}

/** The profile keys of the form; on edit, only what changed, and never a blank password. */
function keysOf() {
  const keys = {
    DB_ENGINE: form.engine,
    MYSQL_HOST: form.socket.trim() ? '' : form.host.trim(),
    MYSQL_PORT: form.socket.trim() ? '' : String(form.port || '').trim(),
    MYSQL_USER: form.user.trim(),
    MYSQL_SOCKET: form.socket.trim(),
    MYSQL_DATABASE: form.database.trim(),
    MYSQL_TLS: form.socket.trim() ? 'off' : form.tls,
    MYSQL_CA_PEM: form.tls !== 'off' && !form.socket.trim() ? form.ca.trim() : '',
    MYSQL_ENVIRONMENT: form.environment,
    MYSQL_AI_LEVEL: form.level,
    MYSQL_AGENT_SCHEMAS: form.agentSchemas.trim(),
    MYSQL_MASK_COLUMNS: form.maskColumns.trim(),
    MYSQL_WRITE_USER: form.writeUser.trim(),
    MYSQL_ALLOW_DDL: form.allowDdl ? 'true' : 'false',
  }
  if (form.password) keys.MYSQL_PASSWORD = form.password
  if (form.writePassword) keys.MYSQL_WRITE_PASSWORD = form.writePassword
  if (!isEdit.value) return Object.fromEntries(Object.entries(keys).filter(([, value]) => value !== ''))
  return Object.fromEntries(Object.entries(keys).filter(([key, value]) => String(original[key] ?? '') !== value))
}

async function test() {
  testing.value = true
  result.value = null
  saveError.value = ''
  try {
    const keys = keysOf()
    const body = isEdit.value ? { profileId: props.profileId, keys } : { keys }
    result.value = await apiFetch('/api/cloud/mysql/test', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
  } catch (error) {
    result.value = { ok: false, error: error.message, code: 'failed' }
  } finally {
    testing.value = false
    refreshIcons()
  }
  return result.value
}

/** Saves the connection; with connect, tests it first and saves only when it answers. */
async function save(connect) {
  saveError.value = ''
  if (connect) {
    const tested = await test()
    if (!tested?.ok) return
  }
  saving.value = true
  try {
    const payload = { name: form.name.trim(), category: form.group.trim(), keys: keysOf() }
    const savedProfile = isEdit.value
      ? await envStore.updateProfile(props.profileId, payload)
      : await envStore.createProfile({ ...payload, provider: 'mysql' })
    if (!savedProfile) {
      saveError.value = envStore.error || t('databases.connect.saveFailed')
      return
    }
    emit(connect ? 'connect' : 'saved', savedProfile.id)
  } finally {
    saving.value = false
  }
}

async function load() {
  Object.assign(form, blank())
  Object.assign(stored, { MYSQL_PASSWORD: false, MYSQL_WRITE_PASSWORD: false })
  original = {}
  activeTab.value = 'main'
  useString.value = false
  connectionString.value = ''
  stringError.value = ''
  result.value = null
  saveError.value = ''
  if (!props.profileId) return refreshIcons()
  const profile = envStore.profiles.find(item => item.id === props.profileId)
  form.name = profile?.name || ''
  form.group = profile?.category || ''
  try {
    const data = await apiFetch('/api/cloud/mysql/connection', { headers: { 'X-Profile-Id': props.profileId } })
    const settings = data.settings || {}
    original = { ...settings }
    Object.assign(stored, data.stored || {})
    Object.assign(form, {
      engine: MYSQL_FAMILY.has(settings.DB_ENGINE) ? settings.DB_ENGINE : 'mysql',
      host: settings.MYSQL_HOST || '', port: settings.MYSQL_PORT || '', user: settings.MYSQL_USER || '',
      database: settings.MYSQL_DATABASE || '', socket: settings.MYSQL_SOCKET || '',
      tls: TLS_MODES.includes(String(settings.MYSQL_TLS || '').toLowerCase()) ? String(settings.MYSQL_TLS).toLowerCase() : 'verify',
      ca: settings.MYSQL_CA_PEM || '',
      environment: settings.MYSQL_ENVIRONMENT || 'development', level: settings.MYSQL_AI_LEVEL || '0',
      agentSchemas: settings.MYSQL_AGENT_SCHEMAS || '', maskColumns: settings.MYSQL_MASK_COLUMNS || '',
      writeUser: settings.MYSQL_WRITE_USER || '', allowDdl: ['1', 'true', 'yes'].includes(String(settings.MYSQL_ALLOW_DDL || '').toLowerCase()),
    })
    // What the form shows for a key that was never stored counts as unchanged.
    for (const [key, value] of Object.entries({ MYSQL_TLS: form.tls, MYSQL_ENVIRONMENT: form.environment, MYSQL_AI_LEVEL: form.level, MYSQL_ALLOW_DDL: form.allowDdl ? 'true' : 'false', DB_ENGINE: form.engine })) {
      if (original[key] === undefined) original[key] = value
    }
  } catch (error) {
    saveError.value = error.message
  }
  refreshIcons()
}

function refreshIcons() {
  nextTick(() => createIcons({ icons }))
}

watch(() => [props.show, props.profileId], ([show]) => { if (show) load() }, { immediate: true })
watch(activeTab, refreshIcons)

defineExpose({ form, keysOf })
</script>

<style scoped>
.db-connect { width: min(760px, 96vw); max-height: 92vh; display: flex; flex-direction: column; }
.db-body { display: flex; flex-direction: column; gap: 12px; }
.db-row { display: flex; gap: 12px; flex-wrap: wrap; }
.db-grow { flex: 1 1 220px; }
.db-port { flex: 0 0 170px; }
.db-stepper { display: flex; gap: 4px; align-items: center; }
.db-stepper input { text-align: center; }
.db-required { color: var(--red, #f87171); }
.db-engines { display: flex; flex-wrap: wrap; gap: 6px; }
.db-engine { display: inline-flex; align-items: center; gap: 6px; padding: 5px 10px; border: 1px solid var(--border); border-radius: 6px; background: transparent; color: var(--text); cursor: pointer; font-size: 13px; }
.db-engine :deep(svg) { width: 14px; height: 14px; }
.db-engine.active { border-color: var(--accent, #0ea5e9); background: color-mix(in srgb, var(--accent, #0ea5e9) 18%, transparent); }
.db-engine:disabled { opacity: .45; cursor: not-allowed; }
.db-soon { font-size: 10px; opacity: .8; }
.db-tabs :deep(svg) { width: 13px; height: 13px; vertical-align: -2px; }
.db-switch { display: inline-flex; gap: 8px; align-items: center; font-size: 13px; }
.db-result { display: flex; flex-direction: column; gap: 4px; padding: 8px 10px; border-radius: 6px; border: 1px solid var(--border); font-size: 13px; }
.db-result.ok { border-color: color-mix(in srgb, var(--green, #22c55e) 60%, transparent); }
.db-result.bad { border-color: color-mix(in srgb, var(--red, #ef4444) 60%, transparent); }
.db-grants { margin: 4px 0 0; font-size: 11px; white-space: pre-wrap; max-height: 140px; overflow: auto; }
.db-spacer { flex: 1; }
.modal-header { display: flex; align-items: center; justify-content: space-between; }
.modal-header .btn-close { margin-left: auto; }
.db-label { display: inline-flex; align-items: baseline; gap: 6px; }
.db-seg { display: inline-flex; flex-wrap: wrap; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; align-self: flex-start; }
.db-seg-btn { display: inline-flex; align-items: center; gap: 5px; padding: 5px 12px; background: transparent; color: var(--text-dim, #94a3b8); border: 0; border-right: 1px solid var(--border); cursor: pointer; font-size: 13px; }
.db-seg-btn:last-child { border-right: 0; }
.db-seg-btn:hover:not(:disabled) { color: var(--text); }
.db-seg-btn.active { background: color-mix(in srgb, var(--accent, #0ea5e9) 22%, transparent); color: var(--text); }
.db-seg-btn:disabled { opacity: .45; cursor: not-allowed; }
.modal-header :deep(svg) { width: 16px; height: 16px; vertical-align: -3px; }
</style>
