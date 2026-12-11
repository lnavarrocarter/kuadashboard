'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ApmDatabase } = require('../apm/database');
const { ArchitectureDatabase } = require('../architecture/database');
const { createLogCache } = require('../awsLogCache');
const { createBackgroundTaskRegistry } = require('../backgroundTaskRegistry');
const { PLANS } = require('../plans');
const { normalizeScope } = require('./applicationContract');
const { ApplicationRegistryService } = require('./applicationRegistryService');
const { KuaApplicationService } = require('./applicationService');
const { createAgentAccess } = require('./agentAccess');
const { createChangePlanService } = require('./changePlans');
const { createApplicationLogCache, setApplicationLogCache } = require('./applicationLogCache');

const ACCOUNT = '111111111111';
const lambda = name => ({ provider: 'aws', type: 'lambda', key: `arn:aws:lambda:us-east-1:${ACCOUNT}:function:${name}`, arn: `arn:aws:lambda:us-east-1:${ACCOUNT}:function:${name}`, name });
const bucket = name => ({ provider: 'aws', type: 's3', key: `arn:aws:s3:::${name}`, arn: `arn:aws:s3:::${name}`, name });
const worker = { provider: 'kubernetes', type: 'kubernetes', kind: 'Deployment', key: 'prod/payments/deployment/worker', name: 'worker', kubeContext: 'prod', namespace: 'payments' };

function fixture({ plan = PLANS.pro, budgetBytes, sources = {} } = {}) {
  const apmDatabase = new ApmDatabase({ filePath: ':memory:' });
  const architectureDatabase = new ArchitectureDatabase({ filePath: ':memory:' });
  const cache = createLogCache({ dataDir: ':memory:', ...(budgetBytes ? { budgetBytes } : {}) });
  const tasks = createBackgroundTaskRegistry();
  const syncs = [];
  const service = createApplicationLogCache({
    apmDatabase, cache: () => cache, plan: () => plan, taskRegistry: tasks, log: { warn() {} },
    resolve: async resource => sources[resource.name] || { status: 'resolved', groups: [`/aws/lambda/${resource.name}`], resolvedAt: '2026-12-11T00:00:00.000Z' },
    sync: async target => { syncs.push(`${target.provider}:${target.profileId}:${target.region}:${target.logGroup}`); return { status: 'ok', inserted: 0 }; },
  });
  setApplicationLogCache(service);
  const registry = new ApplicationRegistryService({ database: apmDatabase, architectureDatabase });
  const applications = new KuaApplicationService({ database: apmDatabase, verifier: { verify: async () => ({ status: 'unverified' }) }, checkLimit: () => {} });
  const application = name => {
    const created = apmDatabase.createApplication({ name });
    const scope = normalizeScope({ provider: 'aws', scopeId: ACCOUNT, location: 'us-east-1' });
    apmDatabase.addApplicationScope(created.id, scope);
    apmDatabase.setScopeBinding(created.id, scope.key, { profileId: 'local:dev', status: 'verified' });
    return apmDatabase.getApplication(created.id);
  };
  return {
    apmDatabase, architectureDatabase, cache, service, registry, applications, tasks, syncs, application,
    close() { setApplicationLogCache(null); cache.close(); apmDatabase.close(); architectureDatabase.close(); },
  };
}

test('attaching with cacheLogs caches each resource with a log source, refreshes on Pro and loads in a task (#356)', async () => {
  const subject = fixture();
  try {
    const app = subject.application('Checkout');
    const { logs } = subject.registry.attachResources(app, [lambda('api'), bucket('assets'), worker], { cacheLogs: true });
    assert.equal(logs.status, 'started');
    assert.deepEqual([logs.groups, logs.toResolve], [1, 1], 'the Lambda group is read from its configuration in the task');
    assert.equal(logs.refreshMinutes, 15);
    assert.deepEqual(logs.resources.map(item => [item.name, item.status]), [['api', 'resolve'], ['assets', 'no_source'], ['worker', 'ready']]);

    await subject.service.idle();
    const fn = subject.apmDatabase.listResources(app.id).find(resource => resource.name === 'api');
    assert.deepEqual(fn.metadata.logSources.groups, ['/aws/lambda/api'], 'what was read is kept on the resource');
    const lambdaGroup = subject.cache.describeGroup('local:dev', 'us-east-1', '/aws/lambda/api');
    assert.equal(lambdaGroup.refreshMinutes, 15);
    assert.equal(lambdaGroup.historyMs, 24 * 60 * 60 * 1000);
    assert.ok(subject.cache.describeGroup('k8s:prod', 'payments', 'payments/deployments/worker'));
    assert.deepEqual(subject.cache.ownersOf({ profileId: 'local:dev', region: 'us-east-1', logGroup: '/aws/lambda/api' }), [app.id]);

    await subject.service.idle();
    assert.deepEqual(subject.syncs.sort(), ['aws:local:dev:us-east-1:/aws/lambda/api', 'kubernetes:k8s:prod:payments:payments/deployments/worker']);
    const task = subject.tasks.snapshot().tasks.find(item => item.id.startsWith('logs.app.'));
    assert.equal(task.name, 'Log cache: Checkout');
    assert.equal(task.lastRunStatus, 'completed');
  } finally { subject.close(); }
});

test('Free only loads once, and an attach without cacheLogs caches nothing (#356)', async () => {
  const subject = fixture({ plan: PLANS.free });
  try {
    const app = subject.application('Checkout');
    subject.registry.attachResources(app, [lambda('quiet')]);
    assert.equal(subject.cache.describeGroup('local:dev', 'us-east-1', '/aws/lambda/quiet'), null);

    const { logs } = subject.registry.attachResources(app, [lambda('api')], { cacheLogs: true });
    assert.equal(logs.refreshMinutes, null);
    await subject.service.idle();
    assert.equal(subject.cache.describeGroup('local:dev', 'us-east-1', '/aws/lambda/api').refreshMinutes, null);
    assert.equal(subject.syncs.length, 1);
  } finally { subject.close(); }
});

test('a full cache budget starts nothing (#356)', () => {
  const subject = fixture({ budgetBytes: 16 * 1024 * 1024 });
  try {
    subject.cache.usage = () => ({ bytes: 16 * 1024 * 1024, budgetBytes: 16 * 1024 * 1024 });
    const app = subject.application('Checkout');
    const { logs } = subject.registry.attachResources(app, [lambda('api')], { cacheLogs: true });
    assert.equal(logs.status, 'budget');
    assert.equal(subject.cache.describeGroup('local:dev', 'us-east-1', '/aws/lambda/api'), null);
  } finally { subject.close(); }
});

test('detaching or deleting releases the group; a group another application uses keeps refreshing (#356)', async () => {
  const subject = fixture();
  try {
    const checkout = subject.application('Checkout');
    const billing = subject.application('Billing');
    subject.registry.attachResources(checkout, [lambda('shared'), lambda('own')], { cacheLogs: true });
    subject.registry.attachResources(billing, [lambda('shared')], { cacheLogs: true });
    await subject.service.idle();
    const group = name => subject.cache.describeGroup('local:dev', 'us-east-1', `/aws/lambda/${name}`);

    const own = subject.apmDatabase.listResources(checkout.id).find(resource => resource.name === 'own');
    subject.registry.detachResource(subject.apmDatabase.getApplication(checkout.id), own.id);
    assert.equal(group('own').refreshMinutes, null, 'no application uses it: it stops refreshing');
    assert.ok(group('own'), 'its cached blocks stay until the budget evicts them');

    subject.applications.remove(checkout.id);
    assert.equal(group('shared').refreshMinutes, 15, 'Billing still uses it');
    const member = subject.apmDatabase.listRegistryResources(billing.id).find(resource => resource.displayName === 'shared');
    subject.registry.detachRegistryResource(subject.apmDatabase.getApplication(billing.id), member.id);
    assert.equal(group('shared').refreshMinutes, null);
  } finally { subject.close(); }
});

test('an interval the user chose for a group is kept when an application caches it (#356)', async () => {
  const subject = fixture();
  try {
    subject.cache.enable({ profileId: 'local:dev', region: 'us-east-1', logGroup: '/aws/lambda/api' });
    subject.cache.setRefresh({ profileId: 'local:dev', region: 'us-east-1', logGroup: '/aws/lambda/api', minutes: 60 });
    subject.registry.attachResources(subject.application('Checkout'), [lambda('api')], { cacheLogs: true });
    await subject.service.idle();
    assert.equal(subject.cache.describeGroup('local:dev', 'us-east-1', '/aws/lambda/api').refreshMinutes, 60);
  } finally { subject.close(); }
});

test('a resource configured without logs is said so once, and nothing is cached for it (#357)', async () => {
  const subject = fixture({ sources: { orders: { status: 'not_enabled', groups: [], reason: 'Logging is OFF for this state machine', resolvedAt: '2026-12-11T00:00:00.000Z' } } });
  try {
    const app = subject.application('Checkout');
    const machine = { provider: 'aws', type: 'stepfunctions', key: `arn:aws:states:us-east-1:${ACCOUNT}:stateMachine:orders`, arn: `arn:aws:states:us-east-1:${ACCOUNT}:stateMachine:orders`, name: 'orders' };
    subject.registry.attachResources(app, [machine], { cacheLogs: true });
    await subject.service.idle();
    const [resource] = subject.apmDatabase.listResources(app.id);
    assert.deepEqual(subject.service.targets(app, [resource]).map(item => [item.status, item.reason]), [['not_enabled', 'Logging is OFF for this state machine']]);
    assert.equal(subject.syncs.length, 0);
  } finally { subject.close(); }
});

test('the application remembers whether it caches logs, and an agent preview shows what it would read and cost (#356)', async () => {
  const subject = fixture();
  try {
    const created = subject.applications.create({ name: 'Checkout', cacheLogs: false });
    assert.equal(created.cacheLogs, false);
    assert.equal(subject.applications.update(created.id, { cacheLogs: true }).cacheLogs, true);
    const scope = normalizeScope({ provider: 'aws', scopeId: ACCOUNT, location: 'us-east-1' });
    subject.apmDatabase.addApplicationScope(created.id, scope);
    subject.apmDatabase.setScopeBinding(created.id, scope.key, { profileId: 'local:dev', status: 'verified' });

    const access = createAgentAccess({ dataDir: null });
    access.set(true);
    const plans = createChangePlanService({ apmDatabase: subject.apmDatabase, architectureDatabase: subject.architectureDatabase, registry: subject.registry, access, applications: subject.applications });
    const plan = plans.preview({ applicationId: created.id, operation: 'resources.attach', input: { resources: [lambda('api'), bucket('assets')] } });
    assert.equal(plan.preview.effects.logs.cache, true, 'the application caches logs, so the agent default is yes');
    assert.deepEqual([plan.preview.effects.logs.groups, plan.preview.effects.logs.toResolve], [0, 1]);
    assert.equal(plan.preview.effects.cost.usd, 0);
    assert.equal(plan.preview.effects.cost.transferUsdPerGb, 0.09);
    assert.equal(subject.cache.describeGroup('local:dev', 'us-east-1', '/aws/lambda/api'), null, 'a preview caches nothing');

    const applied = plans.apply(plan.planId, { confirm: true, actor: 'mcp' });
    assert.equal(applied.result.logs.status, 'started');
    await subject.service.idle();
    assert.ok(subject.cache.describeGroup('local:dev', 'us-east-1', '/aws/lambda/api'));

    const declined = plans.preview({ applicationId: created.id, operation: 'resources.attach', input: { resources: [lambda('other')], cacheLogs: false } });
    assert.deepEqual(declined.preview.effects.logs, { cache: false });
    assert.equal(declined.preview.effects.cost, undefined);
    await subject.service.idle();
  } finally { subject.close(); }
});
