'use strict';

const express = require('express');
const { requireFeature } = require('../lib/plans');
const { ArchitectureAwsDiscoveryService } = require('../lib/architecture/awsDiscoveryService');
const { ArchitectureGraphService, discoveryIdentityKeys } = require('../lib/architecture/graphService');
const { KubernetesAdapter } = require('../lib/kua/kubernetesAdapter');
const { ApplicationRegistryService, canonicalFromApm, canonicalFromNode } = require('../lib/kua/applicationRegistryService');
const { ArchitectureCloudDiscoveryService } = require('../lib/architecture/cloudDiscoveryService');
const { createGcpDiscoveryReader } = require('../lib/architecture/gcpDiscoveryReader');
const { createVercelDiscoveryReader } = require('../lib/architecture/vercelDiscoveryReader');
const { createProxmoxDiscoveryReader } = require('../lib/architecture/proxmoxDiscoveryReader');
const { createDockerDiscoveryReader } = require('../lib/architecture/dockerDiscoveryReader');
const { createDatabaseDiscoveryReader } = require('../lib/architecture/databaseDiscoveryReader');
const { evaluateThresholds } = require('../lib/apm/thresholds');
const { adviseProduct, summarizeTechnicalFindings, crossRecommendations } = require('../lib/advisor/product');
const { deliveryMetrics } = require('../lib/kua/githubCicd');
const { PostureStore, finalizeAdvisor, scopeKeys } = require('../lib/advisor/posture');
const { teamScopeOf } = require('../lib/advisor/teamAcceptances');
const { checkKubernetesMap, publicDrift, refreshOperation } = require('../lib/architecture/kubernetesDrift');
const { checkAwsMap } = require('../lib/architecture/awsDrift');

function createArchitectureRouter({ database, apmDatabase, postureStore: sharedPosture = null, auditLog, graphService, discoveryService, kubernetesAdapter = new KubernetesAdapter(), awsDriftReader = null, deploymentReader, inventoryReader, relationshipReader, gcpDiscoveryService, vercelDiscoveryService, proxmoxDiscoveryService, dockerDiscoveryService, databaseDiscoveryService, githubCicd = null, logCache = () => require('../lib/awsLogCache').getLogCache(), providerActive = () => true }) {
  if (!database) throw new Error('database is required');
  const router = express.Router();
  // A provider of a plugin that is off (#194) is not read: its discovery answers PLUGIN_DISABLED.
  const pluginDisabled = (res, provider) => res.status(404).json({ code: 'PLUGIN_DISABLED', error: `The ${provider} plugin is turned off. Turn it on in Plugins/Connections.` });
  // Advisor acceptances and history live in the APM database (migration 18). The server passes
  // its shared store, so alert hooks (webhooks) also hear the product Advisor.
  let posture = sharedPosture;
  const postureStore = () => {
    if (!posture && apmDatabase?.db) posture = new PostureStore(apmDatabase.db);
    return posture;
  };
  const service = graphService || new ArchitectureGraphService({ database });
  const discovery = discoveryService || new ArchitectureAwsDiscoveryService({
    deploymentReader,
    inventoryReader,
    relationshipReader,
    graphService: service,
  });
  const gcpDiscovery = gcpDiscoveryService || new ArchitectureCloudDiscoveryService({
    provider: 'gcp', reader: createGcpDiscoveryReader(), graphService: service,
  });
  const vercelDiscovery = vercelDiscoveryService || new ArchitectureCloudDiscoveryService({
    provider: 'vercel', reader: createVercelDiscoveryReader(), graphService: service,
  });
  // Proxmox VE (#195): nodes, VMs, containers and storage of a cluster, read on the local network.
  const proxmoxDiscovery = proxmoxDiscoveryService || new ArchitectureCloudDiscoveryService({
    provider: 'proxmox', reader: createProxmoxDiscoveryReader(), graphService: service,
  });
  // Docker hosts (#197): the engine, containers, Compose projects, volumes and networks of a host.
  const dockerDiscovery = dockerDiscoveryService || new ArchitectureCloudDiscoveryService({
    provider: 'docker', reader: createDockerDiscoveryReader(), graphService: service,
  });
  // The connections of the Databases tab (#197), read from the credential store only.
  const databaseDiscovery = databaseDiscoveryService || new ArchitectureCloudDiscoveryService({
    provider: 'mysql', reader: createDatabaseDiscoveryReader(), graphService: service,
  });
  const registry = apmDatabase ? new ApplicationRegistryService({ database: apmDatabase, architectureDatabase: database }) : null;

  function profileId(req, res) {
    const value = req.get('X-Profile-Id');
    if (!value) res.status(400).json({ error: 'X-Profile-Id header is required' });
    return value;
  }

  function scopedProject(req, res) {
    const profile = profileId(req, res);
    if (!profile) return null;
    const project = database.getProject(req.params.projectId);
    if (!project || project.profileId !== profile) {
      res.status(404).json({ error: 'Architecture project not found' });
      return null;
    }
    return project;
  }

  function applicationAvailableToProfile(application, profile) {
    if (!application || !profile) return false;
    if (application.profileId === profile) return true;
    return (apmDatabase?.listScopeBindings(application.id) || []).some(binding =>
      binding.profileId === profile && binding.status === 'verified');
  }

  function handleError(res, error) {
    const status = error.statusCode || error.$metadata?.httpStatusCode ||
      (/UNIQUE constraint failed/.test(error.message) ? 409 : 500);
    res.status(status).json({ error: error.message || 'Internal server error', ...(error.code === 'PLAN_REQUIRED' ? { code: error.code, required: error.required, feature: error.feature } : {}) });
  }

  function log(action, resource, context, details) {
    auditLog?.log({ category: 'architecture', action, resource, context, details });
  }

  function reconcileLinkedApplication(project) {
    const applications = apmDatabase?.listApplicationsByArchitectureProjectId
      ? apmDatabase.listApplicationsByArchitectureProjectId(project.id)
      : [apmDatabase?.getApplicationByArchitectureProjectId(project.id)].filter(Boolean);
    if (!registry) return null;
    applications.filter(application => applicationAvailableToProfile(application, project.profileId))
      .forEach(application => registry.reconcile(application));
    return applications.length ? database.getGraph(project.id) : null;
  }

  // The member of a KUA Application behind a drawn node (#239): the Observability resource it was
  // projected from (apm-resource:<id>), or the member with the same canonical identity (the
  // reconcile makes observable nodes members without recording them in the node).
  function applicationMemberOf(project, node) {
    if (!apmDatabase || !node) return null;
    const direct = String(node.id || '').startsWith('apm-resource:') ? apmDatabase.getResource(node.id.slice('apm-resource:'.length)) : null;
    if (direct) return direct;
    const identity = canonicalFromNode(project, node)?.identityKey;
    if (!identity) return null;
    for (const application of linkedApplications(project)) {
      const member = apmDatabase.listResources(application.id).find(resource => canonicalFromApm(application, resource)?.identityKey === identity);
      if (member) return member;
    }
    return null;
  }

  // On its own the map would draw a member again on the next reconcile, so its membership follows
  // the same decision: a replaced workload's successor becomes a member (observed like any other)
  // and what no longer exists is detached. Pods are observed through their workload, never added.
  // Before the map changes: every detach reconciles, and a member still attached would be drawn
  // again. The successors are attached after the map changed (attachSuccessors).
  function detachMembers(project, document, changes) {
    if (!registry) return { results: [], attaches: [] };
    const results = [];
    const attaches = [];
    for (const change of changes) {
      if (change.change === 'recreated') continue;
      const resource = applicationMemberOf(project, (document?.nodes || []).find(node => node.id === change.nodeId));
      const application = resource ? apmDatabase.getApplication(resource.applicationId) : null;
      if (!application) continue;
      try {
        registry.detachResource(application, resource.id);
        results.push({ applicationId: application.id, detached: resource.name, attached: null });
      } catch (error) {
        results.push({ applicationId: application.id, detached: null, error: error.message, resource: resource.name });
        continue;
      }
      const kind = String(resource.kind || '').toLowerCase();
      const successor = change.successors[0];
      if (change.change !== 'replaced' || !successor || !['deployment', 'statefulset', 'daemonset'].includes(kind)) continue;
      const suffix = `/${resource.name}`;
      const key = String(resource.key || '').endsWith(suffix)
        ? `${resource.key.slice(0, -suffix.length)}/${successor.name}`
        : `${resource.kubeContext}/${resource.namespace || 'default'}/${resource.kind}/${successor.name}`;
      attaches.push({ application, result: results.at(-1), input: {
        provider: 'kubernetes', type: 'kubernetes', kind: resource.kind, key, name: successor.name,
        kubeContext: resource.kubeContext, namespace: resource.namespace, associationSource: 'manual',
      } });
    }
    return { results, attaches };
  }

  function attachSuccessors({ results, attaches }) {
    for (const { application, result, input } of attaches) {
      try {
        const { results: attached } = registry.attachResources(apmDatabase.getApplication(application.id), [input], { clearDetachments: true });
        if (attached[0]?.error) result.error = attached[0].error;
        else result.attached = input.name;
      } catch (error) { result.error = error.message; }
    }
    return results;
  }

  // Lets discovery panels show which preview resources are already part of the project's graph,
  // instead of silently letting the user re-select and re-import something that's already there.
  function markExistingNodes(nodes, projectId) {
    const graph = database.getGraph(projectId);
    const existingIdentity = new Map();
    for (const existingNode of graph?.document?.nodes || []) {
      for (const key of discoveryIdentityKeys(existingNode)) {
        if (!existingIdentity.has(key)) existingIdentity.set(key, existingNode);
      }
    }
    for (const node of nodes) {
      const existing = discoveryIdentityKeys(node).map(key => existingIdentity.get(key)).find(Boolean);
      node.alreadyInGraph = !!existing;
      node.existingNodeId = existing?.id || null;
    }
  }

  router.get('/projects', (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    const applicationId = String(req.query.applicationId || '').trim();
    if (applicationId) {
      const application = apmDatabase?.getApplication(applicationId);
      if (!applicationAvailableToProfile(application, profile)) return res.status(404).json({ error: 'KUA Application not found' });
      const projectIds = apmDatabase?.listArchitectureProjectsByApplicationId
        ? apmDatabase.listArchitectureProjectsByApplicationId(application.id)
        : [application.architectureProjectId].filter(Boolean);
      return res.json(projectIds.map(projectId => database.getProject(projectId))
        .filter(project => project && project.profileId === profile));
    }
    res.json(database.listProjects({ profileId: profile }));
  });

  router.get('/applications', (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    if (!apmDatabase) return res.json([]);
    res.json(apmDatabase.listApplications().filter(application => applicationAvailableToProfile(application, profile)));
  });

  // Used only by the first Architecture screen, before a KUA Application has
  // supplied the profile scope needed by the rest of the workspace.
  router.get('/applications/catalog', (req, res) => {
    if (!apmDatabase) return res.json([]);
    // Includes KUA Applications without a provider (#149): KUApps shows their scopes.
    res.json(apmDatabase.listApplications());
  });

  // Confirmed dependencies with the error rate of their target in the local log cache (#172).
  async function advisorLogAnalysis(application) {
    if (!application) return { dependencies: [], resourceLogs: [], uncachedLogResources: [], unavailableLogScopeResources: [] };
    try {
      const { productLogAnalysis } = require('../lib/kua/relationshipSignals');
      return await productLogAnalysis({ apmDatabase, application, cache: logCache() });
    } catch (_) { return { dependencies: [], resourceLogs: [], uncachedLogResources: [], unavailableLogScopeResources: [] }; }
  }

  // DORA (#96): deploy frequency, lead time and change failure rate from the GitHub CI/CD
  // reader (#238), only when the application syncs with GitHub (opt-in, read-only, cached).
  async function advisorDora(application) {
    const unavailable = { available: false, reason: 'deployment_history_unavailable' };
    if (!githubCicd) return unavailable;
    try {
      if (!githubCicd.settings(application.id).enabled) return unavailable;
      const activity = await githubCicd.activity(application.id);
      if (!activity.repositories.length) return unavailable;
      if (!activity.events.length && activity.errors.length) return { available: false, reason: 'github_unreachable' };
      return { available: true, source: 'github.cicd', repositories: activity.repositories, ...deliveryMetrics(activity.events) };
    } catch { return { available: false, reason: 'github_unreachable' }; }
  }

  async function advisorTechnicalAnalysis(application) {
    const store = postureStore();
    const reports = [];
    const maxAgeMs = 30 * 24 * 60 * 60 * 1000;
    for (const scope of apmDatabase.listApplicationScopes(application.id)) {
      const binding = apmDatabase.getScopeBinding(application.id, scope.key);
      if (binding?.status !== 'verified') continue;
      let historyScope;
      if (scope.provider === 'aws' && scope.location) historyScope = `aws:${binding.profileId}:${scope.location}`;
      else if (scope.provider === 'gcp' && scope.scopeId) historyScope = `gcp:${binding.profileId}:${scope.scopeId}`;
      else if (scope.provider === 'kubernetes' && scope.scopeId) historyScope = `kubernetes:${scope.scopeId}:all`;
      if (!historyScope) continue;
      const latest = store.latest(historyScope, { maxAgeMs });
      if (latest) reports.push({ ...latest, provider: scope.provider, scopeId: scope.scopeId, location: scope.location });
    }
    return {
      ...summarizeTechnicalFindings(reports, apmDatabase.listRegistryResources(application.id)),
      dora: await advisorDora(application),
    };
  }

  // Product lens of the Advisor for a KUApps application (any provider):
  // objectives, ownership, release path and telemetry. No cloud calls, except
  // the opt-in GitHub CI/CD read for DORA (read-only, cached 5 minutes).
  router.get('/applications/:applicationId/advisor', async (req, res) => {
    try {
      const profile = profileId(req, res);
      if (!profile) return;
      const application = apmDatabase?.getApplication(req.params.applicationId);
      if (!applicationAvailableToProfile(application, profile)) return res.status(404).json({ error: 'KUA Application not found' });
      const overview = apmDatabase.getOverview(application.id);
      const logAnalysis = await advisorLogAnalysis(application);
      const report = adviseProduct({
        application,
        overview: {
          ...overview,
          health: evaluateThresholds(overview.metrics, application.thresholds, logAnalysis.logHealth),
          logHealth: logAnalysis.logHealth,
          latestRun: apmDatabase.getLatestCollectionRun(application.id),
        },
        siblings: apmDatabase.listApplications({ profileId: profile }),
        dependencies: logAnalysis.dependencies || [],
        resourceLogs: logAnalysis.resourceLogs || [],
        uncachedLogResources: logAnalysis.uncachedLogResources || [],
        unavailableLogScopeResources: logAnalysis.unavailableLogScopeResources || [],
      });
      report.technical = await advisorTechnicalAnalysis(application);
      report.recommendations = crossRecommendations(report.errorBudget, report.technical);
      // Acceptances and history of the application (lib/advisor/posture.js), then the plan gate.
      res.json(finalizeAdvisor(report, { scopes: scopeKeys('product', { applicationId: application.id, label: application.name }), store: postureStore() }));
    } catch (error) { handleError(res, error); }
  });

  router.post('/projects', (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    try {
      const applicationId = String(req.body?.applicationId || '').trim();
      const application = applicationId ? apmDatabase?.getApplication(applicationId) : null;
      if (applicationId && !applicationAvailableToProfile(application, profile)) {
        return res.status(404).json({ error: 'KUA Application not found' });
      }
      const project = database.createProject({ ...req.body, profileId: profile });
      if (application && apmDatabase) {
        const updated = apmDatabase.updateArchitectureProjectLink(application.id, project.id);
        registry?.reconcile(updated);
      }
      log('Project created', project.name, profile, { projectId: project.id });
      res.status(201).json(project);
    } catch (error) { handleError(res, error); }
  });

  router.get('/projects/:projectId', (req, res) => {
    const project = scopedProject(req, res);
    if (project) res.json(project);
  });

  router.get('/projects/:projectId/application', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    const applications = apmDatabase?.listApplicationsByArchitectureProjectId
      ? apmDatabase.listApplicationsByArchitectureProjectId(project.id)
      : [apmDatabase?.getApplicationByArchitectureProjectId(project.id)].filter(Boolean);
    const scopedApplications = applications.filter(application => applicationAvailableToProfile(application, project.profileId));
    res.json({ application: scopedApplications[0] || null, applications: scopedApplications });
  });

  router.get('/projects/:projectId/applications', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    const applications = apmDatabase?.listApplicationsByArchitectureProjectId
      ? apmDatabase.listApplicationsByArchitectureProjectId(project.id)
      : [apmDatabase?.getApplicationByArchitectureProjectId(project.id)].filter(Boolean);
    res.json(applications.filter(application => applicationAvailableToProfile(application, project.profileId)));
  });

  router.post('/projects/:projectId/applications', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const applicationId = String(req.body?.applicationId || '').trim();
      const application = apmDatabase?.getApplication(applicationId);
      if (!applicationAvailableToProfile(application, project.profileId)) {
        return res.status(404).json({ error: 'KUA Application not found' });
      }
      const updated = apmDatabase.updateArchitectureProjectLink(application.id, project.id);
      registry?.reconcile(updated);
      res.status(201).json({ application: updated, applications: apmDatabase.listApplicationsByArchitectureProjectId(project.id) });
    } catch (error) { handleError(res, error); }
  });

  router.delete('/projects/:projectId/applications/:applicationId', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const application = apmDatabase?.getApplication(req.params.applicationId);
      if (!applicationAvailableToProfile(application, project.profileId)) return res.status(404).json({ error: 'KUA Application not found' });
      const updated = apmDatabase.unlinkArchitectureProject(application.id, project.id);
      registry?.reconcile(updated);
      res.status(200).json({ application: updated });
    } catch (error) { handleError(res, error); }
  });

  router.delete('/projects/:projectId', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const applications = apmDatabase?.listApplicationsByArchitectureProjectId
        ? apmDatabase.listApplicationsByArchitectureProjectId(project.id)
        : [apmDatabase?.getApplicationByArchitectureProjectId(project.id)].filter(Boolean);
      database.deleteProject(project.id);
      applications.forEach(application => {
        const updated = apmDatabase?.unlinkArchitectureProject
          ? apmDatabase.unlinkArchitectureProject(application.id, project.id)
          : apmDatabase?.updateArchitectureProjectLink(application.id, null);
        registry?.reconcile(updated);
      });
      log('Project deleted', project.name, project.profileId, { projectId: project.id });
      res.status(204).end();
    } catch (error) { handleError(res, error); }
  });

  router.get('/projects/:projectId/graph', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    res.json(database.getGraph(project.id));
  });

  router.put('/projects/:projectId/graph', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      let graph = database.saveGraph(project.id, req.body?.document, {
        expectedRevision: req.body?.expectedRevision,
      });
      graph = reconcileLinkedApplication(project) || graph;
      log('Graph updated', project.name, project.profileId, {
        projectId: project.id,
        revision: graph.revision,
      });
      res.json(graph);
    } catch (error) { handleError(res, error); }
  });

  router.post('/projects/:projectId/operations', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const savedPaths = req.body?.operation?.type === 'view.set' ? req.body.operation.value?.savedPaths : null;
      // Saving path filters in the map is a paid feature; removing them is always allowed.
      if (Array.isArray(savedPaths) && savedPaths.length > (database.getGraph(project.id)?.document?.view?.savedPaths?.length || 0)) {
        try { requireFeature('savedPathFilters', 'Saving path filters on the canvas is part of the Pro and Team plans; isolating a path works on every plan'); } catch (error) { throw Object.assign(error, { feature: 'savedPathFilters' }); }
      }
      let graph = service.applyOperation(project.id, req.body?.operation, {
        expectedRevision: req.body?.expectedRevision,
        automaticEdgeThreshold: project.automaticEdgeThreshold,
        author: project.profileId,
        reason: req.body?.reason,
      });
      graph = reconcileLinkedApplication(project) || graph;
      log('Graph operation applied', project.name, project.profileId, {
        projectId: project.id,
        operation: req.body?.operation?.type,
        revision: graph.revision,
      });
      res.json(graph);
    } catch (error) { handleError(res, error); }
  });

  router.get('/projects/:projectId/changes', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      res.json(database.listChanges(project.id, { limit: req.query.limit }));
    } catch (error) { handleError(res, error); }
  });

  router.get('/projects/:projectId/discovery/aws/deployments', async (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      res.json(await discovery.listDeployments({
        profileId: project.profileId,
        region: req.query.region || 'us-east-1',
      }));
    } catch (error) { handleError(res, error); }
  });

  router.post('/projects/:projectId/discovery/aws/preview', async (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      res.json(await discovery.preview({
        profileId: project.profileId,
        region: req.body?.region || 'us-east-1',
        accountId: req.body?.accountId,
        stackNames: req.body?.stackNames,
        lambdaCodeAnalysisNames: req.body?.lambdaCodeAnalysisNames,
        projectId: project.id,
      }));
    } catch (error) { handleError(res, error); }
  });

  router.post('/projects/:projectId/discovery/aws/sync-preview', async (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      res.json(await discovery.previewSync(project.id, {
        profileId: project.profileId,
        region: req.body?.region || 'us-east-1',
        accountId: req.body?.accountId,
        stackNames: req.body?.stackNames,
        automaticEdgeThreshold: project.automaticEdgeThreshold,
      }));
    } catch (error) { handleError(res, error); }
  });

  router.post('/projects/:projectId/discovery/aws/sync-apply', async (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      let graph = await discovery.applySync(project.id, {
        profileId: project.profileId,
        region: req.body?.region || 'us-east-1',
        accountId: req.body?.accountId,
        stackNames: req.body?.stackNames,
        automaticEdgeThreshold: project.automaticEdgeThreshold,
        expectedRevision: req.body?.expectedRevision,
        author: project.profileId,
        reason: req.body?.reason,
      });
      graph = reconcileLinkedApplication(project) || graph;
      log('AWS synchronization applied', project.name, project.profileId, {
        projectId: project.id,
        revision: graph.revision,
      });
      res.json(graph);
    } catch (error) { handleError(res, error); }
  });

  router.post('/projects/:projectId/discovery/aws/import', async (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      let graph = await discovery.importSelection(project.id, {
        profileId: project.profileId,
        region: req.body?.region || 'us-east-1',
        accountId: req.body?.accountId,
        stackNames: req.body?.stackNames,
        selectedNodeIds: req.body?.selectedNodeIds,
        expectedRevision: req.body?.expectedRevision,
        author: project.profileId,
        reason: req.body?.reason,
      });
      graph = reconcileLinkedApplication(project) || graph;
      log('AWS resources imported', project.name, project.profileId, {
        projectId: project.id,
        resourceCount: req.body?.selectedNodeIds?.length || 0,
        revision: graph.revision,
      });
      res.json(graph);
    } catch (error) { handleError(res, error); }
  });

  // Read-only inventory for the local MCP; unlike project discovery, this does not require a map/profile.
  router.get('/kubernetes/contexts', (_req, res) => {
    try {
      const contexts = kubernetesAdapter.listContexts({ provider: 'generic' }).map(({ id, name, cluster }) => ({ id, name, cluster }));
      res.json({ contexts });
    } catch (error) { handleError(res, error); }
  });

  router.post('/kubernetes/check', async (req, res) => {
    const context = String(req.body?.context || '').trim();
    if (!context) return res.status(400).json({ code: 'KUBERNETES_CONTEXT_REQUIRED', error: 'context is required' });
    try {
      return res.json(await kubernetesAdapter.checkContext(context));
    } catch (error) { handleError(res, error); }
  });

  router.post('/kubernetes/architecture/preview', async (req, res) => {
    try {
      const requestedContext = String(req.body?.context || '').trim();
      const namespace = String(req.body?.namespace || '').trim();
      let contexts;
      if (requestedContext) {
        const match = kubernetesAdapter.listContexts({ provider: 'generic' }).find(context => context.id === requestedContext || context.name === requestedContext);
        if (!match) return res.status(404).json({ code: 'KUBERNETES_CONTEXT_NOT_FOUND', error: `Kubernetes context not found: ${requestedContext}` });
        contexts = [match.id];
      }
      const preview = await kubernetesAdapter.preview({
        provider: 'generic',
        ...(contexts ? { contexts } : {}),
        ...(namespace ? { namespaces: [namespace] } : {}),
      });
      res.json(preview);
    } catch (error) { handleError(res, error); }
  });

  router.post('/clouds/:provider/architecture/preview', async (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    const provider = req.params.provider;
    try {
      if (provider === 'aws') {
        return res.json(await discovery.preview({
          profileId: profile,
          region: req.body?.region || 'us-east-1',
          accountId: req.body?.accountId,
          stackNames: req.body?.stackNames,
          includeIamRoleReferences: req.body?.includeIamRoleReferences === true,
          ...(req.body?.maxResources !== undefined ? { maxResources: req.body.maxResources } : {}),
        }));
      }
      const cloudDiscovery = { gcp: gcpDiscovery, vercel: vercelDiscovery, proxmox: proxmoxDiscovery, docker: dockerDiscovery, mysql: databaseDiscovery }[provider];
      if (cloudDiscovery && !providerActive(provider)) return pluginDisabled(res, provider);
      if (!cloudDiscovery) return res.status(400).json({ code: 'UNSUPPORTED_CLOUD_PROVIDER', error: 'Supported providers: aws, gcp, vercel, proxmox, docker, mysql' });
      return res.json(await cloudDiscovery.preview({ profileId: profile }));
    } catch (error) {
      // A token gcloud handed out and Google refused is not reused (routes/gcp.js).
      if (provider === 'gcp') require('./gcp').forgetRejectedGcpToken?.(profile, error);
      handleError(res, error);
    }
  });

  router.get('/projects/:projectId/discovery/kubernetes/contexts', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      res.json({ contexts: kubernetesAdapter.listContexts({ provider: 'generic' }) });
    } catch (error) { handleError(res, error); }
  });

  router.post('/projects/:projectId/discovery/kubernetes/preview', async (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const preview = await kubernetesAdapter.preview({
        provider: 'generic', contexts: req.body?.contexts, namespaces: req.body?.namespaces,
      });
      markExistingNodes(preview.nodes, project.id);
      res.json({
        ...preview,
        projectId: project.id,
        profileId: project.profileId,
        sources: preview.sources.map(source => ({ ...source, profileId: project.profileId })),
      });
    } catch (error) { handleError(res, error); }
  });

  function linkedApplications(project) {
    if (!apmDatabase) return [];
    return apmDatabase.listApplicationsByArchitectureProjectId
      ? apmDatabase.listApplicationsByArchitectureProjectId(project.id)
      : [apmDatabase.getApplicationByArchitectureProjectId?.(project.id)].filter(Boolean);
  }

  // The connection of this computer that reaches a drawn AWS resource (#239): the account and region
  // of the node or of its registry resource, and the profile bound and verified for that account in
  // the linked application; an application from before connections uses its own profile and region.
  function awsLocator(project) {
    const applications = linkedApplications(project);
    const registered = new Map();
    const connections = new Map();
    for (const application of applications) {
      for (const resource of apmDatabase.listRegistryResources(application.id)) registered.set(resource.id, { resource, application });
      const bindings = apmDatabase.listScopeBindings(application.id).filter(binding => binding.status === 'verified' && binding.profileId);
      connections.set(application.id, apmDatabase.listApplicationScopes(application.id)
        .filter(scope => scope.provider === 'aws')
        .map(scope => ({ scope, binding: bindings.find(binding => binding.scopeKey === scope.key) }))
        .filter(item => item.binding));
    }
    return node => {
      const arn = String(node.arn || '').split(':');
      let accountId = node.accountId || (/^\d{12}$/.test(arn[4] || '') ? arn[4] : '');
      let region = node.region || arn[3] || '';
      let candidates = applications;
      const known = node.registryResourceId ? registered.get(node.registryResourceId) : null;
      if (known) {
        accountId = accountId || known.resource.scopeId || '';
        region = region || known.resource.location || '';
        candidates = [known.application];
      }
      for (const application of candidates) {
        const bound = (connections.get(application.id) || []).filter(({ scope }) =>
          (!accountId || scope.scopeId === accountId) && (!region || !scope.location || scope.location === region));
        if (bound.length === 1 || (bound.length && accountId)) {
          const [{ scope, binding }] = bound;
          return { profileId: binding.profileId, accountId: accountId || scope.scopeId, region: region || scope.location || application.region || 'us-east-1' };
        }
        if (!(connections.get(application.id) || []).length && application.provider === 'aws' && application.profileId) {
          return { profileId: application.profileId, accountId, region: region || application.region || 'us-east-1' };
        }
      }
      return null;
    };
  }

  // Every drawn resource against where it lives (#239): Kubernetes resources with free reads of the
  // Kubernetes API, AWS resources with Cloud Control reads (no charge of their own). Nothing is written.
  async function checkMap(project, document) {
    const [kubernetes, aws] = await Promise.all([
      checkKubernetesMap(document, kubernetesAdapter),
      apmDatabase ? checkAwsMap(document, { locate: awsLocator(project), ...(awsDriftReader ? { reader: awsDriftReader } : {}) })
        : Promise.resolve({ checked: 0, present: 0, changes: [], notVerified: {} }),
    ]);
    return { kubernetes, aws };
  }

  function driftResponse({ kubernetes, aws }) {
    const drift = publicDrift(kubernetes.drift);
    return {
      ...drift,
      present: drift.present + aws.present,
      changes: [...drift.changes.map(change => ({ provider: 'kubernetes', ...change })), ...aws.changes],
      aws: { checked: aws.checked, present: aws.present, notVerified: aws.notVerified },
    };
  }

  async function sendDrift(req, res) {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const graph = database.getGraph(project.id);
      res.json({ ...driftResponse(await checkMap(project, graph?.document)), projectId: project.id, revision: graph?.revision ?? null });
    } catch (error) { handleError(res, error); }
  }

  // Applies the changes the user confirmed, computed again here (never taken from the client):
  // successors take the place and relationships of what they replaced, what no longer exists leaves
  // the map, and the members of the linked application follow. One revision, with its reason.
  async function applyDrift(req, res) {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const current = database.getGraph(project.id);
      const checked = await checkMap(project, current?.document);
      const { drift, preview } = checked.kubernetes;
      const all = driftResponse(checked).changes;
      const nodeIds = Array.isArray(req.body?.nodeIds) ? req.body.nodeIds.map(String) : [];
      const chosen = nodeIds.length ? all.filter(item => nodeIds.includes(item.nodeId)) : all;
      if (!chosen.length) return res.status(409).json({ error: 'The map already matches where its resources live', drift: driftResponse(checked) });
      const kubernetesIds = chosen.filter(item => item.provider === 'kubernetes').map(item => item.nodeId);
      const operation = kubernetesIds.length
        ? refreshOperation({ drift, preview, profileId: project.profileId, nodeIds: kubernetesIds })
        : { type: 'discovery.refresh', value: { scopes: [], sources: [], nodes: [], edges: [], replacements: [], removeIds: [] } };
      operation.value.removeIds = [...operation.value.removeIds, ...chosen.filter(item => item.provider === 'aws').map(item => item.nodeId)];
      if (Number(req.body?.expectedRevision) !== current?.revision) {
        throw Object.assign(new Error('Architecture graph revision conflict'), { statusCode: 409 });
      }
      const pending = detachMembers(project, current.document, chosen);
      let graph = service.applyOperation(project.id, operation, {
        expectedRevision: database.getGraph(project.id).revision,
        author: project.profileId,
        reason: `Refresh ${chosen.length} resource${chosen.length === 1 ? '' : 's'} that changed where they live`,
      });
      const membership = attachSuccessors(pending);
      graph = reconcileLinkedApplication(project) || database.getGraph(project.id) || graph;
      log('Map refreshed from where its resources live', project.name, project.profileId, { projectId: project.id, changes: chosen.length, membership, revision: graph.revision });
      res.json({ ...graph, membership });
    } catch (error) { handleError(res, error); }
  }

  router.post('/projects/:projectId/discovery/drift', sendDrift);
  router.post('/projects/:projectId/discovery/drift-apply', applyDrift);
  router.post('/projects/:projectId/discovery/kubernetes/drift', sendDrift);
  router.post('/projects/:projectId/discovery/kubernetes/drift-apply', applyDrift);

  router.post('/projects/:projectId/discovery/kubernetes/rollouts', async (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const history = await kubernetesAdapter.rolloutHistory({
        provider: 'generic', contexts: req.body?.contexts,
      });
      res.json({ ...history, projectId: project.id });
    } catch (error) { handleError(res, error); }
  });

  router.post('/projects/:projectId/discovery/kubernetes/security', async (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const result = await kubernetesAdapter.securityFindings({
        provider: 'generic', contexts: req.body?.contexts,
      });
      const contexts = new Map(kubernetesAdapter.listContexts({ provider: 'generic' }).map(context => [context.name, context]));
      const reports = result.reports.map(({ context, report }) => {
        const clusterServer = contexts.get(context)?.server || '';
        const teamScope = teamScopeOf('kubernetes', { clusterServer });
        const finalized = finalizeAdvisor(report, {
          scopes: scopeKeys('kubernetes', { context, namespace: 'all', teamScope }),
          store: postureStore(),
        });
        return { context, ...finalized, findings: finalized.findings.filter(finding => finding.category === 'security') };
      });
      res.json({ generatedAt: result.generatedAt, reports, failures: result.failures, projectId: project.id });
    } catch (error) { handleError(res, error); }
  });

  // A project belongs to one profile; Docker hosts and database connections are added to any map,
  // so their preview and import may name the host (body.profileId, a Docker profile) to read.
  const sourceProfile = (provider, project, req) => (provider === 'docker' && typeof req.body?.profileId === 'string' && req.body.profileId ? req.body.profileId : project.profileId);
  for (const [provider, cloudDiscovery] of [['gcp', gcpDiscovery], ['vercel', vercelDiscovery], ['proxmox', proxmoxDiscovery], ['docker', dockerDiscovery], ['mysql', databaseDiscovery]]) {
    router.post(`/projects/:projectId/discovery/${provider}/preview`, async (req, res) => {
      if (!providerActive(provider)) return pluginDisabled(res, provider);
      const project = scopedProject(req, res);
      if (!project) return;
      try {
        // GCP can be limited to Infrastructure Manager deployments and labels, like AWS stacks.
        const filters = provider === 'gcp' ? { deployments: req.body?.deployments, labels: req.body?.labels } : {};
        res.json(await cloudDiscovery.preview({ profileId: sourceProfile(provider, project, req), projectId: project.id, filters }));
      } catch (error) { handleError(res, error); }
    });

    if (provider === 'gcp') {
      router.get('/projects/:projectId/discovery/gcp/groups', async (req, res) => {
        const project = scopedProject(req, res);
        if (!project) return;
        try {
          res.json(await cloudDiscovery.groups({ profileId: project.profileId }));
        } catch (error) { handleError(res, error); }
      });
    }

    router.post(`/projects/:projectId/discovery/${provider}/import`, async (req, res) => {
      if (!providerActive(provider)) return pluginDisabled(res, provider);
      const project = scopedProject(req, res);
      if (!project) return;
      try {
        let graph = await cloudDiscovery.importSelection(project.id, {
          profileId: sourceProfile(provider, project, req),
          selectedNodeIds: req.body?.selectedNodeIds,
          expectedRevision: req.body?.expectedRevision,
          author: project.profileId,
          reason: req.body?.reason,
        });
        graph = reconcileLinkedApplication(project) || graph;
        log(`${provider.toUpperCase()} resources imported`, project.name, project.profileId, {
          projectId: project.id,
          resourceCount: req.body?.selectedNodeIds?.length || 0,
          revision: graph.revision,
        });
        res.json(graph);
      } catch (error) { handleError(res, error); }
    });
  }

  router.get('/projects/:projectId/snapshots', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    res.json(database.listSnapshots(project.id));
  });

  router.post('/projects/:projectId/snapshots', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const snapshot = database.createSnapshot(project.id, req.body);
      log('Snapshot created', project.name, project.profileId, {
        projectId: project.id,
        snapshotId: snapshot.id,
        version: snapshot.version,
      });
      res.status(201).json(snapshot);
    } catch (error) { handleError(res, error); }
  });

  router.get('/projects/:projectId/snapshots/:snapshotId', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    const snapshot = database.getSnapshot(project.id, req.params.snapshotId);
    if (!snapshot) return res.status(404).json({ error: 'Architecture snapshot not found' });
    res.json(snapshot);
  });

  router.get('/projects/:projectId/snapshots/:snapshotId/diff', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      res.json(service.diffSnapshot(project.id, req.params.snapshotId));
    } catch (error) { handleError(res, error); }
  });

  router.post('/projects/:projectId/snapshots/:snapshotId/revert', (req, res) => {
    const project = scopedProject(req, res);
    if (!project) return;
    try {
      const result = service.revertSnapshot(project.id, req.params.snapshotId, {
        expectedRevision: req.body?.expectedRevision,
        name: req.body?.name,
        description: req.body?.description,
        reason: req.body?.reason,
        author: project.profileId,
      });
      result.graph = reconcileLinkedApplication(project) || result.graph;
      log('Snapshot reverted', project.name, project.profileId, {
        projectId: project.id,
        sourceSnapshotId: req.params.snapshotId,
        snapshotId: result.snapshot.id,
        revision: result.graph.revision,
      });
      res.status(201).json(result);
    } catch (error) { handleError(res, error); }
  });

  return router;
}

module.exports = { createArchitectureRouter };
