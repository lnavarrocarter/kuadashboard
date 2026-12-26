import { computed, ref } from 'vue'
import { acceptHMRUpdate, defineStore } from 'pinia'
import { useApi } from '../composables/useApi'
import { useI18n } from '../composables/useI18n'

const { t } = useI18n()

export const useArchitectureStore = defineStore('architecture', () => {
  const { apiFetch } = useApi()
  const activeProfileId = ref(null)
  const applications = ref([])
  const selectedApplicationId = ref(null)
  const projects = ref([])
  const selectedProjectId = ref(null)
  const linkedApplication = ref(null)
  const linkedApplications = ref([])
  const registry = ref(null)
  const registryLoading = ref(false)
  const graph = ref(null)
  const snapshots = ref([])
  const changes = ref([])
  const snapshotDiff = ref(null)
  const syncPreview = ref(null)
  const syncPreviewing = ref(false)
  const syncStatesByProject = ref({})
  const applicationSyncs = ref({})
  const discoveryCatalog = ref(null)
  const discoveryPreview = ref(null)
  const kubernetesContexts = ref([])
  // Whether the Kubernetes resources of the map still exist (#239): checked when the map opens.
  const kubernetesDrift = ref(null)
  const kubernetesDriftChecking = ref(false)
  const driftChecks = new Map()
  const DRIFT_TTL_MS = 5 * 60 * 1000
  const kubernetesPreview = ref(null)
  const gcpPreview = ref(null)
  // Infrastructure Manager deployments and labels of the GCP project, like AWS stacks.
  const gcpGroups = ref(null)
  const vercelPreview = ref(null)
  const proxmoxPreview = ref(null)
  // Docker hosts and Databases connections (#197).
  const dockerPreview = ref(null)
  const databasePreview = ref(null)
  // The previews of the providers discovered through the generic cloud discovery routes.
  const CLOUD_PREVIEWS = { gcp: gcpPreview, vercel: vercelPreview, proxmox: proxmoxPreview, docker: dockerPreview, mysql: databasePreview }
  const discovering = ref(false)
  const discoveryPhase = ref(null)
  const loading = ref(false)
  const saving = ref(false)
  const error = ref(null)
  const writeConflict = ref(false)

  const selectedApplication = computed(() =>
    applications.value.find(application => application.id === selectedApplicationId.value) || null)
  const selectedProject = computed(() =>
    projects.value.find(project => project.id === selectedProjectId.value) || null)

  function beginApplicationSync(applicationId, operationId) {
    if (!applicationId || !operationId) return
    applicationSyncs.value = {
      ...applicationSyncs.value,
      [applicationId]: { ...(applicationSyncs.value[applicationId] || {}), [operationId]: true },
    }
  }

  function endApplicationSync(applicationId, operationId) {
    if (!applicationId || !operationId) return
    const operations = { ...(applicationSyncs.value[applicationId] || {}) }
    delete operations[operationId]
    const next = { ...applicationSyncs.value }
    if (Object.keys(operations).length) next[applicationId] = operations
    else delete next[applicationId]
    applicationSyncs.value = next
  }

  function isApplicationSyncing(applicationId) {
    return Object.keys(applicationSyncs.value[applicationId] || {}).length > 0
  }

  function syncStateForProject(projectId) {
    return syncStatesByProject.value[projectId] || { preview: null, previewing: false, applying: false, error: null }
  }

  function clearProjectSyncPreview(projectId) {
    updateProjectSyncState(projectId, { preview: null })
    if (selectedProjectId.value === projectId) syncPreview.value = null
  }

  function updateProjectSyncState(projectId, changes) {
    syncStatesByProject.value = {
      ...syncStatesByProject.value,
      [projectId]: { ...syncStateForProject(projectId), ...changes },
    }
  }

  function headers(json = false) {
    if (!activeProfileId.value) throw new Error(t('store.noApplicationProfile'))
    return {
      'X-Profile-Id': activeProfileId.value,
      ...(json ? { 'Content-Type': 'application/json' } : {}),
    }
  }

  function resetProjectData() {
    selectedProjectId.value = null
    linkedApplication.value = null
    linkedApplications.value = []
    registry.value = null
    graph.value = null
    snapshots.value = []
    changes.value = []
    snapshotDiff.value = null
    syncPreview.value = null
    discoveryCatalog.value = null
    discoveryPreview.value = null
    kubernetesContexts.value = []
    kubernetesDrift.value = null
    kubernetesPreview.value = null
    gcpPreview.value = null
    vercelPreview.value = null
    proxmoxPreview.value = null
    dockerPreview.value = null
    databasePreview.value = null
    discoveryPhase.value = null
  }

  function setActiveProfile(profileId) {
    const nextProfileId = profileId || null
    if (activeProfileId.value === nextProfileId) return
    activeProfileId.value = nextProfileId
    applications.value = []
    selectedApplicationId.value = null
    projects.value = []
    resetProjectData()
    error.value = null
  }

  async function loadApplications({ preserveSelection = true } = {}) {
    if (!activeProfileId.value) return []
    loading.value = true
    error.value = null
    try {
      const previous = preserveSelection ? selectedApplicationId.value : null
      applications.value = await apiFetch('/api/architecture/applications', { headers: headers() })
      selectedApplicationId.value = applications.value.some(application => application.id === previous)
        ? previous
        : null
      return applications.value
    } catch (requestError) {
      error.value = requestError.message
      return []
    } finally {
      loading.value = false
    }
  }

  async function loadApplicationCatalog() {
    loading.value = true
    error.value = null
    try {
      applications.value = await apiFetch('/api/architecture/applications/catalog')
      selectedApplicationId.value = null
      return applications.value
    } catch (requestError) {
      error.value = requestError.message
      return []
    } finally {
      loading.value = false
    }
  }

  async function loadProjects({ preserveSelection = true, applicationId = '' } = {}) {
    if (!activeProfileId.value) return []
    loading.value = true
    error.value = null
    try {
      const previous = preserveSelection ? selectedProjectId.value : null
      const params = applicationId ? `?applicationId=${encodeURIComponent(applicationId)}` : ''
      projects.value = await apiFetch(`/api/architecture/projects${params}`, { headers: headers() })
      const nextProjectId = projects.value.some(project => project.id === previous)
        ? previous
        : projects.value[0]?.id || null
      await selectProject(nextProjectId, { manageLoading: false })
      return projects.value
    } catch (requestError) {
      error.value = requestError.message
      return []
    } finally {
      loading.value = false
    }
  }

  async function selectApplication(applicationId) {
    selectedApplicationId.value = applicationId || null
    const application = selectedApplication.value
    linkedApplication.value = application
    linkedApplications.value = application ? [application] : []
    if (!application) return loadProjects({ preserveSelection: false })
    const result = await loadProjects({ preserveSelection: false, applicationId: application.id })
    linkedApplication.value = application
    linkedApplications.value = [application]
    return result
  }

  async function selectProject(projectId, { manageLoading = true } = {}) {
    selectedProjectId.value = projectId || null
    linkedApplication.value = null
    linkedApplications.value = []
    registry.value = null
    graph.value = null
    snapshots.value = []
    changes.value = []
    snapshotDiff.value = null
    syncPreview.value = null
    discoveryCatalog.value = null
    discoveryPreview.value = null
    kubernetesContexts.value = []
    kubernetesDrift.value = null
    kubernetesPreview.value = null
    gcpPreview.value = null
    vercelPreview.value = null
    proxmoxPreview.value = null
    dockerPreview.value = null
    databasePreview.value = null
    if (!selectedProjectId.value) return null
    if (manageLoading) loading.value = true
    error.value = null
    try {
      const [nextGraph, nextSnapshots, nextChanges] = await Promise.all([
        apiFetch(`/api/architecture/projects/${selectedProjectId.value}/graph`, { headers: headers() }),
        apiFetch(`/api/architecture/projects/${selectedProjectId.value}/snapshots`, { headers: headers() }),
        apiFetch(`/api/architecture/projects/${selectedProjectId.value}/changes?limit=50`, { headers: headers() }),
      ])
      graph.value = nextGraph
      snapshots.value = nextSnapshots
      changes.value = nextChanges
      try {
        const link = await apiFetch(`/api/architecture/projects/${selectedProjectId.value}/applications`, { headers: headers() })
        linkedApplications.value = Array.isArray(link) ? link : (link.applications || [])
        linkedApplication.value = linkedApplications.value[0] || null
        for (const application of linkedApplications.value) {
          if (application?.id && !applications.value.some(item => item.id === application.id)) {
            applications.value = [...applications.value, application]
          }
        }
        selectedApplicationId.value = linkedApplication.value?.id || selectedApplicationId.value
      } catch (_) {
        try {
          const link = await apiFetch(`/api/architecture/projects/${selectedProjectId.value}/application`, { headers: headers() })
          linkedApplications.value = link.application ? [link.application] : []
          linkedApplication.value = link.application || null
          if (linkedApplication.value?.id && !applications.value.some(application => application.id === linkedApplication.value.id)) {
            applications.value = [...applications.value, linkedApplication.value]
          }
          selectedApplicationId.value = linkedApplication.value?.id || selectedApplicationId.value
        } catch (_) {
          linkedApplications.value = []
          linkedApplication.value = null
        }
      }
      return nextGraph
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      if (manageLoading) loading.value = false
    }
  }

  async function loadRegistry() {
    if (!linkedApplication.value?.id) {
      registry.value = null
      return null
    }
    registryLoading.value = true
    error.value = null
    try {
      registry.value = await apiFetch(`/api/apm/applications/${linkedApplication.value.id}/registry`, { headers: headers() })
      return registry.value
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      registryLoading.value = false
    }
  }

  async function refreshSelectedProjectData() {
    if (!selectedProjectId.value) return null
    error.value = null
    try {
      const projectId = selectedProjectId.value
      const [nextGraph, nextSnapshots, nextChanges] = await Promise.all([
        apiFetch(`/api/architecture/projects/${projectId}/graph`, { headers: headers() }),
        apiFetch(`/api/architecture/projects/${projectId}/snapshots`, { headers: headers() }),
        apiFetch(`/api/architecture/projects/${projectId}/changes?limit=50`, { headers: headers() }),
      ])
      graph.value = nextGraph
      snapshots.value = nextSnapshots
      changes.value = nextChanges
      try {
        const link = await apiFetch(`/api/architecture/projects/${projectId}/applications`, { headers: headers() })
        linkedApplications.value = Array.isArray(link) ? link : (link.applications || [])
        linkedApplication.value = linkedApplications.value[0] || null
        for (const application of linkedApplications.value) {
          if (application?.id && !applications.value.some(item => item.id === application.id)) {
            applications.value = [...applications.value, application]
          }
        }
        selectedApplicationId.value = linkedApplication.value?.id || selectedApplicationId.value
      } catch (_) {
        try {
          const link = await apiFetch(`/api/architecture/projects/${projectId}/application`, { headers: headers() })
          linkedApplications.value = link.application ? [link.application] : []
          linkedApplication.value = link.application || null
          if (linkedApplication.value?.id && !applications.value.some(application => application.id === linkedApplication.value.id)) {
            applications.value = [...applications.value, linkedApplication.value]
          }
          selectedApplicationId.value = linkedApplication.value?.id || selectedApplicationId.value
        } catch (_) {
          linkedApplications.value = []
          linkedApplication.value = null
        }
      }
      return nextGraph
    } catch (requestError) {
      error.value = requestError.message
      return null
    }
  }

  async function downloadKuaApp(applicationId = linkedApplication.value?.id || selectedApplicationId.value) {
    if (!applicationId) return false
    error.value = null
    try {
      const response = await fetch(`/api/kua-apps/${encodeURIComponent(applicationId)}/export`, { headers: headers() })
      if (!response.ok) {
        const body = await response.json().catch(() => ({}))
        throw new Error(body.error || `HTTP ${response.status}`)
      }
      const blob = await response.blob()
      const disposition = response.headers.get('content-disposition') || ''
      const filename = disposition.match(/filename="([^"]+)"/)?.[1] || 'kua-app.kuaapp.json'
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a')
      anchor.href = url
      anchor.download = filename
      anchor.click()
      URL.revokeObjectURL(url)
      return true
    } catch (requestError) {
      error.value = requestError.message
      return false
    }
  }

  // What importing a bundle would do; nothing is written (#153).
  async function previewKuaApp(bundle) {
    return apiFetch('/api/kua-apps/import/preview', { method: 'POST', headers: headers(true), body: JSON.stringify(bundle) })
  }

  // A .kuaapp.json File, or a bundle already read from one.
  async function importKuaApp(source) {
    if (!source) return null
    saving.value = true
    error.value = null
    try {
      const bundle = typeof source.text === 'function' ? JSON.parse(await source.text()) : source
      const result = await apiFetch('/api/kua-apps/import', {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify(bundle),
      })
      await loadApplications({ preserveSelection: false })
      if (result.application?.id) await selectApplication(result.application.id)
      return result
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      saving.value = false
    }
  }

  // The team's shared space (Team plan, lib/sync/teamEngine.js).
  const teamCall = (path, method = 'GET', body) => apiFetch(`/api/kua-apps/team${path}`, { method, headers: headers(body !== undefined), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const teamSpace = () => teamCall('')
  const teamRefresh = () => teamCall('/refresh', 'POST')
  const teamUpdate = (itemId, changes) => teamCall(`/items/${encodeURIComponent(itemId)}`, 'PATCH', changes)
  const teamBackups = itemId => teamCall(`/items/${encodeURIComponent(itemId)}/backups`)
  const teamBackupNow = itemId => teamCall(`/items/${encodeURIComponent(itemId)}/backups`, 'POST')
  const teamPermission = (userId, canImport) => teamCall(`/members/${encodeURIComponent(userId)}`, 'PATCH', { canImport })
  async function teamImport(itemId) {
    const result = await teamCall(`/items/${encodeURIComponent(itemId)}/import`, 'POST')
    await loadApplications({ preserveSelection: false })
    if (result.application?.id) await selectApplication(result.application.id)
    return result
  }
  async function teamRestore(itemId, backupId) {
    const result = await teamCall(`/items/${encodeURIComponent(itemId)}/backups/${encodeURIComponent(backupId)}/restore`, 'POST')
    await loadApplications({ preserveSelection: false })
    if (result.application?.id) await selectApplication(result.application.id)
    return result
  }

  // Sync between the account's computers (lib/sync/syncEngine.js).
  const syncCall = (path, method = 'GET', body) => apiFetch(`/api/kua-apps${path}`, { method, headers: headers(body !== undefined), ...(body !== undefined ? { body: JSON.stringify(body) } : {}) })
  const syncStatus = () => syncCall('/sync/status')
  const enableSync = applicationId => syncCall(`/${encodeURIComponent(applicationId)}/sync`, 'POST')
  const disableSync = (applicationId, everywhere = false) => syncCall(`/${encodeURIComponent(applicationId)}/sync${everywhere ? '?everywhere=1' : ''}`, 'DELETE')
  const syncNow = () => syncCall('/sync/now', 'POST')
  async function resolveSync(applicationId, choice) {
    const result = await syncCall(`/${encodeURIComponent(applicationId)}/sync/resolve`, 'POST', { choice })
    if (selectedApplicationId.value === applicationId) await selectApplication(applicationId)
    return result
  }
  async function addSynced(syncId) {
    const result = await syncCall(`/sync/${encodeURIComponent(syncId)}/add`, 'POST')
    await loadApplications({ preserveSelection: false })
    if (result.application?.id) await selectApplication(result.application.id)
    return result
  }

  // Cloud backups (KUA account, Pro and Team): errors keep their status and code for the caller.
  async function backupKuaAppToCloud(applicationId) {
    return apiFetch(`/api/kua-apps/${encodeURIComponent(applicationId)}/cloud-backup`, { method: 'POST', headers: headers() })
  }

  async function restoreCloudBackup(backupId) {
    saving.value = true
    try {
      const result = await apiFetch(`/api/kua-apps/cloud-backups/${encodeURIComponent(backupId)}/restore`, { method: 'POST', headers: headers() })
      await loadApplications({ preserveSelection: false })
      if (result.application?.id) await selectApplication(result.application.id)
      return result
    } finally {
      saving.value = false
    }
  }

  async function createProject(input) {
    saving.value = true
    error.value = null
    try {
      const project = await apiFetch('/api/architecture/projects', {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify(input),
      })
      projects.value = [project, ...projects.value]
      await selectProject(project.id, { manageLoading: false })
      return project
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      saving.value = false
    }
  }

  async function deleteProject(projectId = selectedProjectId.value) {
    if (!projectId) return false
    saving.value = true
    error.value = null
    try {
      await apiFetch(`/api/architecture/projects/${projectId}`, {
        method: 'DELETE',
        headers: headers(),
      })
      projects.value = projects.value.filter(project => project.id !== projectId)
      if (selectedProjectId.value === projectId) {
        await selectProject(projects.value[0]?.id || null, { manageLoading: false })
      }
      return true
    } catch (requestError) {
      error.value = requestError.message
      return false
    } finally {
      saving.value = false
    }
  }

  async function createSnapshot(input) {
    if (!selectedProjectId.value) return null
    saving.value = true
    error.value = null
    try {
      const snapshot = await apiFetch(`/api/architecture/projects/${selectedProjectId.value}/snapshots`, {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify(input),
      })
      snapshots.value = [{ ...snapshot, document: undefined }, ...snapshots.value]
      return snapshot
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      saving.value = false
    }
  }

  // A write against a stale revision (the view changed elsewhere) reloads the graph and keeps
  // the preview and selection, so the same import can simply be tried again (#151). Nothing
  // was written by the failed request.
  async function handleWriteError(requestError) {
    error.value = requestError.message
    writeConflict.value = requestError.status === 409
    if (!writeConflict.value || !selectedProjectId.value) return
    try {
      graph.value = await apiFetch(`/api/architecture/projects/${selectedProjectId.value}/graph`, { headers: headers() })
    } catch { /* the error above stays visible */ }
  }

  async function applyOperation(operation, { reason = '' } = {}) {
    if (!selectedProjectId.value || !graph.value) return null
    saving.value = true
    error.value = null
    writeConflict.value = false
    try {
      graph.value = await apiFetch(`/api/architecture/projects/${selectedProjectId.value}/operations`, {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify({ expectedRevision: graph.value.revision, operation, reason }),
      })
      await loadChanges()
      snapshotDiff.value = null
      clearProjectSyncPreview(selectedProjectId.value)
      return graph.value
    } catch (requestError) {
      await handleWriteError(requestError)
      return null
    } finally {
      saving.value = false
    }
  }

  async function loadChanges(projectId = selectedProjectId.value, profileId = activeProfileId.value) {
    if (!projectId) return []
    try {
      const nextChanges = await apiFetch(`/api/architecture/projects/${projectId}/changes?limit=50`, {
        headers: { 'X-Profile-Id': profileId },
      })
      if (selectedProjectId.value === projectId) changes.value = nextChanges
      return nextChanges
    } catch (requestError) {
      if (selectedProjectId.value === projectId) error.value = requestError.message
      return []
    }
  }

  async function compareSnapshot(snapshotId) {
    if (!selectedProjectId.value) return null
    error.value = null
    try {
      snapshotDiff.value = await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/snapshots/${snapshotId}/diff`,
        { headers: headers() },
      )
      return snapshotDiff.value
    } catch (requestError) {
      error.value = requestError.message
      return null
    }
  }

  async function revertSnapshot(snapshotId, { reason = '' } = {}) {
    if (!selectedProjectId.value || !graph.value) return null
    saving.value = true
    error.value = null
    try {
      const result = await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/snapshots/${snapshotId}/revert`,
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({ expectedRevision: graph.value.revision, reason }),
        },
      )
      graph.value = result.graph
      snapshots.value = [{ ...result.snapshot, document: undefined }, ...snapshots.value]
      snapshotDiff.value = null
      await loadChanges()
      return result
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      saving.value = false
    }
  }

  async function loadAwsDeployments(region) {
    if (!selectedProjectId.value) return null
    discovering.value = true
    discoveryPhase.value = 'stacks'
    error.value = null
    discoveryPreview.value = null
    try {
      const params = new URLSearchParams({ region })
      discoveryCatalog.value = await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/discovery/aws/deployments?${params}`,
        { headers: headers() },
      )
      return discoveryCatalog.value
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      discovering.value = false
      discoveryPhase.value = null
    }
  }

  async function previewAwsResources({ region, accountId, stackNames, lambdaCodeAnalysisNames }) {
    if (!selectedProjectId.value) return null
    discovering.value = true
    discoveryPhase.value = 'resources'
    error.value = null
    try {
      discoveryPreview.value = await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/discovery/aws/preview`,
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({ region, accountId, stackNames, lambdaCodeAnalysisNames }),
        },
      )
      return discoveryPreview.value
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      discovering.value = false
      discoveryPhase.value = null
    }
  }

  async function loadKubernetesContexts() {
    // Without a project yet (or while another view of the application holds the store), the
    // contexts still come from this computer's kubeconfig (#239).
    if (!selectedProjectId.value) {
      error.value = null
      try {
        const result = await apiFetch('/api/contexts')
        kubernetesContexts.value = (result?.contexts || []).map(context => ({ id: context.name, name: context.name, cluster: context.cluster }))
      } catch (requestError) {
        error.value = requestError.message
        return []
      }
      return kubernetesContexts.value
    }
    discovering.value = true
    discoveryPhase.value = 'kubernetes-contexts'
    error.value = null
    try {
      const result = await apiFetch(`/api/architecture/projects/${selectedProjectId.value}/discovery/kubernetes/contexts`, { headers: headers() })
      kubernetesContexts.value = result.contexts || []
      return kubernetesContexts.value
    } catch (requestError) {
      error.value = requestError.message
      return []
    } finally {
      discovering.value = false
      discoveryPhase.value = null
    }
  }

  // Resources the check can read where they live: Kubernetes with a context, AWS with a CloudFormation type.
  function mapHasCheckableResources() {
    return (graph.value?.document?.nodes || []).some(node => (node.provider === 'kubernetes' && node.kubeContext) ||
      (node.provider === 'aws' && /^AWS::/.test(String(node.kind || ''))))
  }

  async function checkKubernetesDrift({ force = false } = {}) {
    const projectId = selectedProjectId.value
    if (!projectId || !graph.value || !mapHasCheckableResources()) {
      kubernetesDrift.value = null
      return null
    }
    const cached = driftChecks.get(projectId)
    if (!force && cached && Date.now() - cached.at < DRIFT_TTL_MS && cached.revision === graph.value.revision) {
      kubernetesDrift.value = cached.result
      return cached.result
    }
    kubernetesDriftChecking.value = true
    try {
      const result = await apiFetch(`/api/architecture/projects/${projectId}/discovery/drift`, { method: 'POST', headers: headers(true), body: '{}' })
      driftChecks.set(projectId, { at: Date.now(), revision: graph.value?.revision, result })
      if (selectedProjectId.value === projectId) kubernetesDrift.value = result
      return result
    } catch (requestError) {
      if (selectedProjectId.value === projectId) kubernetesDrift.value = { error: requestError.message, changes: [], contexts: [] }
      return null
    } finally {
      kubernetesDriftChecking.value = false
    }
  }

  async function applyKubernetesDrift(nodeIds = []) {
    const projectId = selectedProjectId.value
    if (!projectId || !graph.value) return null
    saving.value = true
    error.value = null
    try {
      const next = await apiFetch(`/api/architecture/projects/${projectId}/discovery/drift-apply`, {
        method: 'POST', headers: headers(true), body: JSON.stringify({ expectedRevision: graph.value.revision, nodeIds }),
      })
      driftChecks.delete(projectId)
      if (selectedProjectId.value === projectId) {
        graph.value = next
        await loadChanges(projectId)
        await checkKubernetesDrift({ force: true })
      }
      return next
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      saving.value = false
    }
  }

  async function previewKubernetesResources({ contexts, namespaces = [] }) {
    if (!selectedProjectId.value) return null
    discovering.value = true
    discoveryPhase.value = 'kubernetes-resources'
    error.value = null
    try {
      kubernetesPreview.value = await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/discovery/kubernetes/preview`,
        { method: 'POST', headers: headers(true), body: JSON.stringify({ contexts, namespaces }) },
      )
      return kubernetesPreview.value
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      discovering.value = false
      discoveryPhase.value = null
    }
  }

  // Read-only preview for the Canvas Events overlay: reuses the same discovery endpoint as
  // previewKubernetesResources but returns the result instead of writing it into the shared
  // kubernetesPreview ref, so it never clobbers an in-progress Discovery panel review.
  async function previewKubernetesEvents({ contexts }) {
    if (!selectedProjectId.value || !contexts?.length) return null
    try {
      return await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/discovery/kubernetes/preview`,
        { method: 'POST', headers: headers(true), body: JSON.stringify({ contexts }) },
      )
    } catch {
      return null
    }
  }

  async function previewKubernetesRollouts({ contexts }) {
    if (!selectedProjectId.value || !contexts?.length) return null
    try {
      return await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/discovery/kubernetes/rollouts`,
        { method: 'POST', headers: headers(true), body: JSON.stringify({ contexts }) },
      )
    } catch {
      return null
    }
  }

  async function previewKubernetesSecurity({ contexts }) {
    if (!selectedProjectId.value || !contexts?.length) return null
    try {
      return await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/discovery/kubernetes/security`,
        { method: 'POST', headers: headers(true), body: JSON.stringify({ contexts }) },
      )
    } catch {
      return null
    }
  }

  async function loadGcpGroups() {
    if (!selectedProjectId.value) return null
    discovering.value = true
    discoveryPhase.value = 'gcp-groups'
    error.value = null
    try {
      gcpGroups.value = await apiFetch(`/api/architecture/projects/${selectedProjectId.value}/discovery/gcp/groups`, { headers: headers() })
      return gcpGroups.value
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      discovering.value = false
      discoveryPhase.value = null
    }
  }

  // filters (GCP): { deployments: [...], labels: ['key=value'] }, like AWS stackNames.
  async function previewCloudResources(provider, filters = {}) {
    if (!selectedProjectId.value || !CLOUD_PREVIEWS[provider]) return null
    discovering.value = true
    discoveryPhase.value = `${provider}-resources`
    error.value = null
    const target = CLOUD_PREVIEWS[provider]
    try {
      target.value = await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/discovery/${provider}/preview`,
        { method: 'POST', headers: headers(true), body: JSON.stringify(provider === 'gcp' || provider === 'docker' ? filters : {}) },
      )
      return target.value
    } catch (requestError) {
      error.value = requestError.message
      return null
    } finally {
      discovering.value = false
      discoveryPhase.value = null
    }
  }

  async function importCloudResources({ provider, selectedNodeIds, profileId }) {
    if (!selectedProjectId.value || !graph.value || !CLOUD_PREVIEWS[provider]) return null
    const target = CLOUD_PREVIEWS[provider]
    if (!target.value || !(selectedNodeIds || []).length) return null
    saving.value = true
    error.value = null
    writeConflict.value = false
    try {
      graph.value = await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/discovery/${provider}/import`,
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            selectedNodeIds,
            ...(profileId ? { profileId } : {}),
            expectedRevision: graph.value.revision,
            reason: `Import ${selectedNodeIds.length} ${provider} resources`,
          }),
        },
      )
      target.value = null
      await loadChanges()
      return graph.value
    } catch (requestError) {
      await handleWriteError(requestError)
      return null
    } finally {
      saving.value = false
    }
  }

  async function importKubernetesResources({ selectedNodeIds }) {
    if (!selectedProjectId.value || !graph.value || !kubernetesPreview.value) return null
    const selected = new Set(selectedNodeIds || [])
    if (!kubernetesPreview.value.nodes.some(node => selected.has(node.id))) return null
    // Resources already in the project are not selectable, but an edge is only imported when both
    // of its ends travel with it, so they are sent along as context. Re-sending them is idempotent:
    // the server merges them onto the existing nodes by identity.
    const nodes = kubernetesPreview.value.nodes.filter(node => selected.has(node.id) || node.alreadyInGraph)
    const nodeIds = new Set(nodes.map(node => node.id))
    const edges = kubernetesPreview.value.relationships.filter(edge =>
      nodeIds.has(edge.sourceNodeId) && nodeIds.has(edge.targetNodeId))
    const importedCount = nodes.filter(node => selected.has(node.id)).length
    saving.value = true
    error.value = null
    writeConflict.value = false
    try {
      graph.value = await apiFetch(`/api/architecture/projects/${selectedProjectId.value}/operations`, {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify({
          expectedRevision: graph.value.revision,
          reason: `Import ${importedCount} Kubernetes resources`,
          operation: {
            type: 'discovery.import',
            value: {
              scopes: [...new Map(kubernetesPreview.value.sources.map(source => [source.context, {
                id: `kubernetes:${source.context}`, provider: 'kubernetes', profileId: activeProfileId.value, context: source.context,
              }])).values()],
              sources: kubernetesPreview.value.sources,
              nodes,
              edges,
              retiredNodeKinds: [],
            },
          },
        }),
      })
      kubernetesPreview.value = null
      await loadChanges()
      return graph.value
    } catch (requestError) {
      await handleWriteError(requestError)
      return null
    } finally {
      saving.value = false
    }
  }

  async function previewAwsSync({ region, accountId, stackNames }) {
    if (!selectedProjectId.value) return null
    const projectId = selectedProjectId.value
    const profileId = activeProfileId.value
    const applicationId = linkedApplication.value?.id || selectedApplicationId.value
    const operationId = `cloudformation-preview:${projectId}`
    beginApplicationSync(applicationId, operationId)
    updateProjectSyncState(projectId, { previewing: true, error: null })
    syncPreviewing.value = true
    error.value = null
    try {
      const preview = await apiFetch(
        `/api/architecture/projects/${projectId}/discovery/aws/sync-preview`,
        {
          method: 'POST',
          headers: { 'X-Profile-Id': profileId, 'Content-Type': 'application/json' },
          body: JSON.stringify({ region, accountId, stackNames }),
        },
      )
      updateProjectSyncState(projectId, { preview, error: null })
      if (selectedProjectId.value === projectId) syncPreview.value = preview
      return preview
    } catch (requestError) {
      updateProjectSyncState(projectId, { error: requestError.message })
      if (selectedProjectId.value === projectId) error.value = requestError.message
      return null
    } finally {
      updateProjectSyncState(projectId, { previewing: false })
      if (selectedProjectId.value === projectId) syncPreviewing.value = false
      endApplicationSync(applicationId, operationId)
    }
  }

  async function applyAwsSync({ region, accountId, stackNames }) {
    if (!selectedProjectId.value || !graph.value) return null
    const projectId = selectedProjectId.value
    const projectGraph = graph.value
    const profileId = activeProfileId.value
    const applicationId = linkedApplication.value?.id || selectedApplicationId.value
    const operationId = `cloudformation-apply:${projectId}`
    beginApplicationSync(applicationId, operationId)
    updateProjectSyncState(projectId, { applying: true, error: null })
    try {
      const nextGraph = await apiFetch(
        `/api/architecture/projects/${projectId}/discovery/aws/sync-apply`,
        {
          method: 'POST',
          headers: { 'X-Profile-Id': profileId, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            region, accountId, stackNames,
            expectedRevision: projectGraph.revision,
            reason: `Synchronize ${stackNames.length} CloudFormation stack${stackNames.length === 1 ? '' : 's'}`,
          }),
        },
      )
      updateProjectSyncState(projectId, { preview: null, error: null })
      if (selectedProjectId.value === projectId) {
        graph.value = nextGraph
        await loadChanges(projectId, profileId)
      }
      if (selectedProjectId.value === projectId) syncPreview.value = null
      return nextGraph
    } catch (requestError) {
      updateProjectSyncState(projectId, { error: requestError.message })
      if (selectedProjectId.value === projectId) error.value = requestError.message
      return null
    } finally {
      updateProjectSyncState(projectId, { applying: false })
      endApplicationSync(applicationId, operationId)
    }
  }

  async function importAwsResources({ region, accountId, stackNames, selectedNodeIds }) {
    if (!selectedProjectId.value || !graph.value) return null
    saving.value = true
    error.value = null
    writeConflict.value = false
    try {
      graph.value = await apiFetch(
        `/api/architecture/projects/${selectedProjectId.value}/discovery/aws/import`,
        {
          method: 'POST',
          headers: headers(true),
          body: JSON.stringify({
            region, accountId, stackNames, selectedNodeIds,
            expectedRevision: graph.value.revision,
            reason: `Import ${selectedNodeIds.length} AWS resources`,
          }),
        },
      )
      discoveryPreview.value = null
      clearProjectSyncPreview(selectedProjectId.value)
      await loadChanges()
      return graph.value
    } catch (requestError) {
      await handleWriteError(requestError)
      return null
    } finally {
      saving.value = false
    }
  }

  return {
    activeProfileId,
    applications,
    selectedApplicationId,
    selectedApplication,
    applyOperation,
    applyAwsSync,
    changes,
    compareSnapshot,
    createProject,
    createSnapshot,
    deleteProject,
    downloadKuaApp,
    discovering,
    discoveryPhase,
    discoveryCatalog,
    discoveryPreview,
    kubernetesContexts,
    kubernetesPreview,
    gcpPreview,
    gcpGroups,
    vercelPreview,
    proxmoxPreview,
    dockerPreview,
    databasePreview,
    error,
    graph,
    importAwsResources,
    importKubernetesResources,
    kubernetesDrift,
    kubernetesDriftChecking,
    checkKubernetesDrift,
    applyKubernetesDrift,
    importKuaApp,
    writeConflict,
    previewKuaApp,
    backupKuaAppToCloud,
    teamSpace,
    teamRefresh,
    teamUpdate,
    teamBackups,
    teamBackupNow,
    teamPermission,
    teamImport,
    teamRestore,
    syncStatus,
    enableSync,
    disableSync,
    syncNow,
    resolveSync,
    addSynced,
    restoreCloudBackup,
    loadApplicationCatalog,
    loadAwsDeployments,
    loadKubernetesContexts,
    loadApplications,
    loadProjects,
    selectApplication,
    loading,
    linkedApplication,
    linkedApplications,
    loadRegistry,
    registry,
    registryLoading,
    projects,
    previewAwsResources,
    previewKubernetesResources,
    previewKubernetesEvents,
    previewKubernetesRollouts,
    previewKubernetesSecurity,
    previewCloudResources,
    loadGcpGroups,
    importCloudResources,
    previewAwsSync,
    refreshSelectedProjectData,
    saving,
    selectProject,
    selectedProject,
    selectedProjectId,
    setActiveProfile,
    snapshotDiff,
    snapshots,
    syncPreview,
    syncPreviewing,
    syncStateForProject,
    clearProjectSyncPreview,
    beginApplicationSync,
    endApplicationSync,
    isApplicationSyncing,
    revertSnapshot,
  }
})

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useArchitectureStore, import.meta.hot))
}
