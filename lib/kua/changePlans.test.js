'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ApmDatabase } = require('../apm/database');
const { ArchitectureDatabase } = require('../architecture/database');
const { ApplicationRegistryService } = require('./applicationRegistryService');
const { KuaApplicationService } = require('./applicationService');
const { createAgentAccess } = require('./agentAccess');
const { createChangePlanService, createDirectChanges, DIRECT_OPERATIONS, PLAN_TTL_MS } = require('./changePlans');
const { ACTIONS } = require('./actionCatalog');
const { runAs } = require('../auditContext');

function fixture({ registry: override, collection = null } = {}) {
  let clock = Date.UTC(2026, 9, 9, 12);
  const apmDatabase = new ApmDatabase({ filePath: ':memory:', now: () => clock });
  const architectureDatabase = new ArchitectureDatabase({ filePath: ':memory:' });
  const registry = override?.(new ApplicationRegistryService({ database: apmDatabase, architectureDatabase })) || new ApplicationRegistryService({ database: apmDatabase, architectureDatabase });
  const access = createAgentAccess({ dataDir: null });
  access.set(true);
  const audit = [];
  const plans = createChangePlanService({
    apmDatabase, architectureDatabase, registry, access,
    applications: new KuaApplicationService({ database: apmDatabase, verifier: { verify: async () => ({ status: 'unverified' }) } }),
    audit: (...entry) => audit.push(entry), now: () => clock,
    ...(collection ? { collection } : {}),
  });
  return {
    apmDatabase, architectureDatabase, registry, plans, audit, access,
    advance: ms => { clock += ms; },
    close() { apmDatabase.close(); architectureDatabase.close(); },
  };
}

const lambda = name => ({ provider: 'aws', type: 'lambda', key: `arn:aws:lambda:us-east-1:111111111111:function:${name}`, arn: `arn:aws:lambda:us-east-1:111111111111:function:${name}`, name });

test('link preview lists deduplicated imported resources, respects detachments and refuses a changed graph (#441)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const project = subject.architectureDatabase.createProject({ name: 'Shared view', profileId: 'local:dev' });
    const other = subject.apmDatabase.createApplication({ name: 'Existing app' });
    subject.apmDatabase.updateArchitectureProjectLink(other.id, project.id);
    const graph = subject.architectureDatabase.getGraph(project.id);
    const node = name => ({ id: name, name, provider: 'aws', resourceType: 'lambda', arn: lambda(name).arn });
    subject.architectureDatabase.saveGraph(project.id, {
      ...graph.document, nodes: [node('api'), { ...node('api'), id: 'duplicate' }, node('worker')],
    }, { expectedRevision: graph.revision });
    const attached = subject.registry.attachResource(application, lambda('worker'));
    subject.registry.detachResource(subject.apmDatabase.getApplication(application.id), attached.resource.id);
    const before = subject.architectureDatabase.getGraph(project.id);
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'view.link', input: { projectId: project.id } });
    assert.equal(plan.preview.effects.resources.count, 1);
    assert.deepEqual(plan.preview.effects.resources.add.map(item => item.name), ['api']);
    assert.equal(plan.preview.warnings[0].kind, 'view_shared_by_applications');
    assert.deepEqual(subject.architectureDatabase.getGraph(project.id), before, 'preview does not merge or stamp the stored graph');
    assert.deepEqual(subject.apmDatabase.getApplication(application.id).architectureProjectIds, []);
    assert.equal(subject.apmDatabase.listRegistryResources(application.id).length, 0);

    const applied = subject.plans.apply(plan.planId, { confirm: true });
    assert.equal(applied.status, 'applied');
    assert.deepEqual(subject.apmDatabase.listRegistryResources(application.id).map(item => item.id), plan.preview.effects.resources.add.map(item => item.resourceId));
    const unlink = subject.plans.preview({ applicationId: application.id, operation: 'view.unlink', input: { projectId: project.id } });
    subject.plans.apply(unlink.planId, { confirm: true });
    const relink = subject.plans.preview({ applicationId: application.id, operation: 'view.link', input: { projectId: project.id } });
    const current = subject.architectureDatabase.getGraph(project.id);
    subject.architectureDatabase.saveGraph(project.id, { ...current.document, nodes: [...current.document.nodes, node('unexpected')] }, { expectedRevision: current.revision });
    assert.throws(() => subject.plans.apply(relink.planId, { confirm: true }), error => error.code === 'REVISION_CONFLICT');
    assert.deepEqual(subject.apmDatabase.getApplication(application.id).architectureProjectIds, []);
  } finally { subject.close(); }
});

test('failed link and unlink reconciliation rolls back membership, revision and graph writes (#441)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const project = subject.architectureDatabase.createProject({ name: 'View', profileId: 'local:dev' });
    subject.registry.attachResource(application, lambda('api'));
    const reconcile = subject.registry.reconcile.bind(subject.registry);
    const fail = current => { reconcile(current); throw new Error('reconcile failed'); };
    const before = subject.apmDatabase.getApplication(application.id);
    const graphBefore = subject.architectureDatabase.getGraph(project.id);
    const link = subject.plans.preview({ applicationId: application.id, operation: 'view.link', input: { projectId: project.id } });
    subject.registry.reconcile = fail;
    assert.throws(() => subject.plans.apply(link.planId, { confirm: true }), /reconcile failed/);
    assert.deepEqual(subject.apmDatabase.getApplication(application.id), before);
    assert.deepEqual(subject.architectureDatabase.getGraph(project.id), graphBefore);
    assert.equal(subject.plans.get(link.planId).status, 'failed');
    assert.equal(subject.plans.apply(link.planId, { confirm: true }).replayed, true);
    assert.equal(subject.audit.length, 0);

    subject.registry.reconcile = reconcile;
    const retry = subject.plans.preview({ applicationId: application.id, operation: 'view.link', input: { projectId: project.id } });
    subject.plans.apply(retry.planId, { confirm: true });
    const linked = subject.apmDatabase.getApplication(application.id);
    const resources = subject.apmDatabase.listRegistryResources(application.id);
    const unlink = subject.plans.preview({ applicationId: application.id, operation: 'view.unlink', input: { projectId: project.id } });
    subject.registry.reconcile = fail;
    assert.throws(() => subject.plans.apply(unlink.planId, { confirm: true }), /reconcile failed/);
    assert.deepEqual(subject.apmDatabase.getApplication(application.id), linked);
    assert.deepEqual(subject.apmDatabase.listRegistryResources(application.id), resources);
  } finally { subject.close(); }
});

test('a failed batch detach item is rolled back while successful items are recorded honestly (#441)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    subject.registry.attachResources(application, [lambda('api'), lambda('worker')]);
    const resources = subject.apmDatabase.listRegistryResources(application.id);
    const detach = subject.registry.detachResource.bind(subject.registry);
    subject.registry.detachResource = (current, id) => {
      const name = subject.apmDatabase.getResource(id).name;
      const result = detach(current, id);
      if (name === 'api') throw new Error('reconcile failed');
      return result;
    };
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'resources.detach', input: { resourceIds: resources.map(item => item.id) } });
    const result = subject.plans.apply(plan.planId, { confirm: true });
    assert.equal(result.status, 'partial');
    assert.equal(result.result.items.find(item => item.resourceId === resources.find(resource => resource.displayName === 'api').id).outcome, 'failed');
    assert.deepEqual(subject.apmDatabase.listResources(application.id).map(item => item.name), ['api']);
    assert.deepEqual(subject.apmDatabase.listRegistryResources(application.id).map(item => item.displayName), ['api']);
    assert.equal(subject.apmDatabase.listRegistryDetachmentKeys(application.id).length, 1);
    assert.equal(subject.plans.apply(plan.planId, { confirm: true }).replayed, true);
  } finally { subject.close(); }
});

test('failed attach reconciliation rolls back resources and scopes rather than reporting applied writes as failed (#441)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const reconcile = subject.registry.reconcile.bind(subject.registry);
    subject.registry.reconcile = current => { reconcile(current); throw new Error('reconcile failed'); };
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources: [lambda('api')] } });
    assert.throws(() => subject.plans.apply(plan.planId, { confirm: true }), /reconcile failed/);
    assert.equal(subject.apmDatabase.listResources(application.id).length, 0);
    assert.equal(subject.apmDatabase.listRegistryResources(application.id).length, 0);
    assert.equal(subject.apmDatabase.listApplicationScopes(application.id).length, 0);
    assert.equal(subject.apmDatabase.getApplication(application.id).revision, application.revision);
    assert.equal(subject.plans.get(plan.planId).status, 'failed');
  } finally { subject.close(); }
});

test('a failure recording an applied change rolls back the change and records a failed plan (#441)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const finish = subject.apmDatabase.finishChangePlan.bind(subject.apmDatabase);
    subject.apmDatabase.finishChangePlan = (id, outcome) => {
      finish(id, outcome);
      if (outcome.status === 'applied') throw new Error('record failed');
    };
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources: [lambda('api')] } });
    assert.throws(() => subject.plans.apply(plan.planId, { confirm: true }), /record failed/);
    assert.equal(subject.apmDatabase.listResources(application.id).length, 0);
    assert.equal(subject.apmDatabase.getApplication(application.id).revision, application.revision);
    assert.equal(subject.plans.get(plan.planId).status, 'failed');
  } finally { subject.close(); }
});

test('creation reports its current revision and unsupported attach types explain the accepted vocabulary (#441)', () => {
  const subject = fixture();
  try {
    const plan = subject.plans.preview({ operation: 'application.create', input: { name: 'Checkout' } });
    const applied = subject.plans.apply(plan.planId, { confirm: true });
    assert.equal(applied.currentRevision, subject.apmDatabase.getApplication(applied.applicationId).revision);
    assert.throws(() => subject.plans.preview({
      applicationId: applied.applicationId, operation: 'resources.attach', input: { resources: [{ ...lambda('api'), type: 'kinesis' }] },
    }), error => error.code === 'INVALID' && /Use one of:.*elb/.test(error.message) && /type "kubernetes" and kind/.test(error.message));
  } finally { subject.close(); }
});

test('resources returned by the registry can be attached with the same Kubernetes vocabulary (#441)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const resources = ['deployment', 'service', 'ingress', 'pvc', 'pv', 'cronjob', 'job'].map(type => ({
      provider: 'kubernetes', resourceType: type, name: `${type}-api`, nativeIdentifier: `prod/default/${type}/api`,
      scope: { kubeContext: 'prod', namespace: 'default' },
    }));
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources } });
    assert.deepEqual(plan.preview.effects.attach.map(item => item.resourceType), resources.map(item => item.resourceType));
    assert.equal(subject.plans.apply(plan.planId, { confirm: true }).status, 'applied');
    assert.deepEqual(subject.apmDatabase.listResources(application.id).map(item => item.kind).sort(),
      ['Deployment', 'Service', 'Ingress', 'PersistentVolumeClaim', 'PersistentVolume', 'CronJob', 'Job'].sort());
  } finally { subject.close(); }
});

test('attach accepts the names KUA returns and agents use, and ECR, ACM and WAFv2 (#441)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const arn = (service, resource) => `arn:aws:${service}:us-east-1:111111111111:${resource}`;
    const resources = [
      { provider: 'aws', type: 'elbv2', key: arn('elasticloadbalancing', 'loadbalancer/app/api/1'), name: 'alb' },
      { provider: 'aws', resourceType: 'AWS::Lambda::Function', nativeIdentifier: arn('lambda', 'function:api'), name: 'api' },
      { provider: 'aws', type: 'Lambda', key: arn('lambda', 'function:worker'), name: 'worker' },
      // Only the ARN: it says the type.
      { provider: 'aws', key: arn('ecr', 'repository/api'), name: 'api-images' },
      { provider: 'aws', type: 'certificate', key: arn('acm', 'certificate/abc'), name: 'api-cert' },
      { provider: 'aws', resourceType: 'AWS::WAFv2::WebACL', key: arn('wafv2', 'regional/webacl/api/1'), name: 'api-waf' },
    ];
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources } });
    assert.deepEqual(plan.preview.effects.attach.map(item => item.resourceType), ['elb', 'lambda', 'lambda', 'ecr', 'acm', 'wafv2']);
    assert.equal(subject.plans.apply(plan.planId, { confirm: true }).status, 'applied');
    assert.deepEqual(subject.apmDatabase.listRegistryResources(application.id).map(item => item.resourceType).sort(), ['acm', 'ecr', 'elb', 'lambda', 'lambda', 'wafv2']);
    assert.throws(() => subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources: [{ provider: 'aws', key: arn('kinesis', 'stream/x'), name: 'x' }] } }),
      error => error.code === 'INVALID' && /may leave type out/.test(error.message));
  } finally { subject.close(); }
});

test('an AWS nativeIdentifier ARN preserves its scope on attach (#441)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const resource = { provider: 'aws', resourceType: 'elb', name: 'api', nativeIdentifier: 'arn:aws:elasticloadbalancing:us-east-1:111111111111:loadbalancer/app/api/123' };
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources: [resource] } });
    assert.deepEqual(plan.preview.effects.scopes.add, [{ provider: 'aws', scopeId: '111111111111', location: 'us-east-1' }]);
    subject.plans.apply(plan.planId, { confirm: true });
    const [attached] = subject.apmDatabase.listRegistryResources(application.id);
    assert.equal(attached.scopeId, '111111111111');
    assert.equal(attached.location, 'us-east-1');
  } finally { subject.close(); }
});

test('an attach where some resources fail is recorded as partial, per item, and is not applied again', () => {
  const subject = fixture({
    registry: real => Object.assign(real, {
      attachResources(application, inputs, options) {
        const result = ApplicationRegistryService.prototype.attachResources.call(real, application, inputs.filter(input => input.name !== 'broken'), options);
        return { ...result, results: [...result.results, { input: inputs.find(input => input.name === 'broken'), error: 'disk full' }] };
      },
    }),
  });
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources: [lambda('api'), lambda('broken')] }, actor: 'mcp' });
    const outcome = subject.plans.apply(plan.planId, { confirm: true, actor: 'mcp' });
    assert.equal(outcome.status, 'partial');
    assert.deepEqual(outcome.result.items.map(item => [item.name, item.outcome]), [['api', 'attached'], ['broken', 'failed']]);
    assert.equal(subject.plans.apply(plan.planId, { confirm: true }).replayed, true);
    assert.equal(subject.apmDatabase.listResources(application.id).length, 1);
    assert.equal(subject.audit.length, 1);
  } finally { subject.close(); }
});

test('an expired plan is refused and must be previewed again; a failed apply keeps its error', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'application.update', input: { team: 'Payments' } });
    subject.advance(PLAN_TTL_MS + 1);
    assert.equal(subject.plans.get(plan.planId).status, 'expired');
    assert.throws(() => subject.plans.apply(plan.planId, { confirm: true }), error => error.code === 'PLAN_EXPIRED' && error.statusCode === 410);
    assert.equal(subject.apmDatabase.getApplication(application.id).team, '');

    const deleted = subject.apmDatabase.createApplication({ name: 'Gone' });
    const orphan = subject.plans.preview({ applicationId: deleted.id, operation: 'application.update', input: { team: 'x' } });
    subject.apmDatabase.deleteApplication(deleted.id);
    assert.throws(() => subject.plans.apply(orphan.planId, { confirm: true }), error => error.code === 'NOT_FOUND');
    assert.deepEqual([subject.plans.get(orphan.planId).status, subject.plans.get(orphan.planId).error.code], ['failed', 'NOT_FOUND']);
  } finally { subject.close(); }
});

test('preview refuses changes that change nothing and links of views the application already has', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout', team: 'Payments' });
    assert.throws(() => subject.plans.preview({ applicationId: application.id, operation: 'application.update', input: { team: 'Payments' } }), error => error.code === 'NO_CHANGE');
    assert.throws(() => subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources: [] } }), /non-empty array/);
    assert.throws(() => subject.plans.preview({ applicationId: 'missing', operation: 'application.update', input: { team: 'x' } }), error => error.statusCode === 404);
  } finally { subject.close(); }
});

test('attaching to an application without a provider adds the scopes its resources need (#280)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'KUA Control Plane' });
    const cloudRun = { provider: 'gcp', type: 'gcp-cloud-run', key: 'projects/ncaicloud/locations/us-central1/services/kua-control-plane', name: 'kua-control-plane', scopeId: 'ncaicloud', location: 'us-central1' };
    const vercel = { provider: 'vercel', type: 'vercel-project', key: 'prj_1', name: 'kuadashboard', scopeId: 'team_1', location: 'global' };
    const workload = { provider: 'kubernetes', type: 'kubernetes', kind: 'Deployment', key: 'dev/web/Deployment/api', name: 'api', kubeContext: 'dev', namespace: 'web' };
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources: [cloudRun, vercel, workload, lambda('api')] }, actor: 'mcp' });
    assert.deepEqual(plan.preview.effects.scopes.add.map(scope => [scope.provider, scope.scopeId, scope.location]), [
      ['gcp', 'ncaicloud', 'us-central1'], ['vercel', 'team_1', 'global'], ['aws', '111111111111', 'us-east-1'],
    ], 'Kubernetes needs no scope: it is reached through its context');
    assert.deepEqual(plan.preview.warnings, [], 'resources covered by the scopes to add are not outside the application');

    const applied = subject.plans.apply(plan.planId, { confirm: true, actor: 'mcp' });
    assert.equal(applied.status, 'applied');
    assert.equal(applied.result.scopesAdded.length, 3);
    assert.deepEqual(subject.apmDatabase.listApplicationScopes(application.id).map(scope => scope.provider).sort(), ['aws', 'gcp', 'vercel']);

    // Another resource of a project the application already has adds nothing.
    const job = { ...cloudRun, key: 'projects/ncaicloud/locations/us-central1/services/worker', name: 'worker' };
    const again = subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources: [job] }, actor: 'mcp' });
    assert.equal(again.preview.effects.scopes, undefined);
  } finally { subject.close(); }
});

test('an application with its own profile keeps its scopes as they are (#280)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Legacy', profileId: 'local:dev', region: 'us-east-1' });
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'resources.attach', input: { resources: [lambda('api')] }, actor: 'mcp' });
    assert.equal(plan.preview.effects.scopes, undefined);
    assert.deepEqual(plan.preview.warnings, []);
  } finally { subject.close(); }
});

test('agents manage scopes, resources and thresholds through previewed changes (#285)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Orders' });
    const add = subject.plans.preview({ applicationId: application.id, operation: 'scopes.add', input: { provider: 'aws', scopeId: '111111111111', location: 'us-east-1' }, actor: 'mcp' });
    assert.deepEqual(add.preview.effects.scopes.add, [{ provider: 'aws', scopeId: '111111111111', location: 'us-east-1' }]);
    assert.equal(subject.plans.apply(add.planId, { confirm: true, actor: 'mcp' }).status, 'applied');
    assert.throws(() => subject.plans.preview({ applicationId: application.id, operation: 'scopes.add', input: { provider: 'aws', scopeId: '111111111111', location: 'us-east-1' } }), error => error.code === 'NO_CHANGE');

    const created = subject.apmDatabase.attachResource(application.id, lambda('api')).resource;
    const remove = subject.plans.preview({ applicationId: application.id, operation: 'scopes.remove', input: { provider: 'aws', scopeId: '111111111111', location: 'us-east-1' } });
    assert.deepEqual(remove.preview.warnings, [{ kind: 'resources_lose_collection', count: 1 }]);

    const disable = subject.plans.preview({ applicationId: application.id, operation: 'resource.update', input: { resourceId: created.id, enabled: false, logGroup: '/aws/lambda/api' } });
    assert.deepEqual(disable.preview.effects.resource.changes, { enabled: { from: true, to: false }, logGroup: { from: '', to: '/aws/lambda/api' } });
    assert.equal(disable.preview.effects.cost, undefined, 'disabling costs nothing');
    subject.plans.apply(disable.planId, { confirm: true });
    assert.equal(subject.apmDatabase.getResource(created.id).enabled, false);
    const enable = subject.plans.preview({ applicationId: application.id, operation: 'resource.update', input: { resourceId: created.id, enabled: true } });
    assert.equal(enable.preview.effects.cost.perRun.logRequests, 2, 'enabling a Lambda shows what its collection reads');

    const thresholds = subject.plans.preview({ applicationId: application.id, operation: 'thresholds.update', input: { thresholds: { errorRatePercent: 2 } } });
    assert.deepEqual(thresholds.preview.effects.thresholds, { errorRatePercent: { from: 5, to: 2 } });
    subject.plans.apply(thresholds.planId, { confirm: true });
    assert.equal(subject.apmDatabase.getApplication(application.id).thresholds.errorRatePercent, 2);
    assert.throws(() => subject.plans.preview({ applicationId: application.id, operation: 'thresholds.update', input: { thresholds: { errorRatePercent: 500 } } }), error => error.code === 'INVALID');
    assert.throws(() => subject.plans.preview({ applicationId: application.id, operation: 'resource.update', input: { resourceId: 'nope', enabled: true } }), error => error.code === 'RESOURCE_NOT_FOUND');
  } finally { subject.close(); }
});

test('turning collection on and running it show their cost and only happen once approved (#285)', () => {
  const calls = [];
  const collection = { run: id => calls.push(['run', id]), sync: () => calls.push(['sync']), allowScheduled: () => false, intervalMinutes: () => 30 };
  const subject = fixture({ collection });
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Orders' });
    subject.apmDatabase.attachResource(application.id, { provider: 'aws', type: 'ec2', key: 'arn:aws:ec2:us-east-1:111111111111:instance/i-1', arn: 'arn:aws:ec2:us-east-1:111111111111:instance/i-1', name: 'worker' });
    const on = subject.plans.preview({ applicationId: application.id, operation: 'collection.update', input: { pollingEnabled: true }, actor: 'mcp' });
    assert.deepEqual(on.preview.effects.collection.pollingEnabled, { from: false, to: true });
    assert.equal(on.preview.effects.cost.perRun.metrics, 4, 'EC2: 4 CloudWatch metrics per run');
    assert.equal(on.preview.effects.cost.perMonth.runs, 1440);
    assert.deepEqual(on.preview.warnings, [{ kind: 'scheduled_collection_needs_plan', required: 'pro' }]);
    assert.throws(() => subject.plans.apply(on.planId, { confirm: false }), error => error.code === 'CONFIRMATION_REQUIRED');
    assert.equal(subject.apmDatabase.getApplication(application.id).pollingEnabled, false, 'nothing changes without approval');
    subject.plans.apply(on.planId, { confirm: true });
    assert.equal(subject.apmDatabase.getApplication(application.id).pollingEnabled, true);

    const run = subject.plans.preview({ applicationId: application.id, operation: 'collection.run', input: {} });
    assert.ok(run.preview.effects.cost.perRun.usd > 0);
    assert.deepEqual(calls, [['sync']], 'previewing never collects');
    assert.equal(subject.plans.apply(run.planId, { confirm: true }).result.started, true);
    assert.deepEqual(calls, [['sync'], ['run', application.id]]);

    subject.access.set(false);
    const again = subject.plans.preview({ applicationId: application.id, operation: 'collection.run', input: {} });
    assert.throws(() => subject.plans.apply(again.planId, { confirm: true }), error => error.code === 'AGENT_WRITES_DISABLED');
  } finally { subject.close(); }
});

test('dismissing recommendations is a previewed change too (#285)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Orders' });
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'recommendations.dismiss', input: { identityKeys: ['k1', 'k1', 'k2'] } });
    assert.equal(plan.preview.effects.recommendations.dismiss, 2);
    const applied = subject.plans.apply(plan.planId, { confirm: true });
    assert.deepEqual(applied.result.items.map(item => item.outcome), ['dismissed', 'dismissed']);
    assert.deepEqual(subject.apmDatabase.listRecommendationDismissals(application.id).sort(), ['k1', 'k2']);
    assert.throws(() => subject.plans.preview({ applicationId: application.id, operation: 'collection.run', input: {} }), error => error.code === 'UNSUPPORTED');
  } finally { subject.close(); }
});

test('direct UI changes are only local, free and not destructive catalog writes (#329)', () => {
  for (const key of DIRECT_OPERATIONS) {
    const action = ACTIONS[key];
    assert.equal(action.kind, 'write', key);
    assert.equal(action.cost, null, key);
    assert.equal(action.destructive, false, key);
  }
});

test('a direct UI change is stored as a plan with its revision, per-item outcome and one audit entry (#329)', () => {
  const subject = fixture();
  try {
    const audit = [];
    const direct = createDirectChanges({ apmDatabase: subject.apmDatabase, audit: (...entry) => audit.push(entry) });
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const { result, change } = runAs('ui', () => direct.record({
      application, operation: 'edge.confirm-batch', input: { requested: 2 }, auditAction: 'Dependencies confirmed',
      details: outcome => ({ created: outcome.created }),
      run: () => ({ created: 1, items: [{ index: 0, outcome: 'created' }, { index: 1, outcome: 'failed', reason: 'same_resource' }] }),
    }));
    assert.equal(result.created, 1);
    assert.equal(change.status, 'partial');
    assert.equal(change.revisionBefore, application.revision);
    const plan = subject.plans.get(change.planId);
    assert.equal(plan.actor, 'ui');
    assert.equal(plan.status, 'partial');
    assert.deepEqual(plan.result.items.map(item => item.outcome), ['created', 'failed']);
    assert.equal(audit.length, 1);
    assert.equal(audit[0][0], 'Dependencies confirmed');
    assert.equal(audit[0][2].planId, change.planId);
    assert.equal(audit[0][2].created, 1);
    assert.equal(audit[0][2].actor, 'ui');

    // A revision conflict writes nothing, is recorded as a conflict and is not audited as applied.
    const conflict = Object.assign(new Error('The application changed since it was read'), { statusCode: 409, code: 'REVISION_CONFLICT' });
    assert.throws(() => direct.record({ application, operation: 'relationship.review', auditAction: 'Relationship accepted', run: () => { throw conflict; } }),
      error => error.code === 'REVISION_CONFLICT' && subject.plans.get(error.planId).status === 'conflict');
    assert.equal(audit.length, 1);

    // Every item failing makes the plan failed; an operation outside the list is refused.
    const failed = direct.record({ application, operation: 'edge.confirm-batch', auditAction: 'Dependencies confirmed', run: () => ({ items: [{ outcome: 'failed' }] }) });
    assert.equal(failed.change.status, 'failed');
    assert.throws(() => direct.record({ application, operation: 'resources.detach', run: () => ({}) }), /Not a direct UI change/);
  } finally {
    subject.close();
  }
});

test('a view that shows ECR, ACM or WAFv2 nodes does not bring them into the application (#441)', () => {
  const subject = fixture();
  try {
    const application = subject.apmDatabase.createApplication({ name: 'Checkout' });
    const view = subject.architectureDatabase.createProject({ name: 'Checkout', profileId: 'local:dev' });
    const graph = subject.architectureDatabase.getGraph(view.id);
    const node = (id, resourceType, arn) => ({ id, name: id, provider: 'aws', region: 'us-east-1', accountId: '111111111111', resourceType, arn, nativeId: arn });
    subject.architectureDatabase.saveGraph(view.id, { ...graph.document, nodes: [
      node('images', 'ecr', 'arn:aws:ecr:us-east-1:111111111111:repository/api'),
      node('fn', 'lambda', 'arn:aws:lambda:us-east-1:111111111111:function:api'),
    ], edges: [] }, { expectedRevision: graph.revision });
    const plan = subject.plans.preview({ applicationId: application.id, operation: 'view.link', input: { projectId: view.id } });
    subject.plans.apply(plan.planId, { confirm: true });
    assert.deepEqual(subject.apmDatabase.listResources(application.id).map(item => item.type), ['lambda']);
  } finally { subject.close(); }
});
