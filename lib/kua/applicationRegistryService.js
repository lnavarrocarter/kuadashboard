'use strict';

const { mergeSameResourceNodes } = require('../architecture/sameResource');
const crypto = require('crypto');
const { DECLARATIVE_CONFIDENCE } = require('../architecture/graphService');
const { portableResourceIdentity, normalizeScope } = require('./applicationContract');
const { countTaskWork } = require('./taskJournal');

function stableId(prefix, value) {
  return `${prefix}:${crypto.createHash('sha256').update(value).digest('hex').slice(0, 24)}`;
}

function canonicalResource(input) {
  const provider = String(input.provider || '').trim().toLowerCase();
  const profileId = String(input.profileId || '').trim();
  const scopeId = String(input.scopeId || '').trim();
  const location = String(input.location || '').trim();
  const nativeIdentifier = String(input.nativeIdentifier || '').trim();
  const resourceType = String(input.resourceType || '').trim().toLowerCase();
  const displayName = String(input.displayName || '').trim();
  if (!provider || !nativeIdentifier || !resourceType || !displayName) {
    throw new Error('Canonical resource requires provider, identifier, type and name');
  }
  // Identity v2 (lib/kua/applicationContract.js): the profile stays as local lineage only, so the
  // same resource reached through two profiles, or on two computers, is one resource.
  const { id, identityKey } = portableResourceIdentity({ provider, scopeId, location, resourceType, nativeIdentifier });
  return {
    ...input,
    id,
    identityKey,
    provider,
    profileId,
    scopeId,
    location,
    nativeIdentifier,
    resourceType,
    displayName,
  };
}

function awsArnScope(arn) {
  const parts = String(arn || '').split(':');
  return parts[0] === 'arn' && parts[1] === 'aws' ? { scopeId: parts[4] || '', location: parts[3] || '' } : {};
}

function canonicalKubernetesType(resource) {
  if (resource.type !== 'kubernetes') return resource.type;
  const kind = String(resource.kind || '').trim().toLowerCase();
  return {
    deployment: 'deployment', statefulset: 'statefulset', daemonset: 'daemonset', pod: 'pod',
    service: 'service', ingress: 'ingress', configmap: 'configmap', secret: 'secret',
    persistentvolumeclaim: 'pvc', pvc: 'pvc', persistentvolume: 'pv', pv: 'pv', node: 'node',
    cronjob: 'cronjob', job: 'job',
  }[kind] || 'kubernetes';
}

function apmArchitectureType(type) {
  const normalized = String(type || '').trim().toLowerCase();
  return normalized === 'loadbalancer' || normalized === 'aws::elasticloadbalancingv2::loadbalancer'
    ? 'elb'
    : normalized;
}

const PROVIDER_BY_RESOURCE_TYPE = {
  kubernetes: 'kubernetes',
  'gcp-cloud-run': 'gcp',
  'gcp-function': 'gcp',
  'vercel-project': 'vercel',
};

// A resource's provider must come from what it actually is, never from its parent application's
// hosting cloud (e.g. a Kubernetes workload inside an AWS-hosted EKS app is still provider "kubernetes").
function resourceOwnProvider(resource) {
  // Every gcp-* type is a GCP resource (#282), every proxmox-* one a Proxmox VE resource (#195).
  const type = String(resource.type || '');
  // Every docker-* one a Docker resource, a database connection one of the Databases plugin (#197).
  return PROVIDER_BY_RESOURCE_TYPE[type] || (type.startsWith('gcp-') ? 'gcp' : type.startsWith('proxmox-') ? 'proxmox' : type.startsWith('docker-') ? 'docker' : type === 'database-connection' ? 'mysql' : resource.provider);
}

// S3 bucket names are globally unique across all of AWS (no account/region in their ARN), so identity
// must never depend on account/region scope — apm_resources has no accountId column to reproduce
// whatever an Architecture node's node.accountId happens to be, so including it would split one real
// bucket into two registry resources instead of correlating them.
// Route 53 hosted zone ids are global too (#281).
const GLOBALLY_SCOPED_RESOURCE_TYPES = new Set(['s3', 'route53']);

// The provider scope (account/project/context and location) an APM resource lives in, derived from
// the resource itself; the application's region is only a fallback for identifiers without one.
function resourceScopeFromApm(application, resource) {
  // apm_resources.provider reflects the hosting cloud of the *application* (e.g. an AWS-hosted EKS
  // app stores provider "aws" on every resource, including its Kubernetes workloads). The registry
  // identity must use the resource's own provider so it matches the Architecture Kubernetes adapter.
  const provider = resourceOwnProvider(resource);
  const resourceType = canonicalKubernetesType(resource);
  const globallyScoped = GLOBALLY_SCOPED_RESOURCE_TYPES.has(resourceType);
  const awsScope = provider === 'aws' ? awsArnScope(resource.arn) : {};
  return {
    provider,
    resourceType,
    scopeId: globallyScoped ? '' : (awsScope.scopeId || resource.scopeId || resource.kubeContext || ''),
    location: globallyScoped ? '' : (awsScope.location || resource.location || (provider === 'kubernetes' ? '' : application.region || '')),
  };
}

/**
 * The scopes an application without a provider still needs so its resources can be collected
 * (lib/kua/scopeCredentials.js): one per provider account/project/team not covered yet. Kubernetes
 * resources are reached through their kube context and need none; a resource that names no
 * account (an S3 bucket) cannot say which one, so it adds none either.
 */
function missingScopes(application, resources = [], existing = []) {
  if (application?.profileId) return [];
  const covered = new Set(existing.map(scope => `${scope.provider}\u0000${String(scope.scopeId || '').toLowerCase()}`));
  const missing = new Map();
  for (const resource of resources) {
    const { provider, scopeId, location } = resourceScopeFromApm({ ...application, region: '' }, resource);
    if (provider === 'kubernetes' || !scopeId) continue;
    const key = `${provider}\u0000${scopeId.toLowerCase()}`;
    if (covered.has(key) || missing.has(key)) continue;
    missing.set(key, normalizeScope({ provider, scopeId, location }));
  }
  return [...missing.values()];
}

function canonicalFromApm(application, resource) {
  const { provider, resourceType, scopeId, location } = resourceScopeFromApm(application, resource);
  return canonicalResource({
    provider,
    profileId: application.profileId,
    scopeId,
    location,
    nativeIdentifier: resource.arn || resource.key,
    resourceType,
    displayName: resource.name,
    lineage: [{
      kind: 'apm_resource',
      id: resource.id,
      ...(provider === 'kubernetes' ? { kubeContext: resource.kubeContext || '', namespace: resource.namespace || '' } : {}),
    }],
  });
}

function canonicalFromNode(project, node, fallbackProvider = '') {
  const provider = architectureProvider(node, fallbackProvider);
  // Kubernetes objects are re-created with new UIDs (rollouts, restarts); the stable identity
  // shared with APM is the context/namespace/kind/name key, not the ephemeral UID.
  const nativeIdentifier = provider === 'kubernetes'
    ? (node.discoveryKey || node.nativeId || node.id)
    : (node.arn || node.nativeId || node.discoveryKey || node.id);
  const rawResourceType = node.resourceType || node.kind || 'resource';
  const resourceType = provider === 'kubernetes'
    ? canonicalKubernetesType({ type: 'kubernetes', kind: node.kind || rawResourceType })
    : apmArchitectureType(rawResourceType);
  const displayName = String(node.name || '').trim();
  if (!provider || !nativeIdentifier || !resourceType || !displayName) return null;
  const globallyScoped = GLOBALLY_SCOPED_RESOURCE_TYPES.has(resourceType);
  const awsScope = provider === 'aws' ? awsArnScope(node.arn) : {};
  return canonicalResource({
    provider,
    profileId: project.profileId,
    scopeId: globallyScoped ? '' : (node.accountId || node.kubeContext || awsScope.scopeId || ''),
    location: globallyScoped ? '' : (node.region || node.location || awsScope.location || ''),
    nativeIdentifier,
    resourceType,
    displayName,
    lineage: [{
      kind: 'architecture_node',
      id: node.id,
      ...(provider === 'kubernetes' ? { kubeContext: node.kubeContext || '', namespace: node.namespace || '' } : {}),
    }],
  });
}

const APM_ARCHITECTURE_TYPES = new Set([
  'lambda', 'kubernetes', 'sqs', 'eventbridge', 'stepfunctions', 'ecs',
  'gcp-cloud-run', 'gcp-function', 'vercel-project', 's3', 'sns', 'dynamodb',
  'ec2', 'eks', 'rds', 'apigateway', 'cloudfront', 'autoscaling', 'elasticache', 'elb',
  // The GCP map reader draws every catalog type (#283): they join the application like Cloud Run.
  'ebs-volume', 'glue', 'route53', 'ses', 'targetgroup',
  'gcp-compute-instance', 'gcp-disk', 'gcp-gke', 'gcp-sql', 'gcp-bucket', 'gcp-pubsub-topic',
  'gcp-pubsub-subscription', 'gcp-cloud-run-job', 'gcp-firestore', 'gcp-memorystore', 'gcp-workflow',
  'gcp-scheduler-job', 'gcp-tasks-queue', 'gcp-bigquery-dataset',
  // Proxmox VE nodes, guests and storage (#195).
  'proxmox-node', 'proxmox-qemu', 'proxmox-lxc', 'proxmox-storage',
  // Docker hosts and Databases connections (#197).
  'docker-host', 'docker-container', 'docker-compose', 'docker-volume', 'docker-network', 'database-connection',
]);
// Members only by an explicit attach (#441): a view that shows them does not bring them into the
// application, so linking a view never adds them without being asked.
const ATTACH_ONLY_TYPES = new Set(['ecr', 'acm', 'wafv2', 'sagemaker-endpoint']);
const KUBERNETES_ARCHITECTURE_TYPES = new Set([
  'deployment', 'statefulset', 'daemonset', 'pod', 'service', 'ingress',
  'configmap', 'secret', 'pvc', 'node', 'kubernetes',
]);
// Resource types Architecture can discover generically (Kinesis, API destinations, KMS, RDS, ...) that
// apm_resources still has no schema support for: these can structurally never gain an 'apm_resource'
// membership, so they must never be counted as "divergent" — that diagnostic only makes sense for
// types both sides can actually observe.
const CORRELATABLE_RESOURCE_TYPES = new Set([...APM_ARCHITECTURE_TYPES, ...KUBERNETES_ARCHITECTURE_TYPES]);

// Lets callers (e.g. the registry API response) flag a resource as structurally single-source so the
// UI never asks the user to "resolve" a divergence that Observability has no way to ever confirm.
function isCorrelatableResourceType(resourceType) {
  return CORRELATABLE_RESOURCE_TYPES.has(String(resourceType || '').trim().toLowerCase());
}

function architectureProvider(node, fallbackProvider = '') {
  const explicitProvider = String(node?.provider || '').trim().toLowerCase();
  if (explicitProvider) return explicitProvider;
  // A CloudFormation type (AWS::SecretsManager::Secret) or an ARN is AWS, whatever its short type
  // says: "secret", "service" or "node" are also Kubernetes kinds.
  if (/^aws::/i.test(String(node?.kind || '')) || /^arn:aws/i.test(String(node?.arn || ''))) return 'aws';
  const type = String(node?.resourceType || node?.kind || '').trim().toLowerCase();
  if (KUBERNETES_ARCHITECTURE_TYPES.has(type)) return 'kubernetes';
  return String(fallbackProvider || '').trim().toLowerCase();
}

function apmProjectionFromNode(application, node) {
  const architectureType = String(node.resourceType || node.kind || '').trim().toLowerCase();
  const isKubernetes = architectureProvider(node) === 'kubernetes';
  // A Pod is replaced on every rollout under a new name: it is observed through its Deployment or
  // StatefulSet, never as a member of its own that would stop existing (#236).
  if (isKubernetes && canonicalKubernetesType({ type: 'kubernetes', kind: node.kind || architectureType }) === 'pod') return null;
  const type = isKubernetes ? 'kubernetes' : apmArchitectureType(architectureType);
  if (!APM_ARCHITECTURE_TYPES.has(type)) return null;
  const key = isKubernetes
    ? String(node.discoveryKey || node.nativeId || '').trim()
    : String(node.arn || node.nativeId || node.discoveryKey || '').trim();
  const name = String(node.name || '').trim();
  if (!key || !name) return null;
  return {
    provider: architectureProvider(node, application.provider),
    type,
    key,
    arn: node.arn || null,
    kubeContext: node.kubeContext || null,
    namespace: node.namespace || null,
    kind: node.kind || (isKubernetes ? architectureType : type),
    name,
    service: node.service || '',
    logGroup: node.logGroup || null,
    metadata: type === 'elb' ? { targetGroups: node.targetGroups || [] } : {},
    // Resources discovered from CloudFormation have no ARN: keep the account and region of the node.
    scopeId: isKubernetes ? '' : String(node.accountId || ''),
    location: isKubernetes ? '' : String(node.region || node.location || ''),
  };
}

function architectureNodeFromApm(application, resource) {
  const isKubernetes = resource.type === 'kubernetes';
  const resourceType = isKubernetes ? canonicalKubernetesType(resource) : resource.type === 'elb' ? 'loadbalancer' : resource.type;
  if (!APM_ARCHITECTURE_TYPES.has(resource.type) && !ATTACH_ONLY_TYPES.has(resource.type)) return null;
  const nativeId = String(resource.arn || resource.key || '').trim();
  if (!nativeId || !resource.name) return null;
  const scope = resourceScopeFromApm(application, resource);
  const node = {
    id: `apm-resource:${resource.id}`,
    name: resource.name,
    provider: resourceOwnProvider(resource),
    resourceType,
    kind: resource.kind || (isKubernetes ? resourceType : resource.type),
    nativeId,
    discoveryKey: resource.key,
    arn: resource.arn || null,
    kubeContext: resource.kubeContext || '',
    namespace: resource.namespace || '',
    region: scope.location,
    sourceId: `apm:application:${application.id}`,
    manual: true,
    evidence: [{ type: 'apm_membership', sourceId: `apm:application:${application.id}`, values: [resource.id, resource.associationSource] }],
  };
  if (isKubernetes) node.location = '';
  else if (scope.provider === 'aws' && scope.scopeId) node.accountId = scope.scopeId;
  return node;
}

function sameApmArchitectureResource(resource, node) {
  // One ARN is one resource, whatever type each side calls it (#239).
  const arn = String(resource.arn || '').toLowerCase();
  if (arn.startsWith('arn:') && [node.arn, node.nativeId].some(value => String(value || '').toLowerCase() === arn)) return true;
  const resourceType = resource.type === 'kubernetes' ? canonicalKubernetesType(resource) : resource.type;
  const nodeType = apmArchitectureType(node.resourceType || node.kind || '');
  if (resourceType !== nodeType) return false;
  const identities = [resource.arn, resource.key].filter(Boolean).map(value => String(value).toLowerCase());
  const nodeIdentities = [node.arn, node.nativeId, node.discoveryKey].filter(Boolean)
    .map(value => String(value).toLowerCase());
  return identities.some(identity => nodeIdentities.includes(identity));
}

function relationshipId(applicationId, sourceResourceId, targetResourceId, relationType) {
  return stableId('kua-relationship', [applicationId, sourceResourceId, targetResourceId, relationType].join(':'));
}

function scopeEnricher(canonicals) {
  const knownScopes = new Map();
  const identityOf = canonical => `${canonical.provider}|${canonical.resourceType}|${String(canonical.nativeIdentifier).toLowerCase()}`;
  for (const canonical of canonicals) {
    if (!canonical?.scopeId) continue;
    const key = identityOf(canonical);
    if (!knownScopes.has(key)) knownScopes.set(key, new Map());
    knownScopes.get(key).set(`${canonical.scopeId}|${canonical.location}`, { scopeId: canonical.scopeId, location: canonical.location });
  }
  return canonical => {
    if (!canonical || canonical.scopeId || GLOBALLY_SCOPED_RESOURCE_TYPES.has(canonical.resourceType)) return canonical;
    const candidates = knownScopes.get(identityOf(canonical));
    if (!candidates || candidates.size !== 1) return canonical;
    const [{ scopeId, location }] = candidates.values();
    if (canonical.location && location && canonical.location !== location) return canonical;
    return canonicalResource({ ...canonical, scopeId, location: canonical.location || location });
  };
}

const { getApplicationLogCache } = require('./applicationLogCache');

class ApplicationRegistryService {
  constructor({ database, architectureDatabase, logCache = getApplicationLogCache }) {
    if (!database || !architectureDatabase) throw new Error('database and architectureDatabase are required');
    this.database = database;
    this.architectureDatabase = architectureDatabase;
    // Logs of attached resources start caching (#356); null where this process does not cache logs.
    this.logCache = typeof logCache === 'function' ? logCache : () => logCache;
  }

  /**
   * Starts caching the logs of attached resources. Only when the caller asks (cacheLogs: true):
   * the UI checkbox and an agent's plan show the cost first; imports and linked stacks do not.
   * Never fails the attach.
   */
  cacheLogsOf(application, resources, { cacheLogs, actor } = {}) {
    const service = this.logCache();
    if (!service || !resources.length || cacheLogs !== true) return null;
    try {
      return service.activate(this.database.getApplication(application.id) || application, resources, { actor });
    } catch (error) {
      return { status: 'error', error: error.message };
    }
  }

  releaseLogsOf(application, resources) {
    const service = this.logCache();
    if (!service || !resources.length) return;
    try { service.release(application, resources); } catch (error) {
      console.warn('[kuapps] could not release cached logs:', error.message);
    }
  }

  attachResource(application, input, options = {}) {
    const { cacheLogs, actor, ...attachOptions } = options;
    const { created, resource } = this.database.attachResource(application.id, input, attachOptions);
    const canonical = canonicalFromApm(this.database.getApplication(application.id), resource);
    this.database.clearRegistryDetachment(application.id, canonical.identityKey);
    const scopesAdded = this.addMissingScopes(application, [resource]);
    const result = this.reconcile(this.database.getApplication(application.id));
    const logs = this.cacheLogsOf(application, [resource], { cacheLogs, actor });
    return { created, resource, scopesAdded, registry: result, ...(logs ? { logs } : {}) };
  }

  /** Adds the scopes attached resources need (missingScopes); returns the ones added. */
  addMissingScopes(application, resources) {
    const current = this.database.getApplication(application.id);
    const scopes = missingScopes(current, resources, this.database.listApplicationScopes(application.id));
    return scopes.filter(scope => this.database.addApplicationScope(application.id, scope));
  }

  /**
   * Attaches several resources and reconciles once (an import, #153, or a linked CloudFormation
   * stack). Each attach is idempotent, and a resource that cannot be attached is reported instead
   * of failing the others. A stale expectedRevision writes nothing. A detachment the user made is
   * kept unless clearDetachments says this is the user attaching those resources again.
   */
  attachResources(application, inputs = [], { expectedRevision, clearDetachments = false, cacheLogs = false, actor } = {}) {
    const current = this.database.getApplication(application.id);
    if (expectedRevision !== undefined && expectedRevision !== null && expectedRevision !== '' && Number(expectedRevision) !== current.revision) {
      throw Object.assign(new Error('The application changed since it was read'), { statusCode: 409, code: 'REVISION_CONFLICT', revision: current.revision });
    }
    const results = inputs.map(input => {
      try {
        const result = this.database.attachResource(application.id, input);
        if (clearDetachments) {
          this.database.clearRegistryDetachment(application.id, canonicalFromApm(this.database.getApplication(application.id), result.resource).identityKey);
        }
        return { input, ...result };
      } catch (error) {
        return { input, error: error.message };
      }
    });
    // Scopes after the revision check and the attaches: a stale preview still writes nothing.
    const scopesAdded = this.addMissingScopes(application, results.filter(result => result.resource).map(result => result.resource));
    const registry = this.reconcile(this.database.getApplication(application.id));
    const logs = this.cacheLogsOf(application, results.filter(result => result.resource).map(result => result.resource), { cacheLogs, actor });
    return { results, scopesAdded, registry, ...(logs ? { logs } : {}) };
  }

  updateResource(application, resourceId, changes, options = {}) {
    const resource = this.database.getResource(resourceId);
    if (!resource || resource.applicationId !== application.id) {
      throw Object.assign(new Error('Resource not found'), { statusCode: 404 });
    }
    const updated = this.database.updateResource(resourceId, changes, options);
    const registry = this.reconcile(this.database.getApplication(application.id));
    return { resource: updated, registry };
  }

  detachResource(application, resourceId, options = {}) {
    const resource = this.database.getResource(resourceId);
    if (!resource && this.database.isRegistryResourceDetached(application.id, resourceId)) {
      const registry = this.reconcile(this.database.getApplication(application.id));
      return { id: resourceId, detached: false, registry };
    }
    if (!resource || resource.applicationId !== application.id) {
      throw Object.assign(new Error('Resource not found'), { statusCode: 404 });
    }
    const canonical = canonicalFromApm(application, resource);
    this.releaseLogsOf(application, [resource]);
    this.database.removeResource(resourceId, { ...options, identityKey: canonical.identityKey });
    const registry = this.reconcile(this.database.getApplication(application.id));
    return { id: resourceId, detached: true, registry };
  }

  detachRegistryResource(application, resourceId, options = {}) {
    // The APM resources behind the membership stop caching logs for this application.
    const member = this.database.listRegistryResources(application.id).find(resource => resource.id === resourceId);
    if (member) {
      const resources = this.database.listResources(application.id).filter(resource => {
        try { return canonicalFromApm(application, resource).identityKey === member.identityKey; } catch { return false; }
      });
      this.releaseLogsOf(application, resources);
    }
    const detached = this.database.detachRegistryResource(application.id, resourceId, options);
    if (!detached && !this.database.isRegistryResourceDetached(application.id, resourceId)) {
      throw Object.assign(new Error('Registry resource not found'), { statusCode: 404 });
    }
    const registry = this.reconcile(this.database.getApplication(application.id));
    return { id: resourceId, detached, registry };
  }

  // Wraps _reconcile so every trigger (manual button, automatic side-effects from resource/graph
  // mutations) persists a diagnostic: last success/duration or last error, and divergence counts.
  reconcile(application) {
    countTaskWork('reconciles');
    const startedAt = Date.now();
    try {
      const result = this._reconcile(application);
      // Stamp per-item divergence so callers (registry API, UI) never need to re-derive the same rule -
      // a resource is only "divergent" if its type is structurally capable of a second source.
      const resources = result.resources.map(resource => {
        const correlatable = isCorrelatableResourceType(resource.resourceType);
        return { ...resource, correlatable, divergent: correlatable && (resource.sources || []).length < 2 };
      });
      const relationships = result.relationships.map(relationship => ({ ...relationship, divergent: relationship.status === 'suggested' }));
      const divergentResourceCount = resources.filter(resource => resource.divergent).length;
      const divergentRelationshipCount = relationships.filter(relationship => relationship.divergent).length;
      this.database.recordRegistrySyncSuccess(application.id, {
        durationMs: Date.now() - startedAt,
        divergentResourceCount,
        divergentRelationshipCount,
      });
      return { ...result, resources, relationships, syncStatus: this.database.getRegistrySyncStatus(application.id) };
    } catch (error) {
      this.database.recordRegistrySyncFailure(application.id, { durationMs: Date.now() - startedAt, error: error.message });
      throw error;
    }
  }

  _projectDocuments(application, projectIds = application.architectureProjectIds?.length
    ? application.architectureProjectIds : [application.architectureProjectId].filter(Boolean)) {
    const boundProfiles = new Set(this.database.listScopeBindings(application.id)
      .filter(binding => binding.status === 'verified')
      .map(binding => binding.profileId));
    return projectIds
      .map(projectId => this.architectureDatabase.getProject(projectId))
      .filter(project => project && (
        project.profileId === application.profileId || boundProfiles.has(project.profileId) || !application.profileId
      ))
      .map(project => ({ project, graph: this.architectureDatabase.getGraph(project.id) }))
      .filter(item => item.graph)
      .map(item => ({ ...item, document: JSON.parse(JSON.stringify(item.graph.document)) }));
  }

  previewViewResources(application, projectId) {
    const projectIds = application.architectureProjectIds?.length
      ? application.architectureProjectIds : [application.architectureProjectId].filter(Boolean);
    const documents = this._projectDocuments(application, [...new Set([...projectIds, projectId])]);
    const detached = new Set(this.database.listRegistryDetachmentKeys(application.id));
    const members = new Set(this.database.listRegistryResources(application.id).map(resource => resource.id));
    const apm = this.database.listResources(application.id)
      .map(resource => canonicalFromApm(application, resource))
      .filter(resource => !detached.has(resource.identityKey));
    const nodes = [];
    const projections = [];
    for (const item of documents) {
      mergeSameResourceNodes(item.document);
      for (const node of item.document.nodes) {
        const canonical = canonicalFromNode(item.project, node, application.provider);
        nodes.push(canonical);
        if (!canonical || detached.has(canonical.identityKey)) continue;
        const projection = apmProjectionFromNode(application, node);
        if (projection) projections.push(canonicalFromApm(application, projection));
      }
    }
    const enrich = scopeEnricher([...apm, ...projections, ...nodes]);
    const added = new Map();
    for (const canonical of [...apm, ...projections, ...nodes.map(enrich)]) {
      if (!canonical || members.has(canonical.id) || detached.has(canonical.identityKey)) continue;
      added.set(canonical.id, {
        resourceId: canonical.id, name: canonical.displayName, provider: canonical.provider,
        resourceType: canonical.resourceType, scope: { scopeId: canonical.scopeId, location: canonical.location },
      });
    }
    return { count: added.size, add: [...added.values()] };
  }

  _reconcile(application) {
    const projectDocuments = this._projectDocuments(application);
    const detachedIdentityKeys = new Set(this.database.listRegistryDetachmentKeys(application.id));
    const isDetached = canonical => canonical && detachedIdentityKeys.has(canonical.identityKey);
    let apmResources = this.database.listResources(application.id)
      .filter(resource => !isDetached(canonicalFromApm(application, resource)));
    let addedApmNodes = false;
    const projectedResourceKeys = new Set();
    for (const item of projectDocuments) {
      // Nodes that are the same resource (same ARN, or the same Kubernetes object) become one (#239).
      item.merged = mergeSameResourceNodes(item.document).length > 0;
      const missingNodes = apmResources.map(resource => ({ resource, node: architectureNodeFromApm(application, resource) }))
        .filter(candidate => candidate.node)
        .filter(({ resource, node }) => !item.document.nodes.some(existing => sameApmArchitectureResource(resource, existing)))
        .map(item => item.node);
      if (missingNodes.length) {
        item.document.nodes.push(...missingNodes);
        addedApmNodes = true;
      }
      item.document.nodes.map(node => ({ node, canonical: canonicalFromNode(item.project, node, application.provider) }))
        .filter(({ canonical }) => !isDetached(canonical))
        .map(({ node }) => {
          const targetGroups = item.document.edges
            .filter(edge => edge.sourceNodeId === node.id && ['routes_to', 'routes-to'].includes(edge.relationType))
            .map(edge => item.document.nodes.find(candidate => candidate.id === edge.targetNodeId))
            .filter(target => target && apmArchitectureType(target.resourceType || target.kind) === 'targetgroup')
            .map(target => target.arn || target.nativeId || target.discoveryKey)
            .filter(Boolean);
          return apmProjectionFromNode(application, { ...node, targetGroups });
        }).filter(Boolean)
        .forEach(resource => {
          projectedResourceKeys.add(resource.key);
          this.database.upsertArchitectureResource(application.id, resource);
        });
    }
    if (projectDocuments.length) this.database.pruneArchitectureResources(application.id, [...projectedResourceKeys]);
    const resourcesBySource = new Map();
    apmResources = this.database.listResources(application.id)
      .filter(resource => !isDetached(canonicalFromApm(application, resource)));
    const apmPairs = [];
    for (const resource of apmResources) {
      const canonical = canonicalFromApm(application, resource);
      const registered = this.database.upsertRegistryResource(canonical);
      this.database.addRegistryMembership({ applicationId: application.id, resourceId: registered.id, sourceKind: 'apm_resource', sourceReference: resource.id });
      apmPairs.push({ resourceId: registered.id, sourceReference: resource.id });
      resourcesBySource.set(`apm:${resource.id}`, registered);
    }
    this.database.pruneRegistryMembershipPairs(application.id, 'apm_resource', apmPairs);

    // Identity enrichment (#239): a node that arrives without its account (and region) is the same
    // resource as the one the application already knows with them, when there is exactly one such
    // account for that provider, type and native identifier. With several candidates nothing is
    // guessed (it stays apart and Review lists it); a name alone never joins two resources.
    const enrich = scopeEnricher([
      ...apmResources.map(resource => canonicalFromApm(application, resource)),
      ...projectDocuments.flatMap(item => item.document.nodes.map(node => canonicalFromNode(item.project, node, application.provider))),
    ]);

    const nodeResourceIds = new Map();
    const architectureNodeReferences = [];
    for (const item of projectDocuments) {
      for (const node of item.document.nodes) {
        const canonical = enrich(canonicalFromNode(item.project, node, application.provider));
        if (!canonical) continue;
        if (isDetached(canonical)) continue;
        const registered = this.database.upsertRegistryResource(canonical);
        const nodeReference = `${item.project.id}:${node.id}`;
        this.database.addRegistryMembership({ applicationId: application.id, resourceId: registered.id, sourceKind: 'architecture_node', sourceReference: nodeReference });
        architectureNodeReferences.push({ resourceId: registered.id, sourceReference: nodeReference });
        nodeResourceIds.set(nodeReference, registered.id);
      }
    }
    this.database.pruneRegistryMembershipPairs(application.id, 'architecture_node', architectureNodeReferences);

    const relationshipIds = new Map();
    for (const edge of this.database.listEdges(application.id)) {
      const source = resourcesBySource.get(`apm:${edge.sourceResourceId}`);
      const target = resourcesBySource.get(`apm:${edge.targetResourceId}`);
      if (!source || !target || source.id === target.id) continue;
      const id = relationshipId(application.id, source.id, target.id, edge.relationType);
      this.database.upsertRegistryRelationship({
        id, applicationId: application.id, sourceResourceId: source.id, targetResourceId: target.id,
        relationType: edge.relationType, status: 'confirmed', evidence: [{ kind: 'apm_edge', id: edge.id }],
      });
      relationshipIds.set(`apm:${edge.id}`, id);
    }
    let stampsChanged = false;
    for (const item of projectDocuments) {
      for (const edge of item.document.edges) {
        // Relationships already in the graph from an earlier discovery are re-evaluated here, so
        // enabling auto-confirmation does not require re-importing everything.
        if (edge.status === 'suggested' && Number(edge.confidence) >= DECLARATIVE_CONFIDENCE) {
          edge.status = 'automatic';
          stampsChanged = true;
        }
        const sourceResourceId = nodeResourceIds.get(`${item.project.id}:${edge.sourceNodeId}`);
        const targetResourceId = nodeResourceIds.get(`${item.project.id}:${edge.targetNodeId}`);
        if (!sourceResourceId || !targetResourceId || sourceResourceId === targetResourceId) continue;
        const id = relationshipId(application.id, sourceResourceId, targetResourceId, edge.relationType || 'depends_on');
        this.database.upsertRegistryRelationship({
          id, applicationId: application.id, sourceResourceId, targetResourceId,
          relationType: edge.relationType || 'depends_on', status: edge.status || 'suggested', evidence: edge.evidence || [],
        });
        relationshipIds.set(`architecture:${item.project.id}:${edge.id}`, id);
      }
      for (const node of item.document.nodes) {
        const registryResourceId = nodeResourceIds.get(`${item.project.id}:${node.id}`);
        if (registryResourceId && node.registryResourceId !== registryResourceId) {
          node.registryResourceId = registryResourceId;
          stampsChanged = true;
        } else if (!registryResourceId && node.registryResourceId) {
          delete node.registryResourceId;
          stampsChanged = true;
        }
      }
      for (const edge of item.document.edges) {
        const registryRelationshipId = relationshipIds.get(`architecture:${item.project.id}:${edge.id}`);
        if (registryRelationshipId && edge.registryRelationshipId !== registryRelationshipId) {
          edge.registryRelationshipId = registryRelationshipId;
          stampsChanged = true;
        } else if (!registryRelationshipId && edge.registryRelationshipId) {
          delete edge.registryRelationshipId;
          stampsChanged = true;
        }
      }
      if (addedApmNodes || stampsChanged || item.merged) {
        this.architectureDatabase.saveGraph(item.project.id, item.document, {
          expectedRevision: item.graph.revision,
          change: {
            type: addedApmNodes ? 'registry.project_apm_resource' : item.merged ? 'registry.merge_same_resource' : 'registry.reconcile',
            subjectType: 'registry', subjectId: application.id, author: application.profileId,
            reason: addedApmNodes
              ? 'Project shared APM resources into Architecture and correlated registry identifiers'
              : item.merged ? 'Join nodes that are the same resource (same ARN or Kubernetes object)'
                : 'Project shared registry correlation identifiers',
          },
        });
      }
    }
    this.database.pruneRegistryRelationships(application.id, [...new Set(relationshipIds.values())]);
    return {
      projectId: projectDocuments[0]?.project.id || null,
      projectIds: projectDocuments.map(item => item.project.id),
      resources: this.database.listRegistryResources(application.id),
      relationships: this.database.listRegistryRelationships(application.id),
      apmResourceCount: apmResources.length,
      architectureNodeCount: nodeResourceIds.size,
    };
  }
}

module.exports = {
  ApplicationRegistryService,
  architectureNodeFromApm,
  apmProjectionFromNode,
  canonicalFromApm,
  canonicalKubernetesType,
  canonicalFromNode,
  canonicalResource,
  isCorrelatableResourceType,
  missingScopes,
  relationshipId,
  resourceOwnProvider,
  resourceScopeFromApm,
};
