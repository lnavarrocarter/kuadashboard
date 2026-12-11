'use strict';

const express = require('express');
const { discoverResourceCandidates } = require('../lib/apm/correlation');
const { createAwsDeploymentReader } = require('../lib/apm/awsDeploymentReader');
const { createEksWorkloadReader } = require('../lib/apm/eksWorkloadReader');
const { evaluateThresholds } = require('../lib/apm/thresholds');
const { analyzeTopology } = require('../lib/apm/topologyAnalysis');
const { applicationLogHistory, loadApplicationSignals, logScopeForResource } = require('../lib/kua/relationshipSignals');
const { providerOfGroup, syncLogGroup, AWS_FIRST_LOAD_PAGES, TRANSFER_USD_PER_GB } = require('../lib/kua/applicationLogCache');
const { RESOLVABLE_TYPES } = require('../lib/kua/logSourceResolver');
const { logGroupsForResource } = require('../lib/logIntelligenceEvidence');
const { estimateLogSyncRequests } = require('../lib/logProviderSync');
const { checkRefreshMinutes } = require('../lib/plans');
const { createAwsTopologyReader } = require('../lib/apm/awsTopologyReader');
const { createCloudTopologyCache } = require('../lib/apm/cloudTopologyCache');
const { createAwsProcessTracer } = require('../lib/apm/awsProcessTracer');
const { ApplicationRegistryService, resourceOwnProvider, isCorrelatableResourceType } = require('../lib/kua/applicationRegistryService');
const { ApplicationScopeService } = require('../lib/kua/applicationScopes');
const { profilesForApplication } = require('../lib/kua/scopeCredentials');
const { applyGraphOperation } = require('../lib/architecture/graphService');
const { createDirectChanges } = require('../lib/kua/changePlans');
const { KubernetesAdapter } = require('../lib/kua/kubernetesAdapter');

const AWS_TOPOLOGY_RESOURCE_TYPES = new Set(['lambda', 'stepfunctions', 'sqs', 'eventbridge', 'ecs']);

const MAX_EDGE_BATCH = 200;

function createApmRouter({
  database,
  architectureDatabase,
  registryService,
  kubernetesAdapter = new KubernetesAdapter(),
  scheduler,
  auditLog,
  provider = 'aws',
  deploymentReader = createAwsDeploymentReader(),
  eksWorkloadReader = createEksWorkloadReader(),
  topologyReader = createAwsTopologyReader(),
  cloudTopologyCache = createCloudTopologyCache(),
  processTracer = createAwsProcessTracer(),
  logCache = () => require('../lib/awsLogCache').getLogCache(),
  syncProviderLogs = null,
  // Where an AWS resource logs, read from its configuration (#357): free control-plane reads.
  resolveLogSources = (resource, scope) => {
    const { resolveLogSources: resolve, awsSender } = require('../lib/kua/logSourceResolver');
    return resolve(resource, { send: awsSender(scope) });
  },
  checkApplicationLimit = count => require('../lib/plans').checkKuaAppLimit(count),
  // Whether a provider is on (#194): the logs of a provider whose plugin is off are not read.
  providerActive = () => true,
}) {
  if (!database || !scheduler) throw new Error('database and scheduler are required');
  const router = express.Router();
  const registry = registryService || (architectureDatabase
    ? new ApplicationRegistryService({ database, architectureDatabase })
    : null);
  const scopes = architectureDatabase ? new ApplicationScopeService({ database, architectureDatabase }) : null;

  function profileId(req, res) {
    const value = req.get('X-Profile-Id');
    if (!value) res.status(400).json({ error: 'X-Profile-Id header is required' });
    return value;
  }

  // A legacy application is read through its own provider and profile. One without a provider
  // (#149) is read through the generic routes by the local placeholder or a verified scope profile.
  function readableBy(application, profile) {
    if (application.profileId) return application.profileId === profile && application.provider === provider;
    return provider === 'generic' && profilesForApplication(database, application).has(profile);
  }

  function scopedApplication(req, res) {
    const profile = profileId(req, res);
    if (!profile) return null;
    const application = database.getApplication(req.params.applicationId);
    if (!application || !readableBy(application, profile)) {
      res.status(404).json({ error: 'Application not found' });
      return null;
    }
    return application;
  }

  function handleError(res, error) {
    const status = error.statusCode || error.$metadata?.httpStatusCode ||
      (/UNIQUE constraint failed/.test(error.message) ? 409 : 500);
    res.status(status).json({
      error: error.message || 'Internal server error',
      ...(error.code ? { code: error.code } : {}),
      ...(error.revision !== undefined ? { revision: error.revision } : {}),
      ...(error.required ? { required: error.required } : {}),
      ...(error.limit != null ? { feature: 'kuaApps', limit: error.limit, current: error.current } : {}),
    });
  }

  const resourceRevisionOf = req => ({ expectedRevision: req.body?.expectedRevision ?? req.query.expectedRevision });

  function log(action, resource, context, details) {
    auditLog?.log({ category: 'apm', action, resource, context, details });
  }

  // Review writes are recorded as change plans, like agent changes (#329): revision, per-item
  // outcome and one audit entry. The audit context says whether the UI or an agent sent them.
  const directChanges = createDirectChanges({
    apmDatabase: database,
    audit: (action, resource, { profileId, ...details }) => log(action, resource, profileId, details),
  });

  function syncCollectionTasks() {
    scheduler.syncApplicationTasks?.();
  }

  function architectureLinkStatus(application) {
    const projectIds = application.architectureProjectIds?.length
      ? application.architectureProjectIds
      : [application.architectureProjectId].filter(Boolean);
    const emptyResources = { matched: [], unmatched: [], unmatchedNodeIds: [], duplicateIdentityWarnings: [] };
    if (!projectIds.length) return { linked: false, project: null, projects: [], resources: emptyResources };
    if (!architectureDatabase) {
      throw Object.assign(new Error('Architecture integration is unavailable'), { statusCode: 503 });
    }
    const allowedProfiles = application.profileId ? new Set([application.profileId]) : profilesForApplication(database, application);
    const projects = projectIds.map(projectId => architectureDatabase.getProject(projectId))
      .filter(project => project && allowedProfiles.has(project.profileId));
    if (!projects.length) return { linked: false, status: 'missing', project: null, projects: [], resources: emptyResources };
    const graphs = projects.map(project => ({ project, graph: architectureDatabase.getGraph(project.id) }));
    const resources = database.listResources(application.id);
    const matchedNodeIds = new Set();
    const matched = [];
    const unmatched = [];
    const duplicateIdentityWarnings = [];
    for (const resource of resources) {
      const identities = [resource.arn, resource.key].filter(Boolean).map(value => String(value).toLowerCase());
      const nodes = graphs.flatMap(({ project, graph }) => (graph?.document.nodes || []).filter(node => {
        if (node.provider && node.provider !== resource.provider) return false;
        const nodeIdentities = [node.arn, node.nativeId, node.discoveryKey].filter(Boolean)
          .map(value => String(value).toLowerCase());
        return identities.some(identity => nodeIdentities.includes(identity));
      }).map(node => ({ ...node, projectId: project.id })));
      if (!nodes.length) {
        unmatched.push(resource);
        continue;
      }
      nodes.forEach(node => matchedNodeIds.add(`${node.projectId}:${node.id}`));
      matched.push({ resource, nodeIds: nodes.map(node => node.id), projectIds: nodes.map(node => node.projectId) });
      if (nodes.length > 1) duplicateIdentityWarnings.push({ resourceId: resource.id, nodeIds: nodes.map(node => `${node.projectId}:${node.id}`) });
    }
    return {
      linked: true,
      status: 'linked',
      project: projects[0],
      projects,
      resources: {
        matched,
        unmatched,
        unmatchedNodeIds: graphs.flatMap(({ project, graph }) => (graph?.document.nodes || [])
          .filter(node => !matchedNodeIds.has(`${project.id}:${node.id}`))
          .map(node => `${project.id}:${node.id}`)),
        duplicateIdentityWarnings,
      },
    };
  }

  function architectureResourceType(resource) {
    if (resource.type !== 'kubernetes') return resource.type;
    const kind = String(resource.kind || '').trim().toLowerCase();
    return {
      deployment: 'deployment', statefulset: 'statefulset', daemonset: 'daemonset',
      pod: 'pod', service: 'service', ingress: 'ingress', configmap: 'configmap',
      secret: 'secret', persistentvolumeclaim: 'pvc', pvc: 'pvc',
    }[kind] || 'kubernetes';
  }

  function architectureDocumentFromApplication(application, projectId, projectProfileId = application.profileId) {
    const resources = database.listResources(application.id);
    const nodeIdByResourceId = new Map();
    const nodes = resources.map(resource => {
      const id = `apm-resource:${resource.id}`;
      nodeIdByResourceId.set(resource.id, id);
      const isKubernetes = resource.type === 'kubernetes';
      return {
        id,
        name: resource.name,
        provider: resourceOwnProvider(resource),
        resourceType: architectureResourceType(resource),
        kind: resource.kind || resource.type,
        nativeId: resource.arn || resource.key,
        discoveryKey: resource.key,
        arn: resource.arn || null,
        kubeContext: resource.kubeContext || '',
        namespace: resource.namespace || '',
        region: isKubernetes ? '' : application.region,
        sourceId: `apm:application:${application.id}`,
        manual: true,
        evidence: [{ type: 'apm_membership', sourceId: `apm:application:${application.id}`, values: [resource.id, resource.associationSource] }],
      };
    });
    const edges = database.listEdges(application.id).flatMap(edge => {
      const sourceNodeId = nodeIdByResourceId.get(edge.sourceResourceId);
      const targetNodeId = nodeIdByResourceId.get(edge.targetResourceId);
      if (!sourceNodeId || !targetNodeId) return [];
      return [{
        id: `apm-edge:${edge.id}`,
        sourceNodeId,
        targetNodeId,
        relationType: edge.relationType,
        status: 'manual',
        confidence: 1,
        evidence: [{ type: 'apm_confirmed_dependency', sourceId: `apm:application:${application.id}`, values: [edge.id] }],
      }];
    });
    const bindings = new Map(database.listScopeBindings(application.id).map(binding => [binding.scopeKey, binding]));
    const scopes = application.profileId
      ? [{ id: `apm:application:${application.id}`, provider: application.provider, profileId: projectProfileId, region: application.region }]
      : database.listApplicationScopes(application.id).map(scope => ({
        id: scope.key,
        provider: scope.provider,
        scopeId: scope.scopeId,
        location: scope.location,
        profileId: bindings.get(scope.key)?.profileId || projectProfileId,
      }));
    return {
      projectId,
      scopes: scopes.length ? scopes : [{ id: `apm:application:${application.id}`, provider: application.provider || 'generic', profileId: projectProfileId }],
      sources: [{ id: `apm:application:${application.id}`, type: 'apm_application', provider: application.provider || 'generic', profileId: projectProfileId, name: application.name, readOnly: true }],
      nodes,
      edges,
    };
  }

  router.get('/applications', (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    const own = database.listApplications({ provider, profileId: profile, region: req.query.region || undefined });
    const providerLess = provider === 'generic'
      ? database.listApplications().filter(application => !application.profileId && readableBy(application, profile))
      : [];
    res.json([...own, ...providerLess]);
  });

  router.post('/applications', (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    try {
      checkApplicationLimit(database.listApplications().length);
      const application = database.createApplication({ ...req.body, provider, profileId: profile });
      syncCollectionTasks();
      log('Application created', application.name, profile, { region: application.region });
      res.status(201).json(application);
    } catch (error) { handleError(res, error); }
  });

  function reconcileRegistry(application) {
    if (!registry || !application) return null;
    // A resource in a new account or kube context adds that scope to the application (#149).
    scopes?.syncLegacyScopes(application);
    return registry.reconcile(application);
  }

  router.post('/candidates', (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    const resources = req.body?.resources;
    if (!Array.isArray(resources) || resources.length > 500 ||
        resources.some(resource => !resource || typeof resource !== 'object' || Array.isArray(resource))) {
      return res.status(400).json({ error: 'resources must be an array with at most 500 objects' });
    }
    const applications = database.listApplications({ provider, profileId: profile });
    const candidateApplication = req.body?.application;
    if (candidateApplication?.name && !applications.some(application =>
      application.name.trim().toLowerCase() === String(candidateApplication.name).trim().toLowerCase())) {
      applications.push({ ...candidateApplication, id: null });
    }
    res.json({
      estimate: { awsRequests: 0, kubernetesRequests: 0 },
      candidates: discoverResourceCandidates(resources, applications),
    });
  });

  router.get('/deployments', async (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    try {
      res.json(await deploymentReader.listDeployments({
        profileId: profile,
        region: req.query.region || 'us-east-1',
      }));
    } catch (error) { handleError(res, error); }
  });

  router.post('/deployment-resources', async (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    try {
      res.json(await deploymentReader.preview({
        profileId: profile,
        region: req.body?.region || 'us-east-1',
        stackNames: req.body?.stackNames,
      }));
    } catch (error) { handleError(res, error); }
  });

  async function listKubernetesWorkloads(req, res) {
    const profile = profileId(req, res);
    if (!profile) return;
    try {
      const contexts = String(req.query.contexts || '').split(',').map(value => value.trim()).filter(Boolean);
      res.json(await eksWorkloadReader.listWorkloads({ provider, contexts }));
    } catch (error) { handleError(res, error); }
  }

  // ── CloudFormation stack ↔ KUA Application ──
  // Stack resources are read with the same deployment reader as the setup flow,
  // so a linked stack yields the same resource keys as adding them by hand.

  async function stackResourceKeys(profile, region, stackName) {
    const preview = await deploymentReader.preview({ profileId: profile, region, stackNames: [stackName] });
    return preview.resources || [];
  }

  // Applications of this profile that already contain resources of the stack.
  router.get('/stack-applications', async (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    const stackName = String(req.query.stackName || '');
    const region = String(req.query.region || 'us-east-1');
    if (!/^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(stackName)) return res.status(400).json({ error: 'Invalid stack name' });
    try {
      const stackResources = await stackResourceKeys(profile, region, stackName);
      const keys = new Set(stackResources.map(resource => resource.key));
      const applications = database.listApplications({ profileId: profile })
        .map(application => {
          const resources = database.listResources(application.id);
          const matched = resources.filter(resource => keys.has(resource.key)).length;
          return { applicationId: application.id, name: application.name, environment: application.environment || '', region: application.region, matched, total: resources.length };
        })
        .filter(item => item.matched > 0);
      res.json({ stackName, linkable: stackResources.length, applications });
    } catch (error) { handleError(res, error); }
  });

  // Adds the stack's supported resources to an application (skips those already in it).
  router.post('/applications/:applicationId/link-stack', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    const stackName = String(req.body?.stackName || '');
    if (!/^[A-Za-z][A-Za-z0-9-]{0,127}$/.test(stackName)) return res.status(400).json({ error: 'Invalid stack name' });
    try {
      const stackResources = await stackResourceKeys(application.profileId, req.body?.region || application.region, stackName);
      const inputs = stackResources.map(resource => ({
        type: resource.type, key: resource.key, arn: resource.arn, name: resource.name, service: resource.service,
        kind: resource.kind, logGroup: resource.type === 'lambda' ? `/aws/lambda/${resource.name}` : null,
        associationSource: 'deployment',
      }));
      let added;
      if (registry) {
        // The common membership service (#150): idempotent, revision-checked, and linking the stack
        // again brings back resources the user had detached.
        const { results } = registry.attachResources(application, inputs, { ...resourceRevisionOf(req), clearDetachments: true });
        const failed = results.find(result => result.error);
        if (failed) throw Object.assign(new Error(failed.error), { statusCode: 400 });
        added = results.filter(result => result.created).map(result => result.resource);
        scopes?.syncLegacyScopes(database.getApplication(application.id));
      } else {
        added = inputs.map((input, index) => database.attachResource(application.id, input, index === 0 ? resourceRevisionOf(req) : {})).filter(result => result.created).map(result => result.resource);
      }
      log('CloudFormation stack linked', stackName, application.profileId, { application: application.name, added: added.length });
      res.json({ added: added.length, alreadyLinked: stackResources.length - added.length, resources: added });
    } catch (error) { handleError(res, error); }
  });

  router.get('/kubernetes-workloads', listKubernetesWorkloads);
  router.get('/eks-workloads', listKubernetesWorkloads);

  router.get('/kubernetes-contexts', (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    try {
      res.json({ contexts: eksWorkloadReader.listContexts({ provider }) });
    } catch (error) { handleError(res, error); }
  });

  router.get('/applications/:applicationId/discovery/kubernetes/contexts', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      res.json({ applicationId: application.id, contexts: kubernetesAdapter.listContexts({ provider }) });
    } catch (error) { handleError(res, error); }
  });

  router.post('/applications/:applicationId/discovery/kubernetes/preview', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const preview = await kubernetesAdapter.preview({
        provider,
        contexts: req.body?.contexts,
        namespaces: req.body?.namespaces,
      });
      res.json({
        ...preview,
        applicationId: application.id,
        profileId: application.profileId,
        sources: preview.sources.map(source => ({ ...source, profileId: application.profileId })),
      });
    } catch (error) { handleError(res, error); }
  });

  router.get('/applications/:applicationId', (req, res) => {
    const application = scopedApplication(req, res);
    if (application) res.json(application);
  });

  router.patch('/applications/:applicationId', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const changes = req.body || {};
      const localPollingOnly = Object.keys(changes).length === 1
        && Object.prototype.hasOwnProperty.call(changes, 'pollingEnabled');
      const updated = localPollingOnly
        ? database.setApplicationPollingEnabled(application.id, changes.pollingEnabled)
        : database.updateApplication(application.id, changes);
      syncCollectionTasks();
      log('Application updated', updated.name, updated.profileId, {
        pollingEnabled: updated.pollingEnabled,
      });
      res.json(updated);
    } catch (error) { handleError(res, error); }
  });

  router.delete('/applications/:applicationId', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    database.deleteApplication(application.id);
    syncCollectionTasks();
    log('Application deleted', application.name, application.profileId);
    res.status(204).end();
  });

  router.get('/applications/:applicationId/architecture-link', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      res.json(architectureLinkStatus(application));
    } catch (error) { handleError(res, error); }
  });

  router.patch('/applications/:applicationId/architecture-link', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      if (!architectureDatabase) throw Object.assign(new Error('Architecture integration is unavailable'), { statusCode: 503 });
      const projectId = String(req.body?.projectId || '').trim();
      if (!projectId) throw Object.assign(new Error('projectId is required'), { statusCode: 400 });
      const project = architectureDatabase.getProject(projectId);
      if (!project || project.profileId !== application.profileId) {
        throw Object.assign(new Error('Architecture project not found'), { statusCode: 404 });
      }
      const updated = database.updateArchitectureProjectLink(application.id, project.id);
      reconcileRegistry(updated);
      log('Architecture project linked', application.name, application.profileId, { projectId: project.id });
      res.json({ application: updated, ...architectureLinkStatus(updated) });
    } catch (error) { handleError(res, error); }
  });

  router.post('/applications/:applicationId/architecture-link/project', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      if (!architectureDatabase) throw Object.assign(new Error('Architecture integration is unavailable'), { statusCode: 503 });
      const projectProfileId = application.profileId || profileId(req, res);
      if (!projectProfileId) return;
      const project = architectureDatabase.createProject({
        profileId: projectProfileId,
        name: String(req.body?.name || application.name).trim(),
        description: String(req.body?.description || `Architecture view for ${application.name}`).trim(),
      });
      const document = architectureDocumentFromApplication(application, project.id, projectProfileId);
      const graph = architectureDatabase.saveGraph(project.id, document, {
        expectedRevision: 0,
        change: {
          type: 'apm.architecture_project.create', subjectType: 'application', subjectId: application.id,
          author: application.profileId, reason: 'Create Architecture view from confirmed APM membership',
        },
      });
      const updated = database.updateArchitectureProjectLink(application.id, project.id);
      reconcileRegistry(updated);
      log('Architecture project created and linked', application.name, application.profileId, { projectId: project.id });
      res.status(201).json({ application: updated, graph, ...architectureLinkStatus(updated) });
    } catch (error) { handleError(res, error); }
  });

  router.delete('/applications/:applicationId/architecture-link', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const projectId = String(req.query.projectId || req.body?.projectId || '').trim();
      const updated = projectId
        ? database.unlinkArchitectureProject(application.id, projectId)
        : database.updateArchitectureProjectLink(application.id, null);
      reconcileRegistry(updated);
      log('Architecture project unlinked', application.name, application.profileId, {
        projectId: projectId || 'all',
      });
      res.json(updated);
    } catch (error) { handleError(res, error); }
  });

  router.get('/applications/:applicationId/registry', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const resources = database.listRegistryResources(application.id);
      const resourcesById = new Map(resources.map(resource => [resource.id, resource]));
      res.json({
        projectId: application.architectureProjectIds || [application.architectureProjectId].filter(Boolean),
        resources: resources.map(resource => ({
          ...resource,
          correlatable: isCorrelatableResourceType(resource.resourceType),
          divergent: isCorrelatableResourceType(resource.resourceType) && (resource.sources || []).length < 2,
        })),
        relationships: database.listRegistryRelationships(application.id).map(relationship => ({
          ...relationship,
          divergent: relationship.status === 'suggested',
          // The review UI needs to name both ends; the registry rows only carry ids.
          sourceName: resourcesById.get(relationship.sourceResourceId)?.displayName || '',
          sourceType: resourcesById.get(relationship.sourceResourceId)?.resourceType || '',
          targetName: resourcesById.get(relationship.targetResourceId)?.displayName || '',
          targetType: resourcesById.get(relationship.targetResourceId)?.resourceType || '',
        })),
        syncStatus: database.getRegistrySyncStatus(application.id),
      });
    } catch (error) { handleError(res, error); }
  });

  router.post('/applications/:applicationId/registry/relationships/:relationshipId/review', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const decision = String(req.body?.decision || '');
      if (!['accept', 'reject'].includes(decision)) {
        throw Object.assign(new Error('decision must be accept or reject'), { statusCode: 400 });
      }
      if (!architectureDatabase) throw Object.assign(new Error('Architecture integration is unavailable'), { statusCode: 503 });
      const projectIds = application.architectureProjectIds?.length
        ? application.architectureProjectIds
        : [application.architectureProjectId].filter(Boolean);
      let project = null;
      let graph = null;
      let edge = null;
      for (const projectId of projectIds) {
        const candidate = architectureDatabase.getProject(projectId);
        if (!candidate || candidate.profileId !== application.profileId) continue;
        const candidateGraph = architectureDatabase.getGraph(candidate.id);
        const candidateEdge = (candidateGraph?.document?.edges || []).find(item => item.registryRelationshipId === req.params.relationshipId);
        if (candidateEdge) {
          project = candidate;
          graph = candidateGraph;
          edge = candidateEdge;
          break;
        }
      }
      if (!project || !graph || !edge) throw Object.assign(new Error('Relationship not found in the linked Architecture projects'), { statusCode: 404 });
      const { result, change } = directChanges.record({
        application,
        operation: 'relationship.review',
        input: { relationshipId: req.params.relationshipId, decision },
        auditAction: `Relationship ${decision}ed`,
        details: { profileId: application.profileId, relationshipId: req.params.relationshipId, edgeId: edge.id },
        run: () => {
          // The Architecture graph has its own revision: a graph changed meanwhile is a conflict.
          const document = applyGraphOperation(graph.document, {
            type: 'edge.review', subjectId: edge.id, value: { decision },
          });
          architectureDatabase.saveGraph(project.id, document, {
            expectedRevision: graph.revision, type: 'edge.review', summary: `Relationship ${decision}ed from Observability`,
          });
          return reconcileRegistry(database.getApplication(application.id));
        },
      });
      res.json({ decision, relationshipId: req.params.relationshipId, syncStatus: result?.syncStatus || null, change });
    } catch (error) { handleError(res, error); }
  });

  router.post('/applications/:applicationId/registry/reconcile', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      if (!registry) throw Object.assign(new Error('Architecture integration is unavailable'), { statusCode: 503 });
      const result = registry.reconcile(application);
      log('Shared registry reconciled', application.name, application.profileId, {
        resourceCount: result.resources.length, relationshipCount: result.relationships.length,
      });
      res.json(result);
    } catch (error) { handleError(res, error); }
  });

  router.get('/applications/:applicationId/thresholds', (req, res) => {
    const application = scopedApplication(req, res);
    if (application) res.json(application.thresholds);
  });

  router.patch('/applications/:applicationId/thresholds', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const thresholds = database.updateThresholds(application.id, req.body);
      log('Thresholds updated', application.name, application.profileId, {
        fields: Object.keys(req.body || {}),
      });
      res.json(thresholds);
    } catch (error) { handleError(res, error); }
  });

  router.get('/applications/:applicationId/resources', (req, res) => {
    const application = scopedApplication(req, res);
    if (application) res.json(database.listResources(application.id));
  });

  router.post('/applications/:applicationId/resources', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const result = registry
        ? registry.attachResource(application, req.body, resourceRevisionOf(req))
        : database.attachResource(application.id, req.body, resourceRevisionOf(req));
      const { resource } = result;
      if (!registry) reconcileRegistry(database.getApplication(application.id));
      log('Resource associated', `${resource.type}/${resource.name}`, application.profileId, {
        source: resource.associationSource, created: result.created,
      });
      res.status(result.created ? 201 : 200).json(resource);
    } catch (error) { handleError(res, error); }
  });

  router.patch('/applications/:applicationId/resources/:resourceId', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    const resource = database.getResource(req.params.resourceId);
    if (!resource || resource.applicationId !== application.id) return res.status(404).json({ error: 'Resource not found' });
    try {
      const updated = registry
        ? registry.updateResource(application, resource.id, req.body, resourceRevisionOf(req)).resource
        : database.updateResource(resource.id, req.body, resourceRevisionOf(req));
      if (!registry) reconcileRegistry(database.getApplication(application.id));
      log('Resource updated', `${updated.type}/${updated.name}`, application.profileId, { enabled: updated.enabled });
      res.json(updated);
    } catch (error) { handleError(res, error); }
  });

  router.delete('/applications/:applicationId/resources/:resourceId', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    const resource = database.getResource(req.params.resourceId);
    if ((!resource || resource.applicationId !== application.id) &&
        (!registry || !database.isRegistryResourceDetached(application.id, req.params.resourceId))) {
      return res.status(404).json({ error: 'Resource not found' });
    }
    try {
      if (registry) registry.detachResource(application, req.params.resourceId, resourceRevisionOf(req));
      else {
        database.removeResource(resource.id, resourceRevisionOf(req));
        reconcileRegistry(database.getApplication(application.id));
      }
    } catch (error) { return handleError(res, error); }
    if (resource) log('Resource removed', `${resource.type}/${resource.name}`, application.profileId);
    res.status(204).end();
  });

  // Observed evidence from each resource's local CloudWatch/Kubernetes cache scope.
  // A failure here never blocks the structural assessment.
  async function logEvidenceFor(application, resources, edges) {
    try {
      return (await loadApplicationSignals({ apmDatabase: database, application, cache: logCache() })).evidence;
    } catch (error) {
      console.warn('[apm] log evidence:', error.message);
      return null;
    }
  }

  function cloudTopologyScope(resources, edges) {
    const cloudResourceIds = new Set(resources.filter(resource => AWS_TOPOLOGY_RESOURCE_TYPES.has(resource.type)).map(resource => resource.id));
    return {
      cloudResources: resources.filter(resource => cloudResourceIds.has(resource.id)),
      cloudEdges: edges.filter(edge => cloudResourceIds.has(edge.sourceResourceId) && cloudResourceIds.has(edge.targetResourceId)),
    };
  }

  router.get('/applications/:applicationId/topology', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    const resources = database.listResources(application.id);
    const edges = database.listEdges(application.id);
    // The last cloud analysis, if any, without querying AWS (#328).
    const { cloudResources, cloudEdges } = cloudTopologyScope(resources, edges);
    const cloudEvidence = provider === 'aws' ? cloudTopologyCache.read(application, cloudResources, cloudEdges) || {} : {};
    res.json({
      application,
      resources,
      edges,
      analysis: analyzeTopology(application, resources, edges, cloudEvidence, await logEvidenceFor(application, resources, edges)),
    });
  });

  router.post('/applications/:applicationId/topology/analyze-cloud', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    if (provider !== 'aws') return res.status(400).json({ error: 'Cloud topology analysis is only available for AWS applications' });
    try {
      const resources = database.listResources(application.id);
      const edges = database.listEdges(application.id);
      const { cloudResources, cloudEdges } = cloudTopologyScope(resources, edges);
      // A recent analysis of the same resources is reused unless the caller asks to refresh (#328).
      let evidence = req.body?.refresh === true ? null : cloudTopologyCache.read(application, cloudResources, cloudEdges);
      if (evidence?.state !== 'current') {
        // Cached unfiltered, so confirming a dependency later never invalidates it.
        const fresh = await topologyReader.analyze({ application, resources: cloudResources, edges: [] });
        cloudTopologyCache.store(application, cloudResources, fresh);
        evidence = { ...cloudTopologyCache.read(application, cloudResources, cloudEdges), cached: false };
        log('Cloud topology analyzed', application.name, application.profileId, { requests: fresh.requests });
      } else {
        evidence = { ...evidence, cached: true };
      }
      res.json({ application, resources, edges, analysis: analyzeTopology(application, resources, edges, evidence, await logEvidenceFor(application, resources, edges)) });
    } catch (error) { handleError(res, error); }
  });

  router.post('/applications/:applicationId/process-traces', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    if (provider !== 'aws') return res.status(400).json({ error: 'Process tracing is only available for AWS applications' });
    try {
      const result = await processTracer.trace({
        application,
        resources: database.listResources(application.id),
        database,
        requestId: req.body?.requestId,
        executionArn: req.body?.executionArn,
        stateMachineArn: req.body?.stateMachineArn,
        includeData: req.body?.includeData === true,
      });
      log('Process trace queried', application.name, application.profileId, {
        requests: result.requests, traces: result.traces.length,
      });
      res.json(result);
    } catch (error) { handleError(res, error); }
  });

  router.post('/applications/:applicationId/edges', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const edge = database.addEdge(application.id, req.body);
      reconcileRegistry(database.getApplication(application.id));
      log('Dependency confirmed', edge.id, application.profileId);
      res.status(201).json(edge);
    } catch (error) { handleError(res, error); }
  });

  // Confirms many dependencies at once with one registry reconciliation (#327), instead of
  // one request and one full reconciliation per dependency.
  router.post('/applications/:applicationId/edges/batch', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const edges = req.body?.edges;
      if (!Array.isArray(edges) || !edges.length || edges.length > MAX_EDGE_BATCH) {
        throw Object.assign(new Error(`edges must be a list of 1 to ${MAX_EDGE_BATCH} dependencies`), { statusCode: 400 });
      }
      const { result: { results, created, registryResult }, change } = directChanges.record({
        application,
        operation: 'edge.confirm-batch',
        input: { requested: edges.length, expectedRevision: req.body?.expectedRevision ?? null },
        auditAction: 'Dependencies confirmed',
        details: result => ({ profileId: application.profileId, created: result.created, requested: edges.length }),
        run: () => {
          const outcome = database.addEdges(application.id, edges, { expectedRevision: req.body?.expectedRevision });
          return {
            ...outcome,
            registryResult: outcome.created ? reconcileRegistry(database.getApplication(application.id)) : null,
            // Per-item outcome of the plan: an invalid dependency is a failed item (partial result).
            items: outcome.results.map((item, index) => ({
              index, outcome: item.status === 'invalid' ? 'failed' : item.status, ...(item.reason ? { reason: item.reason } : {}),
            })),
          };
        },
      });
      res.json({
        results,
        created,
        exists: results.filter(result => result.status === 'exists').length,
        invalid: results.filter(result => result.status === 'invalid').length,
        syncStatus: registryResult?.syncStatus || null,
        change,
      });
    } catch (error) { handleError(res, error); }
  });

  router.delete('/applications/:applicationId/edges/:edgeId', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    const edge = database.listEdges(application.id).find(item => item.id === req.params.edgeId);
    if (!edge) return res.status(404).json({ error: 'Dependency not found' });
    database.removeEdge(edge.id);
    reconcileRegistry(database.getApplication(application.id));
    log('Dependency removed', edge.id, application.profileId);
    res.status(204).end();
  });

  router.get('/applications/:applicationId/overview', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    const overview = database.getOverview(application.id, { from: req.query.from, to: req.query.to });
    const now = Date.now();
    const logHistory = await applicationLogHistory({
      apmDatabase: database, application, cache: logCache(), from: now - 2 * 24 * 60 * 60 * 1000, to: now,
    });
    res.json({
      ...overview,
      health: evaluateThresholds(overview.metrics, application.thresholds, logHistory.health),
      logHealth: logHistory.health,
      latestRun: database.getLatestCollectionRun(application.id),
    });
  });

  router.get('/applications/:applicationId/log-series', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    const end = Number(req.query.to) || Date.now();
    const start = Number(req.query.from) || end - 24 * 60 * 60 * 1000;
    res.json(await applicationLogHistory({
      apmDatabase: database, application, cache: logCache(), from: start, to: end,
    }));
  });

  function logCacheTarget(application, resourceId, { allowEmpty = false } = {}) {
    const resource = database.listResources(application.id).find(item => item.id === resourceId);
    if (!resource || !resource.enabled) throw Object.assign(new Error('Enabled application resource not found'), { statusCode: 404 });
    const scope = logScopeForResource(database, application, resource);
    if (!scope) throw Object.assign(new Error('No verified profile and region reaches this resource'), { statusCode: 409 });
    if (allowEmpty && !logGroupsForResource(resource).length) return { resource, scope, groups: [] };
    // Every provider with a log source (#356): CloudWatch and Kubernetes workloads too.
    const groups = logGroupsForResource(resource);
    const off = groups.map(group => providerOfGroup(scope, group)).find(item => !providerActive(item));
    if (off) throw Object.assign(new Error(`The ${off} plugin is turned off. Turn it on in Plugins/Connections.`), { statusCode: 404, code: 'PLUGIN_DISABLED' });
    if (!groups.length) throw Object.assign(new Error('This resource has no known log source'), { statusCode: 400 });
    return { resource, scope, groups };
  }

  router.get('/applications/:applicationId/log-cache/estimate', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const { resource, scope, groups } = logCacheTarget(application, req.query.resourceId);
      const estimates = groups.map(logGroup => {
        const provider = providerOfGroup(scope, logGroup);
        return { logGroup, provider, requests: provider === 'aws' ? AWS_FIRST_LOAD_PAGES : estimateLogSyncRequests(provider) || 1 };
      });
      const aws = estimates.some(item => item.provider === 'aws');
      res.json({
        resourceId: resource.id, region: scope.region, groups: estimates,
        estimatedRequestsPerSync: estimates.reduce((sum, item) => sum + item.requests, 0), cloudReads: false,
        cost: { usd: 0, transferUsdPerGb: aws ? TRANSFER_USD_PER_GB : 0 },
      });
    } catch (error) { handleError(res, error); }
  });

  router.get('/applications/:applicationId/log-cache', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      // Every resource answers (#358): one without known groups says why (logSources), or that it can be read.
      const { resource, scope, groups } = logCacheTarget(application, req.query.resourceId, { allowEmpty: true });
      const cache = logCache();
      const sources = resource.metadata?.logSources || null;
      res.json({
        resourceId: resource.id,
        groups: groups.map(logGroup => ({ logGroup, provider: providerOfGroup(scope, logGroup), cache: cache.describeGroup(scope.profileId, scope.region, logGroup) })),
        sources,
        resolvable: (resource.provider || 'aws') === 'aws' && RESOLVABLE_TYPES.has(resource.type),
      });
    } catch (error) { handleError(res, error); }
  });

  // Cached events of a resource, newest first (#358). Never calls the cloud.
  router.get('/applications/:applicationId/log-cache/events', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const { resource, scope, groups } = logCacheTarget(application, req.query.resourceId, { allowEmpty: true });
      const cache = logCache();
      const cached = groups.filter(logGroup => cache.describeGroup(scope.profileId, scope.region, logGroup));
      const to = Number(req.query.to) || Date.now();
      const from = Number(req.query.from) || to - 3 * 60 * 60 * 1000;
      const limit = Math.max(1, Math.min(Number(req.query.limit) || 300, 1000));
      const events = [];
      for (const logGroup of cached) {
        for (const event of await cache.query({ ...scope, logGroup, from, to, limit })) events.push({ ...event, logGroup });
      }
      events.sort((a, b) => b.timestamp - a.timestamp);
      res.json({
        resourceId: resource.id, cached: cached.length > 0, from, to,
        groups: cached.map(logGroup => ({ logGroup, cache: cache.describeGroup(scope.profileId, scope.region, logGroup) })),
        events: events.slice(0, limit),
      });
    } catch (error) { handleError(res, error); }
  });

  // Reads again where the logs of an AWS resource go (#357, #358): free control-plane reads.
  router.post('/applications/:applicationId/log-cache/sources', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const resource = database.listResources(application.id).find(item => item.id === req.body?.resourceId);
      if (!resource || !resource.enabled) throw Object.assign(new Error('Enabled application resource not found'), { statusCode: 404 });
      if (!RESOLVABLE_TYPES.has(resource.type)) throw Object.assign(new Error('KUA cannot read where this resource logs'), { statusCode: 400 });
      const scope = logScopeForResource(database, application, resource);
      if (!scope) throw Object.assign(new Error('No verified profile and region reaches this resource'), { statusCode: 409 });
      const sources = await resolveLogSources(resource, scope);
      database.setResourceLogSources(resource.id, sources);
      res.json({ resourceId: resource.id, sources });
    } catch (error) { handleError(res, error); }
  });

  router.post('/applications/:applicationId/log-cache', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const { resource, scope, groups } = logCacheTarget(application, req.body?.resourceId);
      const hours = req.body?.historyHours === undefined ? 24 : Number(req.body.historyHours);
      if (!Number.isFinite(hours) || hours < 0 || hours > 168) throw Object.assign(new Error('historyHours must be between 0 and 168'), { statusCode: 400 });
      const refreshMinutes = 'refreshMinutes' in (req.body || {}) ? checkRefreshMinutes(req.body.refreshMinutes) : undefined;
      const cache = logCache();
      const sync = syncProviderLogs
        ? target => syncProviderLogs({ cache, ...target })
        : target => syncLogGroup({ cache, ...target });
      await cache.ready();
      const results = [];
      for (const logGroup of groups) {
        const provider = providerOfGroup(scope, logGroup);
        cache.enable({ ...scope, logGroup, historyMs: provider === 'vercel' ? 0 : hours * 60 * 60 * 1000 });
        cache.addOwner?.({ applicationId: application.id, resourceId: resource.id, ...scope, logGroup });
        if (refreshMinutes !== undefined) cache.setRefresh({ ...scope, logGroup, minutes: refreshMinutes });
        const result = await sync({ ...scope, logGroup, provider, latestOnly: false });
        results.push({ logGroup, result, cache: cache.describeGroup(scope.profileId, scope.region, logGroup) });
      }
      res.json({ resourceId: resource.id, results });
    } catch (error) { handleError(res, error); }
  });

  router.patch('/applications/:applicationId/log-cache', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    if (!('refreshMinutes' in (req.body || {}))) return res.status(400).json({ error: 'refreshMinutes is required' });
    try {
      const { resource, scope, groups } = logCacheTarget(application, req.body?.resourceId);
      const minutes = checkRefreshMinutes(req.body.refreshMinutes);
      const cache = logCache();
      const results = groups.map(logGroup => {
        if (!cache.describeGroup(scope.profileId, scope.region, logGroup)) throw Object.assign(new Error('Log group is not cached'), { statusCode: 404 });
        return { logGroup, cache: cache.setRefresh({ ...scope, logGroup, minutes }) };
      });
      res.json({ resourceId: resource.id, results });
    } catch (error) { handleError(res, error); }
  });

  router.delete('/applications/:applicationId/log-cache', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const { resource, scope, groups } = logCacheTarget(application, req.query.resourceId);
      const cache = logCache();
      const removed = groups.filter(logGroup => {
        const existed = !!cache.describeGroup(scope.profileId, scope.region, logGroup);
        cache.disable({ ...scope, logGroup });
        return existed;
      }).length;
      log('Log cache disabled', application.name, application.profileId, { resourceId: resource.id, removed });
      res.json({ resourceId: resource.id, removed });
    } catch (error) { handleError(res, error); }
  });

  router.get('/applications/:applicationId/series', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    if (!req.query.metric) return res.status(400).json({ error: 'metric query parameter is required' });
    const end = Number(req.query.to) || Date.now();
    const start = Number(req.query.from) || end - 24 * 60 * 60 * 1000;
    res.json(database.getMetricSeries({
      applicationId: application.id,
      resourceId: req.query.resourceId || undefined,
      resourceType: req.query.resourceType || undefined,
      kind: req.query.kind || undefined,
      metricName: req.query.metric,
      from: start,
      to: end,
    }));
  });

  router.get('/applications/:applicationId/forecast', (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    const lambdaCount = database.listResources(application.id, { enabledOnly: true })
      .filter(resource => resource.type === 'lambda').length;
    res.json({
      lambdaCount,
      cadenceMinutes: 30,
      monthlyRequestsExpected: lambdaCount * 48 * 30,
      monthlyRequestsMaximum: lambdaCount * 48 * 30 * 2,
      localMonthlyLimit: 100000,
    });
  });

  router.post('/applications/:applicationId/collect-now', async (req, res) => {
    const application = scopedApplication(req, res);
    if (!application) return;
    try {
      const result = await scheduler.collectApplication(application.id, { trigger: 'manual' });
      if (result.skipped) return res.status(409).json(result);
      log('Manual collection', application.name, application.profileId, {
        status: result.run.status,
        requestCount: result.run.requestCount,
      });
      res.status(result.run.status === 'budget_exhausted' ? 429 : 200).json(result);
    } catch (error) { handleError(res, error); }
  });

  router.get('/usage', (req, res) => {
    const profile = profileId(req, res);
    if (!profile) return;
    res.json(database.getApiUsage(profile));
  });

  return router;
}

module.exports = { createApmRouter };
