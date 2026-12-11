'use strict';
/**
 * lib/kua/changePlans.js
 * Changes to KUA Applications requested by AI agents (#155), in two steps:
 *
 *   preview  validates the request with the same domain services as the UI, says what would
 *            change and stores it as a plan (the application revision it was made against,
 *            expiring after 15 minutes). Nothing in the application changes.
 *   apply    runs a stored plan, only with an explicit confirmation and only while the user
 *            allows agent writes in KUA. The plan id is the idempotency key: applying it again
 *            returns the recorded outcome instead of writing twice, and get() reads the outcome
 *            after a lost response. A plan made against an older revision is refused unchanged.
 *
 * Nothing here creates, deploys, changes or deletes cloud infrastructure: detaching a resource
 * only takes it out of the application, and unlinking a view keeps the view.
 *
 * createDirectChanges() is the same record for the UI (#329): actions the action catalog
 * declares local, free and not destructive run without the preview step, but each one is stored
 * as a plan with the revision it ran against, its per-item outcome (partial results) and one
 * audit entry, so get() and get_application_change read UI and agent changes alike.
 */

const crypto = require('crypto');
const { normalizeApplicationContext, text } = require('./applicationContract');
const { canonicalFromApm, canonicalKubernetesType, missingScopes } = require('./applicationRegistryService');
const { APM_PROVIDERS, APM_RESOURCE_TYPES, normalizeThresholds } = require('../apm/database');
const { estimateCollectionCost } = require('../apm/collectionCost');
const { normalizeScope } = require('./applicationContract');
const { ACTIONS } = require('./actionCatalog');
const { currentActorKind } = require('../auditContext');
const { typeOfArn } = require('./resourceCatalog/aws');

const PLAN_TTL_MS = 15 * 60 * 1000;
const MAX_ITEMS = 100;
const OPERATIONS = [
  'application.create', 'application.update', 'resources.attach', 'resources.detach', 'view.link', 'view.unlink',
  // APM management from agents (#285). collection.update (turning it on) and collection.run make
  // billed AWS calls: their preview carries the cost estimate the user approves.
  'scopes.add', 'scopes.remove', 'resource.update', 'thresholds.update', 'collection.update', 'collection.run',
  'recommendations.dismiss',
];
const RESOURCE_FIELDS = ['enabled', 'name', 'service', 'logGroup'];
// Other names agents use for a type: the ones KUA itself returns (CloudFormation types, catalog
// names) are accepted on attach too (#441).
const TYPE_ALIASES = {
  elbv2: 'elb', alb: 'elb', nlb: 'elb', loadbalancer: 'elb', 'load-balancer': 'elb',
  'ecr-repository': 'ecr', certificate: 'acm', 'acm-certificate': 'acm', waf: 'wafv2', webacl: 'wafv2',
  stepfn: 'stepfunctions', 'step-functions': 'stepfunctions', apigw: 'apigateway', 'api-gateway': 'apigateway',
  'target-group': 'targetgroup', 'lambda-function': 'lambda',
  'aws::lambda::function': 'lambda', 'aws::sqs::queue': 'sqs', 'aws::sns::topic': 'sns', 'aws::s3::bucket': 's3',
  'aws::dynamodb::table': 'dynamodb', 'aws::stepfunctions::statemachine': 'stepfunctions',
  'aws::apigateway::restapi': 'apigateway', 'aws::apigatewayv2::api': 'apigateway',
  'aws::ecs::service': 'ecs', 'aws::ecs::cluster': 'ecs', 'aws::ec2::instance': 'ec2', 'aws::rds::dbinstance': 'rds',
  'aws::events::rule': 'eventbridge', 'aws::cloudfront::distribution': 'cloudfront', 'aws::eks::cluster': 'eks',
  'aws::route53::hostedzone': 'route53', 'aws::glue::job': 'glue', 'aws::ecr::repository': 'ecr',
  'aws::certificatemanager::certificate': 'acm', 'aws::wafv2::webacl': 'wafv2',
  'aws::elasticloadbalancingv2::loadbalancer': 'elb', 'aws::elasticloadbalancingv2::targetgroup': 'targetgroup',
};
// Resource types whose identifier is unique across accounts and regions.
const GLOBAL_TYPES = new Set(['s3', 'route53']);

function planError(message, statusCode, code, extra = {}) {
  return Object.assign(new Error(message), { statusCode, code, ...extra });
}

function arnScope(arn) {
  const parts = String(arn || '').split(':');
  return parts[0] === 'arn' ? { scopeId: parts[4] || '', location: parts[3] || '' } : null;
}

// A resource is only accepted with enough identity to find it again: never by name alone.
function resourceInput(raw, index) {
  if (!raw || typeof raw !== 'object') throw planError(`resources[${index}] must be an object`, 400, 'INVALID');
  const input = {
    provider: text(raw.provider).toLowerCase(),
    type: text(raw.type || raw.resourceType),
    key: text(raw.key || raw.nativeIdentifier),
    name: text(raw.name),
    arn: text(raw.arn) || undefined,
    kind: text(raw.kind) || undefined,
    kubeContext: text(raw.kubeContext || raw.scope?.kubeContext) || undefined,
    namespace: text(raw.namespace || raw.scope?.namespace) || undefined,
    scopeId: text(raw.scopeId || raw.scope?.scopeId),
    location: text(raw.location || raw.scope?.location),
    service: text(raw.service),
    logGroup: text(raw.logGroup) || undefined,
    associationSource: 'manual',
  };
  if (input.provider === 'aws' && !input.arn && arnScope(input.key)) input.arn = input.key;
  const alias = TYPE_ALIASES[input.type.toLowerCase()];
  if (alias) input.type = alias;
  else if (input.type !== input.type.toLowerCase() && APM_RESOURCE_TYPES.has(input.type.toLowerCase()) && input.provider !== 'kubernetes') input.type = input.type.toLowerCase();
  // An AWS resource can be named by its ARN alone: the ARN says its type.
  if (input.provider === 'aws' && !input.type && input.arn) input.type = typeOfArn(input.arn) || '';
  if (input.provider === 'kubernetes' && input.type !== 'kubernetes') {
    const kind = ['Deployment', 'StatefulSet', 'DaemonSet', 'Pod', 'Service', 'Ingress', 'ConfigMap', 'Secret',
      'PersistentVolumeClaim', 'PersistentVolume', 'Node', 'CronJob', 'Job']
      .find(kind => canonicalKubernetesType({ type: 'kubernetes', kind }) === input.type.toLowerCase());
    if (kind) { input.type = 'kubernetes'; input.kind = input.kind || kind; }
  }
  const where = `resources[${index}]${input.name ? ` (${input.name})` : ''}`;
  if (!APM_PROVIDERS.has(input.provider)) throw planError(`${where}: unsupported provider "${input.provider}"`, 400, 'INVALID');
  if (!APM_RESOURCE_TYPES.has(input.type)) throw planError(`${where}: unsupported resource type "${input.type}". Use one of: ${[...APM_RESOURCE_TYPES].join(', ')}. Kubernetes resources use type "kubernetes" and kind (for example, "Deployment"); load balancers use type "elb" (elbv2, alb and nlb are accepted too); an AWS resource with an ARN may leave type out.`, 400, 'INVALID');
  if (!input.key || !input.name) throw planError(`${where}: "key" (the native identifier) and "name" are required`, 400, 'INVALID');
  if (input.type === 'kubernetes') {
    if (!input.kubeContext) throw planError(`${where}: a Kubernetes resource needs "kubeContext"`, 400, 'IDENTITY_REQUIRED');
  } else if (!GLOBAL_TYPES.has(input.type)) {
    const fromArn = arnScope(input.arn || input.key);
    if (!fromArn?.scopeId && !input.scopeId) throw planError(`${where}: needs an ARN or "scopeId" (account or project) to identify it`, 400, 'IDENTITY_REQUIRED');
    if (input.provider === 'aws' && !fromArn?.location && !input.location) throw planError(`${where}: needs an ARN or "location" (region) to identify it`, 400, 'IDENTITY_REQUIRED');
  }
  return input;
}

function list(value, field) {
  if (!Array.isArray(value) || !value.length) throw planError(`"${field}" must be a non-empty array`, 400, 'INVALID');
  if (value.length > MAX_ITEMS) throw planError(`"${field}" accepts at most ${MAX_ITEMS} items`, 400, 'INVALID');
  return value;
}

function createChangePlanService({ apmDatabase, architectureDatabase, applications, registry, access, collection = null, audit = () => {}, now = () => Date.now() }) {
  // Reconciliation writes both stores; keep their synchronous failures inside the change.
  const localWrite = write => architectureDatabase.db.transaction(() => apmDatabase.db.transaction(write)())();
  // The APM resource behind a registry id (list_application_resources) or an APM resource id.
  function memberOf(application, resourceId) {
    const id = text(resourceId);
    const member = apmDatabase.listResources(application.id).find(resource => {
      if (resource.id === id) return true;
      try { return canonicalFromApm(application, resource).id === id; } catch { return false; }
    });
    if (!member) throw planError(`Not a resource of this application: ${id} (see list_application_resources)`, 404, 'RESOURCE_NOT_FOUND');
    return member;
  }
  const costOf = application => estimateCollectionCost(apmDatabase.listResources(application.id), { intervalMinutes: collection?.intervalMinutes?.() || 30 });
  const requireCollection = () => {
    if (!collection) throw planError('Collection is not available in this KUA', 501, 'UNSUPPORTED');
    return collection;
  };
  const viewIdsOf = application => (application.architectureProjectIds?.length
    ? application.architectureProjectIds : [application.architectureProjectId].filter(Boolean));

  function applicationOr404(id) {
    const application = apmDatabase.getApplication(text(id));
    if (!application) throw planError('KUA Application not found', 404, 'NOT_FOUND');
    return application;
  }

  // What each operation would do, computed without writing.
  const previews = {
    'application.create'(_application, input) {
      const context = normalizeApplicationContext({ name: input.name, environment: input.environment, team: input.team, scopes: input.scopes });
      const sameName = apmDatabase.listApplications()
        .filter(item => item.name.toLowerCase() === context.name.toLowerCase() && item.environment === context.environment);
      return {
        input: {
          name: context.name, environment: context.environment, team: context.team,
          scopes: context.scopes.map(({ provider, scopeId, location, label }) => ({ provider, scopeId, location, label })),
          ...(typeof input.cacheLogs === 'boolean' ? { cacheLogs: input.cacheLogs } : {}),
        },
        effects: { create: { name: context.name, environment: context.environment, team: context.team, scopes: context.scopes.length } },
        warnings: sameName.length ? [{ kind: 'duplicate_name', applications: sameName.map(item => item.id) }] : [],
      };
    },
    'application.update'(application, input) {
      const changes = {};
      for (const field of ['name', 'environment', 'team']) {
        if (input[field] === undefined) continue;
        const value = text(input[field]);
        if (field === 'name' && !value) throw planError('name cannot be empty', 400, 'INVALID');
        if (value !== (application[field] || '')) changes[field] = { from: application[field] || '', to: value };
      }
      if (!Object.keys(changes).length) throw planError('Nothing to change: pass name, environment or team with a new value', 400, 'NO_CHANGE');
      return { input: Object.fromEntries(Object.entries(changes).map(([field, change]) => [field, change.to])), effects: { update: changes }, warnings: [] };
    },
    'resources.attach'(application, input) {
      const resources = list(input.resources, 'resources').map(resourceInput);
      const members = new Set(apmDatabase.listRegistryResources(application.id).map(resource => resource.id));
      const detached = new Set(apmDatabase.listRegistryDetachmentKeys(application.id));
      const scopes = apmDatabase.listApplicationScopes(application.id);
      // An application without a provider gets the scopes its new resources need (missingScopes).
      const scopesToAdd = missingScopes(application, resources, scopes);
      const covered = [...scopes, ...scopesToAdd];
      const items = resources.map(resource => {
        const canonical = canonicalFromApm(application, resource);
        // Kubernetes is reached through its context, and an application with its own profile through that profile.
        const insideScopes = canonical.provider === 'kubernetes' || (application.profileId && !scopes.length) ||
          covered.some(scope => scope.provider === canonical.provider &&
            (!scope.scopeId || !canonical.scopeId || scope.scopeId.toLowerCase() === canonical.scopeId.toLowerCase()));
        return {
          name: resource.name, provider: canonical.provider, resourceType: canonical.resourceType, resourceId: canonical.id,
          scope: { scopeId: canonical.scopeId, location: canonical.location },
          state: members.has(canonical.id) ? 'already_member' : detached.has(canonical.identityKey) ? 'reattach' : 'new',
          ...(insideScopes ? {} : { warning: 'outside_application_scopes' }),
        };
      });
      // Logs of the new members start caching (#356): by default when the application caches logs.
      const logCache = registry.logCache?.();
      const cacheLogs = logCache ? (typeof input.cacheLogs === 'boolean' ? input.cacheLogs : logCache.cachesLogs(application.id)) : false;
      const logs = cacheLogs ? logCache.estimateInputs(application, resources.map((resource, index) => ({ ...resource, id: items[index].resourceId }))) : null;
      return {
        input: { resources, cacheLogs },
        effects: {
          attach: items,
          ...(scopesToAdd.length ? { scopes: { add: scopesToAdd.map(({ provider, scopeId, location }) => ({ provider, scopeId, location })) } } : {}),
          collection: 'unchanged',
          ...(logs ? {
            logs: { cache: logs.groups + logs.toResolve > 0, groups: logs.groups, toResolve: logs.toResolve, firstLoadHours: logs.firstLoadHours, refreshMinutes: logs.refreshMinutes, resources: logs.resources, budgetFull: logs.budget.full },
            ...(logs.groups + logs.toResolve ? { cost: { usd: 0, requests: logs.requests, transferUsdPerGb: logs.cost.transferUsdPerGb, note: logs.cost.note } } : {}),
          } : { logs: { cache: false } }),
        },
        warnings: items.some(item => item.warning) ? [{ kind: 'outside_application_scopes', count: items.filter(item => item.warning).length }] : [],
      };
    },
    'resources.detach'(application, input) {
      const ids = [...new Set(list(input.resourceIds, 'resourceIds').map(text))];
      const members = new Map(apmDatabase.listRegistryResources(application.id).map(resource => [resource.id, resource]));
      const missing = ids.filter(id => !members.has(id));
      if (missing.length) throw planError(`Not resources of this application: ${missing.join(', ')} (see list_application_resources)`, 404, 'RESOURCE_NOT_FOUND');
      return {
        input: { resourceIds: ids },
        effects: { detach: ids.map(id => ({ resourceId: id, name: members.get(id).displayName, provider: members.get(id).provider })), cloud: 'unchanged' },
        warnings: [],
      };
    },
    'scopes.add'(application, input) {
      const scope = normalizeScope(input);
      if (!scope.scopeId) throw planError('scopeId (account, project, team or context) is required', 400, 'INVALID');
      const exists = apmDatabase.listApplicationScopes(application.id).some(item => item.key === scope.key);
      if (exists) throw planError('The application already has this scope', 400, 'NO_CHANGE');
      return { input: { provider: scope.provider, scopeId: scope.scopeId, location: scope.location, label: scope.label }, effects: { scopes: { add: [{ provider: scope.provider, scopeId: scope.scopeId, location: scope.location }] } }, warnings: [] };
    },
    'scopes.remove'(application, input) {
      const scopes = apmDatabase.listApplicationScopes(application.id);
      const key = text(input.scopeKey) || (input.provider ? normalizeScope(input).key : '');
      const scope = scopes.find(item => item.key === key);
      if (!scope) throw planError('No such scope in this application (scopeKey, or provider + scopeId + location)', 404, 'SCOPE_NOT_FOUND');
      // Resources of that scope stay in the application but can no longer be collected.
      const affected = apmDatabase.listResources(application.id).filter(resource => {
        try { const canonical = canonicalFromApm(application, resource); return canonical.provider === scope.provider && String(canonical.scopeId).toLowerCase() === scope.scopeId.toLowerCase(); } catch { return false; }
      }).length;
      return {
        input: { scopeKey: scope.key },
        effects: { scopes: { remove: [{ provider: scope.provider, scopeId: scope.scopeId, location: scope.location }] } },
        warnings: affected ? [{ kind: 'resources_lose_collection', count: affected }] : [],
      };
    },
    'resource.update'(application, input) {
      const member = memberOf(application, input.resourceId);
      const changes = {};
      for (const field of RESOURCE_FIELDS) {
        if (input[field] === undefined) continue;
        const value = field === 'enabled' ? input[field] === true : text(input[field]);
        if (field === 'name' && !value) throw planError('name cannot be empty', 400, 'INVALID');
        const current = field === 'enabled' ? member.enabled !== false : (member[field] || '');
        if (value !== current) changes[field] = { from: current, to: value };
      }
      if (!Object.keys(changes).length) throw planError(`Nothing to change: pass ${RESOURCE_FIELDS.join(', ')} with a new value`, 400, 'NO_CHANGE');
      const turnsOn = changes.enabled?.to === true;
      return {
        input: { resourceId: member.id, ...Object.fromEntries(Object.entries(changes).map(([field, change]) => [field, change.to])) },
        effects: {
          resource: { id: member.id, name: member.name, type: member.type, changes },
          // Enabling a resource adds its collection to every run.
          ...(turnsOn ? { cost: estimateCollectionCost([{ ...member, enabled: true }], { intervalMinutes: collection?.intervalMinutes?.() || 30 }) } : {}),
        },
        warnings: [],
      };
    },
    'thresholds.update'(application, input) {
      const requested = input.thresholds && typeof input.thresholds === 'object' ? input.thresholds : {};
      let next;
      try { next = normalizeThresholds(requested, application.thresholds); } catch (error) { throw planError(error.message, 400, 'INVALID'); }
      const changes = Object.fromEntries(Object.keys(requested)
        .filter(key => next[key] !== application.thresholds?.[key])
        .map(key => [key, { from: application.thresholds?.[key] ?? null, to: next[key] }]));
      if (!Object.keys(changes).length) throw planError('Nothing to change: the thresholds already have these values', 400, 'NO_CHANGE');
      return { input: { thresholds: Object.fromEntries(Object.entries(changes).map(([key, change]) => [key, change.to])) }, effects: { thresholds: changes }, warnings: [] };
    },
    'collection.update'(application, input) {
      if (typeof input.pollingEnabled !== 'boolean') throw planError('pollingEnabled (true or false) is required', 400, 'INVALID');
      const current = application.pollingEnabled === true;
      if (input.pollingEnabled === current) throw planError(`Scheduled collection is already ${current ? 'on' : 'off'}`, 400, 'NO_CHANGE');
      const warnings = [];
      if (input.pollingEnabled && collection?.allowScheduled && !collection.allowScheduled()) warnings.push({ kind: 'scheduled_collection_needs_plan', required: 'pro' });
      return {
        input: { pollingEnabled: input.pollingEnabled },
        effects: {
          collection: { pollingEnabled: { from: current, to: input.pollingEnabled }, intervalMinutes: collection?.intervalMinutes?.() || 30 },
          ...(input.pollingEnabled ? { cost: costOf(application) } : {}),
        },
        warnings,
      };
    },
    'collection.run'(application) {
      requireCollection();
      const cost = costOf(application);
      const collectable = Object.values(cost.byType).reduce((total, entry) => total + entry.resources, 0);
      return {
        input: {},
        effects: { collection: { run: 'once', trigger: 'manual' }, cost: { perRun: cost.perRun, byType: cost.byType, prices: cost.prices, note: cost.note } },
        warnings: collectable ? [] : [{ kind: 'nothing_to_collect' }],
      };
    },
    'recommendations.dismiss'(application, input) {
      const keys = [...new Set(list(input.identityKeys, 'identityKeys').map(text).filter(Boolean))];
      return { input: { identityKeys: keys }, effects: { recommendations: { dismiss: keys.length } }, warnings: [] };
    },
    'view.link'(application, input) {
      const projectId = text(input.projectId);
      const project = architectureDatabase.getProject(projectId);
      if (!project) throw planError(`No architecture view "${projectId}"`, 404, 'VIEW_NOT_FOUND');
      if (viewIdsOf(application).includes(projectId)) throw planError(`"${project.name}" is already a view of this application`, 409, 'NO_CHANGE');
      const others = apmDatabase.listApplicationsByArchitectureProjectId(projectId).filter(item => item.id !== application.id);
      return {
        input: { projectId, graphRevision: architectureDatabase.getGraph(projectId)?.revision ?? null },
        effects: { link: { projectId, name: project.name }, resources: registry.previewViewResources(application, projectId) },
        warnings: others.length ? [{ kind: 'view_shared_by_applications', applications: others.map(item => item.id) }] : [],
      };
    },
    'view.unlink'(application, input) {
      const projectId = text(input.projectId);
      if (!viewIdsOf(application).includes(projectId)) throw planError(`"${projectId}" is not a view of this application`, 404, 'VIEW_NOT_FOUND');
      return {
        input: { projectId },
        effects: { unlink: { projectId, name: architectureDatabase.getProject(projectId)?.name || projectId }, view: 'kept' },
        warnings: [],
      };
    },
  };

  // The write of each operation. A stale revision was already refused before any of these runs.
  const appliers = {
    'application.create'(_application, input) {
      const created = applications.create(input);
      return { applicationId: created.id, application: created };
    },
    'application.update'(application, input, plan) {
      return { application: applications.update(application.id, input, { expectedRevision: plan.baseRevision }) };
    },
    'resources.attach'(application, input, plan) {
      const { results, scopesAdded = [], logs } = registry.attachResources(application, input.resources, {
        expectedRevision: plan.baseRevision, clearDetachments: true, cacheLogs: input.cacheLogs === true, actor: plan.actor || 'mcp',
      });
      return {
        items: results.map(result => (result.error
          ? { name: result.input.name, outcome: 'failed', error: result.error }
          : { name: result.input.name, outcome: result.created ? 'attached' : 'already_member' })),
        scopesAdded: scopesAdded.map(({ provider, scopeId, location }) => ({ provider, scopeId, location })),
        ...(logs ? { logs: { status: logs.status, groups: logs.groups, refreshMinutes: logs.refreshMinutes ?? null, ...(logs.error ? { error: logs.error } : {}) } } : {}),
      };
    },
    'resources.detach'(application, input) {
      const items = [];
      for (const resourceId of input.resourceIds) {
        try {
          const current = apmDatabase.getApplication(application.id);
          // The APM resource that makes it a member, if any; otherwise the registry membership itself.
          const member = apmDatabase.listResources(current.id).find(resource => {
            try { return canonicalFromApm(current, resource).id === resourceId; } catch { return false; }
          });
          localWrite(() => {
            if (member) registry.detachResource(current, member.id);
            else registry.detachRegistryResource(current, resourceId);
          });
          items.push({ resourceId, outcome: 'detached' });
        } catch (error) {
          items.push({ resourceId, outcome: 'failed', error: error.message });
        }
      }
      return { items };
    },
    'scopes.add'(application, input) {
      const { created, scope } = applications.addScope(application.id, input);
      return { scopesAdded: created ? [{ provider: scope.provider, scopeId: scope.scopeId, location: scope.location }] : [] };
    },
    'scopes.remove'(application, input) {
      applications.removeScope(application.id, input.scopeKey);
      return { scopeRemoved: input.scopeKey };
    },
    'resource.update'(application, input) {
      const { resourceId, ...changes } = input;
      const resource = registry.updateResource(application, resourceId, changes);
      return { resource: { id: resourceId, name: resource?.name || resource?.resource?.name || null } };
    },
    'thresholds.update'(application, input) {
      return { thresholds: apmDatabase.updateThresholds(application.id, input.thresholds) };
    },
    'collection.update'(application, input) {
      apmDatabase.setApplicationPollingEnabled(application.id, input.pollingEnabled);
      collection?.sync?.();
      return { pollingEnabled: input.pollingEnabled };
    },
    'collection.run'(application) {
      // Starts the collection; its outcome lands in the application's signals (and the task panel).
      requireCollection().run(application.id);
      return { started: true, readResultsWith: 'list_application_resources' };
    },
    'recommendations.dismiss'(application, input) {
      return { items: input.identityKeys.map(identityKey => ({ identityKey, outcome: apmDatabase.dismissRecommendation(application.id, identityKey) ? 'dismissed' : 'already_dismissed' })) };
    },
    'view.link'(application, input) {
      if ((architectureDatabase.getGraph(input.projectId)?.revision ?? null) !== input.graphRevision) {
        throw planError('The architecture view changed since the preview; nothing was written. Preview the change again.', 409, 'REVISION_CONFLICT');
      }
      apmDatabase.updateArchitectureProjectLink(application.id, input.projectId);
      registry.reconcile(apmDatabase.getApplication(application.id));
      return { linked: input.projectId };
    },
    'view.unlink'(application, input) {
      apmDatabase.unlinkArchitectureProject(application.id, input.projectId);
      registry.reconcile(apmDatabase.getApplication(application.id));
      return { unlinked: input.projectId, view: 'kept' };
    },
  };

  function describe(plan) {
    const applicationId = plan.result?.applicationId || plan.applicationId;
    const application = applicationId ? apmDatabase.getApplication(applicationId) : null;
    return {
      planId: plan.id,
      operation: plan.operation,
      status: Date.parse(plan.expiresAt) < now() && plan.status === 'planned' ? 'expired' : plan.status,
      applicationId: plan.result?.applicationId || plan.applicationId || null,
      baseRevision: plan.baseRevision,
      currentRevision: application?.revision ?? null,
      preview: plan.preview,
      result: plan.result,
      error: plan.error,
      actor: plan.actor,
      createdAt: plan.createdAt,
      expiresAt: plan.expiresAt,
      appliedAt: plan.appliedAt,
    };
  }

  function preview({ applicationId, operation, input = {}, actor = 'agent' }) {
    if (!OPERATIONS.includes(operation)) throw planError(`Unsupported operation "${operation}". Use one of: ${OPERATIONS.join(', ')}`, 400, 'INVALID');
    const application = operation === 'application.create' ? null : applicationOr404(applicationId);
    const { input: normalized, effects, warnings } = previews[operation](application, input && typeof input === 'object' ? input : {});
    const createdAt = new Date(now()).toISOString();
    const plan = apmDatabase.createChangePlan({
      id: `plan_${crypto.randomUUID()}`,
      applicationId: application?.id || null,
      operation,
      input: normalized,
      preview: { application: application ? { id: application.id, name: application.name } : null, effects, warnings },
      baseRevision: application?.revision ?? null,
      actor,
      createdAt,
      expiresAt: new Date(now() + PLAN_TTL_MS).toISOString(),
    });
    return { ...describe(plan), agentWrites: access.writesEnabled() };
  }

  function get(planId) {
    const plan = apmDatabase.getChangePlan(text(planId));
    if (!plan) throw planError('No change plan with this id', 404, 'PLAN_NOT_FOUND');
    return describe(plan);
  }

  function apply(planId, { confirm = false, actor = 'agent' } = {}) {
    const plan = apmDatabase.getChangePlan(text(planId));
    if (!plan) throw planError('No change plan with this id', 404, 'PLAN_NOT_FOUND');
    // Idempotency: a plan that already ran answers with its recorded outcome.
    if (plan.status !== 'planned') return { ...describe(plan), replayed: true };
    if (confirm !== true) throw planError('Applying needs "confirm": true, after the user approved the preview', 400, 'CONFIRMATION_REQUIRED');
    if (!access.writesEnabled()) {
      throw planError('Agents cannot change KUApps on this computer. The user can allow it in KUA: Connect an AI agent → Allow agents to change KUApps.', 403, 'AGENT_WRITES_DISABLED');
    }
    if (Date.parse(plan.expiresAt) < now()) throw planError('The plan expired: preview the change again', 410, 'PLAN_EXPIRED');

    const application = plan.applicationId ? apmDatabase.getApplication(plan.applicationId) : null;
    if (plan.applicationId && !application) {
      apmDatabase.finishChangePlan(plan.id, { status: 'failed', error: { code: 'NOT_FOUND', message: 'The application was deleted' } });
      throw planError('The application was deleted after the preview', 404, 'NOT_FOUND');
    }
    if (application && application.revision !== plan.baseRevision) {
      apmDatabase.finishChangePlan(plan.id, { status: 'conflict', error: { code: 'REVISION_CONFLICT', message: `The application moved from revision ${plan.baseRevision} to ${application.revision}` } });
      throw planError('The application changed since the preview; nothing was written. Preview the change again.', 409, 'REVISION_CONFLICT', { revision: application.revision });
    }

    let result;
    let status;
    let after;
    try {
      const run = () => {
        result = appliers[plan.operation](application, plan.input, plan);
        const failed = (result.items || []).filter(item => item.outcome === 'failed').length;
        status = failed && failed === result.items.length ? 'failed' : failed ? 'partial' : 'applied';
        after = apmDatabase.getApplication(result.applicationId || plan.applicationId);
        const recorded = { ...result, application: undefined, revisionAfter: after?.revision ?? null };
        apmDatabase.finishChangePlan(plan.id, { status, result: recorded });
      };
      if (['resources.attach', 'resources.detach', 'resource.update', 'view.link', 'view.unlink'].includes(plan.operation)) localWrite(run);
      else run();
    } catch (error) {
      apmDatabase.finishChangePlan(plan.id, { status: error.code === 'REVISION_CONFLICT' ? 'conflict' : 'failed', error: { code: error.code || 'FAILED', message: error.message } });
      throw error;
    }
    // Actor, application, operation and revisions: never the resources' payload or a profile.
    audit(`KUApps change applied by an agent (${plan.operation})`, after?.name || plan.applicationId || '', {
      planId: plan.id, operation: plan.operation, actor, applicationId: after?.id || plan.applicationId,
      revisionBefore: plan.baseRevision, revisionAfter: after?.revision ?? null, status,
    });
    return describe(apmDatabase.getChangePlan(plan.id));
  }

  return { preview, apply, get, OPERATIONS };
}

// UI actions recorded as plans without a preview (#329). Each must stay local, free and not
// destructive in the action catalog; anything else needs the preview and approval of an agent plan.
const DIRECT_OPERATIONS = ['edge.confirm-batch', 'relationship.review'];

function directOperationProblem(key) {
  const action = ACTIONS[key];
  if (!action) return `${key} is not in the action catalog`;
  if (action.kind !== 'write') return `${key} is not a local write`;
  if (action.cost) return `${key} has a cost`;
  if (action.destructive) return `${key} is destructive`;
  return null;
}

for (const key of DIRECT_OPERATIONS) {
  const problem = directOperationProblem(key);
  if (problem) throw new Error(`Direct UI change not allowed: ${problem}`);
}

function createDirectChanges({ apmDatabase, audit = () => {}, now = () => Date.now() }) {
  /**
   * Runs one UI change and records it as a plan.
   * run(application) does the write and returns { items?: [{ outcome, ... }], ...result }; an item
   * with outcome 'failed' makes the plan partial (or failed when every item failed).
   * auditAction names the audit entry; details (an object, or a function of the result) are added
   * to it, never resource payloads.
   * Returns { result, change: { planId, status, revisionBefore, revisionAfter } }.
   */
  function record({ application, operation, input = {}, actor = currentActorKind(), auditAction, details = {}, run }) {
    if (!DIRECT_OPERATIONS.includes(operation)) throw planError(`Not a direct UI change: ${operation}`, 500, 'UNSUPPORTED');
    const createdAt = new Date(now()).toISOString();
    const plan = apmDatabase.createChangePlan({
      id: `plan_${crypto.randomUUID()}`,
      applicationId: application.id,
      operation,
      input,
      preview: { application: { id: application.id, name: application.name }, effects: { direct: true }, warnings: [] },
      baseRevision: application.revision ?? null,
      actor,
      createdAt,
      // Applied at once: there is nothing to approve later.
      expiresAt: createdAt,
    });
    let result;
    try {
      result = run(application);
    } catch (error) {
      const conflict = error.code === 'REVISION_CONFLICT';
      apmDatabase.finishChangePlan(plan.id, { status: conflict ? 'conflict' : 'failed', error: { code: error.code || 'FAILED', message: error.message } });
      throw Object.assign(error, { planId: plan.id });
    }
    const items = Array.isArray(result?.items) ? result.items : [];
    const failed = items.filter(item => item.outcome === 'failed').length;
    const status = failed && failed === items.length ? 'failed' : failed ? 'partial' : 'applied';
    const after = apmDatabase.getApplication(application.id);
    const change = { planId: plan.id, status, revisionBefore: plan.baseRevision, revisionAfter: after?.revision ?? null };
    apmDatabase.finishChangePlan(plan.id, { status, result: { items, revisionAfter: change.revisionAfter } });
    const extra = typeof details === 'function' ? details(result) : details;
    audit(auditAction, application.name, { ...extra, ...change, operation, actor, applicationId: application.id });
    return { result, change };
  }

  return { record, OPERATIONS: DIRECT_OPERATIONS };
}

module.exports = { createChangePlanService, createDirectChanges, resourceInput, OPERATIONS, DIRECT_OPERATIONS, PLAN_TTL_MS };
