<template>
  <section class="cloud-discovery-panel">
    <header>
      <span><i :data-lucide="PROVIDER_ICON[provider] || 'cloud-cog'"></i><strong>Add {{ providerLabel }} resources</strong><small>Preview the live inventory, confirm resources, then import them atomically.</small></span>
      <button class="btn sm btn-icon" :title="`Close ${providerLabel} discovery`" @click="$emit('close')"><i data-lucide="x"></i></button>
    </header>
    <div v-if="store.discovering" class="cloud-discovery-progress" role="status" aria-live="polite"><i data-lucide="loader-2"></i><span>Reading {{ providerLabel }} inventory…</span></div>
    <label v-if="provider === 'docker'" class="cloud-discovery-host">
      <span>Host</span>
      <select v-model="dockerHost" class="ctrl-select" data-test="docker-discovery-host" :disabled="store.discovering" @change="loadPreview">
        <option v-for="host in dockerHosts" :key="host.id" :value="host.id">{{ host.name }}</option>
      </select>
    </label>
    <p v-if="provider === 'mysql'" class="cloud-discovery-note">The connections of the Databases tab, read from KUA's credential store: no server is contacted. A connection is linked to the container, VM or cloud database already on the map that serves it, and opens in the Databases viewer.</p>
    <template v-if="!preview">
      <div class="cloud-discovery-empty"><span>Architecture will read {{ READS[provider] }} for the active profile.</span><button class="btn sm primary" :disabled="store.discovering" @click="loadPreview"><i data-lucide="scan-search"></i> Preview inventory</button></div>
    </template>
    <template v-else>
      <div class="cloud-discovery-summary"><span><strong>{{ preview.nodes.length }}</strong> resources</span><span v-if="provider === 'vercel'"><strong>{{ deploymentCount }}</strong> deployments</span><span v-if="preview.failures.length" class="warning"><strong>{{ preview.failures.length }}</strong> partial reads</span><button class="btn sm" :disabled="store.discovering" @click="loadPreview"><i data-lucide="refresh-cw"></i> Refresh</button></div>
      <div class="cloud-discovery-resource-list">
        <label v-for="node in sortedNodes" :key="node.id" class="cloud-discovery-row" :class="{ 'already-in-project': node.alreadyInGraph }">
          <input v-model="selectedNodeIds" type="checkbox" :value="node.id" :disabled="node.alreadyInGraph" /><i :data-lucide="resourceIcon(node.resourceType)"></i>
          <span><strong>{{ node.name }}</strong><small>{{ resourceDetail(node) }}</small><small v-if="nativeIdentity(node)" class="native-identity" :title="nativeIdentity(node)">{{ nativeIdentity(node) }}</small></span><span v-if="node.alreadyInGraph" class="already-badge">{{ alreadyAddedLabel(t, store.linkedApplication) }}</span><span v-else class="resource-state">{{ resourceState(node) }}</span>
        </label>
      </div>
      <footer><span>{{ selectedNodeIds.length }} selected</span><button class="btn sm primary" :disabled="store.saving || !selectedNodeIds.length" @click="importResources"><i :data-lucide="store.saving ? 'loader-2' : 'download'"></i>{{ store.saving ? 'Importing…' : 'Add to diagram' }}</button></footer>
    </template>
  </section>
</template>

<script setup>
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { createIcons, icons } from 'lucide'
import { useArchitectureStore } from '../../stores/useArchitectureStore'
import { useI18n } from '../../composables/useI18n'
import { alreadyAddedLabel, nativeIdentity } from '../../lib/discoveryMembership'
import { useApi } from '../../composables/useApi'

const props = defineProps({ provider: { type: String, required: true } })
const emit = defineEmits(['close', 'imported'])
const store = useArchitectureStore()
const { t } = useI18n()
const { apiFetch } = useApi()
const selectedNodeIds = ref([])
const PROVIDER_ICON = { gcp: 'cloud-cog', vercel: 'triangle', proxmox: 'server', docker: 'container', mysql: 'database' }
const READS = { gcp: 'Cloud Run services and Cloud Functions', vercel: 'projects and their latest deployments', proxmox: 'nodes, VMs, containers and storage of the cluster, on your network', docker: 'the engine, containers, Compose projects, volumes in use and user networks of the host', mysql: 'the connections of the Databases tab' }
const PROXMOX_TYPES = { 'proxmox-node': ['server', 'Node'], 'proxmox-qemu': ['monitor', 'VM'], 'proxmox-lxc': ['box', 'Container'], 'proxmox-storage': ['hard-drive', 'Storage'] }
const DOCKER_TYPES = { 'docker-host': ['server', 'Engine'], 'docker-container': ['box', 'Container'], 'docker-compose': ['layers', 'Compose project'], 'docker-volume': ['hard-drive', 'Volume'], 'docker-network': ['network', 'Network'] }
const preview = computed(() => ({ gcp: store.gcpPreview, vercel: store.vercelPreview, proxmox: store.proxmoxPreview, docker: store.dockerPreview, mysql: store.databasePreview })[props.provider])
const providerLabel = computed(() => ({ gcp: 'GCP', vercel: 'Vercel', proxmox: 'Proxmox VE', docker: 'Docker', mysql: 'database' })[props.provider] || props.provider)
// Docker (#197): any host can be added to any map; the first one unless the map's profile is a host.
const dockerHosts = ref([])
const dockerHost = ref('')
const sortedNodes = computed(() => (preview.value?.nodes || []).slice().sort((left, right) => left.name.localeCompare(right.name)))
const deploymentCount = computed(() => (preview.value?.nodes || []).reduce((sum, node) => sum + (node.deployments?.length || 0), 0))
async function loadPreview() { selectedNodeIds.value = []; if (props.provider === 'docker' && !dockerHost.value) return; const result = await store.previewCloudResources(props.provider, props.provider === 'docker' ? { profileId: dockerHost.value } : {}); if (result) selectedNodeIds.value = result.nodes.filter(node => !node.alreadyInGraph).map(node => node.id); refreshIcons() }
async function importResources() { const graph = await store.importCloudResources({ provider: props.provider, selectedNodeIds: selectedNodeIds.value, ...(props.provider === 'docker' ? { profileId: dockerHost.value } : {}) }); if (graph) { selectedNodeIds.value = []; emit('imported', graph); refreshIcons() } }
function resourceIcon(type) { return PROXMOX_TYPES[type]?.[0] || DOCKER_TYPES[type]?.[0] || (type === 'database-connection' ? 'database' : '') || (type === 'gcp-function' ? 'square-function' : type === 'vercel-project' ? 'triangle' : 'cloud-cog') }
function resourceDetail(node) { if (DOCKER_TYPES[node.resourceType]) return [DOCKER_TYPES[node.resourceType][1], node.image, node.composeProject ? `${node.composeProject}/${node.composeService || '—'}` : '', node.ports?.join(', '), node.resourceType === 'docker-host' ? [node.engine, node.version].filter(Boolean).join(' ') : '', node.resourceType === 'docker-compose' ? `${node.running}/${node.total} running` : ''].filter(Boolean).join(' · '); if (node.resourceType === 'database-connection') return [node.engine, node.endpoint || node.file, node.transport !== 'direct' ? `via ${node.transport}` : '', node.cloudResources?.length ? 'imported from the cloud' : ''].filter(Boolean).join(' · '); if (PROXMOX_TYPES[node.resourceType]) return [PROXMOX_TYPES[node.resourceType][1], node.vmid ? `#${node.vmid}` : '', node.resourceType === 'proxmox-node' ? node.version : node.node, node.usedPercent != null ? `${node.usedPercent}% used` : ''].filter(Boolean).join(' · '); if (node.resourceType === 'vercel-project') return [node.framework, node.region, node.deployments?.length ? `${node.deployments.length} deployments` : 'no deployments'].filter(Boolean).join(' · '); return [node.resourceType === 'gcp-cloud-run' ? 'Cloud Run' : 'Cloud Function', node.region, node.runtime].filter(Boolean).join(' · ') }
function resourceState(node) { return node.latestDeployment?.state || node.state || node.status || 'discovered' }
function refreshIcons() { nextTick(() => createIcons({ icons })) }
watch(preview, value => { if (!value) selectedNodeIds.value = []; refreshIcons() })
onMounted(async () => {
  if (props.provider === 'docker') {
    try { dockerHosts.value = (await apiFetch('/api/cloud/docker/hosts')).hosts || [] } catch { dockerHosts.value = [] }
    dockerHost.value = dockerHosts.value.find(host => host.id === store.selectedProject?.profileId)?.id || dockerHosts.value[0]?.id || ''
  }
  await loadPreview(); refreshIcons()
})
</script>

<style scoped>
.cloud-discovery-panel { margin-bottom: 12px; border: 1px solid var(--border); border-radius: 6px; background: var(--bg-panel); overflow: hidden; }
.cloud-discovery-panel > header, .cloud-discovery-summary, .cloud-discovery-panel footer { padding: 10px 12px; display: flex; align-items: center; gap: 10px; border-bottom: 1px solid var(--border); }
.cloud-discovery-panel > header { justify-content: space-between; }.cloud-discovery-panel > header > span { display: flex; align-items: center; gap: 8px; }.cloud-discovery-panel > header > span > span { display: flex; flex-direction: column; }
.cloud-discovery-panel header small, .cloud-discovery-summary span, .cloud-discovery-row small, .cloud-discovery-empty, .cloud-discovery-panel footer { color: var(--text-dim); }
.cloud-discovery-progress, .cloud-discovery-empty { min-height: 52px; padding: 12px; display: flex; align-items: center; gap: 10px; }.cloud-discovery-progress { color: #2f81f7; border-bottom: 1px solid var(--border); }.cloud-discovery-progress > i { animation: spin .9s linear infinite; }.cloud-discovery-empty { justify-content: space-between; }
.cloud-discovery-summary strong { color: var(--text); }.cloud-discovery-summary .btn { margin-left: auto; }.cloud-discovery-summary .warning { color: #d29922; }.cloud-discovery-resource-list { max-height: 300px; overflow: auto; }
.cloud-discovery-row { min-height: 50px; padding: 8px 12px; display: flex; align-items: center; gap: 10px; border-bottom: 1px solid var(--border); cursor: pointer; }.cloud-discovery-row:hover { background: var(--bg-hover); }.cloud-discovery-row > span:not(.already-badge):not(.resource-state) { display: flex; flex: 1; min-width: 0; flex-direction: column; }.cloud-discovery-row > i { width: 17px; height: 17px; color: #2f81f7; }.cloud-discovery-row strong { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }.resource-state, .already-badge { font-size: 10px; text-transform: capitalize; }.already-badge { color: var(--text-dim); text-transform: none; }.cloud-discovery-row.already-in-project { opacity: .65; cursor: default; }
.cloud-discovery-panel footer { justify-content: space-between; border-bottom: 0; font-size: 11px; } @keyframes spin { to { transform: rotate(360deg); } } @media (max-width: 650px) { .cloud-discovery-empty { align-items: flex-start; flex-direction: column; } }
.cloud-discovery-host { padding: 8px 12px; display: flex; align-items: center; gap: 8px; border-bottom: 1px solid var(--border); font-size: 12px; color: var(--text-dim); }
.cloud-discovery-note { margin: 0; padding: 8px 12px; border-bottom: 1px solid var(--border); font-size: 11px; color: var(--text-dim); }
.native-identity { display: block; max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-family: monospace; font-size: 10px; color: var(--text-dim); }
</style>
