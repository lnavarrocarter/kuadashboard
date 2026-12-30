'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const express = require('express');
const { ApmDatabase } = require('../lib/apm/database');
const { ArchitectureDatabase } = require('../lib/architecture/database');
const { normalizeScope } = require('../lib/kua/applicationContract');
const { createApmRouter } = require('./apm');
const { createArchitectureRouter } = require('./architecture');
const { createLogCache } = require('../lib/awsLogCache');
const { ApplicationRegistryService } = require('../lib/kua/applicationRegistryService');
const { PostureStore } = require('../lib/advisor/posture');
const { buildReport, check } = require('../lib/advisor/core');

async function fixture({ deploymentReader, eksWorkloadReader, topologyReader, processTracer, kubernetesAdapter, syncProviderLogs, providerActive, githubCicd, resolveLogSources } = {}) {
  // In-memory log cache: tests never touch the user's data directory.
  const logCache = createLogCache({ dataDir: ':memory:' });
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-apm-api-'));
  const database = new ApmDatabase({
    filePath: path.join(directory, 'apm.sqlite3'),
    now: () => Date.UTC(2026, 7, 4, 12),
  });
  const architectureDatabase = new ArchitectureDatabase({ filePath: ':memory:' });
  const auditEvents = [];
  let taskSyncs = 0;
  const scheduler = {
    syncApplicationTasks() { taskSyncs += 1; },
    async collectApplication(applicationId) {
      return {
        skipped: false,
        run: {
          id: 'run-manual', applicationId, status: 'completed', requestCount: 1, backlog: false,
        },
        resources: [],
      };
    },
  };
  const app = express();
  app.use(express.json());
  app.use('/api/observability/aws', createApmRouter({
    database,
    architectureDatabase,
    scheduler,
    auditLog: { log(event) { auditEvents.push(event); } },
    deploymentReader,
    eksWorkloadReader,
    topologyReader,
    processTracer,
    kubernetesAdapter,
    logCache: () => logCache,
  }));
  // Applications without a provider are read through the generic routes (#149, #166).
  app.use('/api/observability/generic', createApmRouter({
    database,
    architectureDatabase,
    scheduler,
    provider: 'generic',
    ...(providerActive ? { providerActive } : {}),
    logCache: () => logCache,
    syncProviderLogs,
    ...(resolveLogSources ? { resolveLogSources } : {}),
  }));
  app.use('/api/architecture', createArchitectureRouter({
    database: architectureDatabase,
    apmDatabase: database,
    auditLog: { log(event) { auditEvents.push(event); } },
    kubernetesAdapter,
    ...(githubCicd ? { githubCicd } : {}),
    logCache: () => logCache,
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/observability/aws`;
  const architectureBaseUrl = `http://127.0.0.1:${server.address().port}/api/architecture`;

  async function request(relativePath, { profile = 'local:dev', method = 'GET', body } = {}) {
    const response = await fetch(`${baseUrl}${relativePath}`, {
      method,
      headers: {
        'X-Profile-Id': profile,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  async function genericRequest(relativePath, { profile = 'local', method = 'GET', body } = {}) {
    const response = await fetch(`${baseUrl.replace('/aws', '/generic')}${relativePath}`, {
      method,
      headers: { 'X-Profile-Id': profile, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  async function architectureRequest(relativePath, { profile = 'local:dev', method = 'GET', body } = {}) {
    const response = await fetch(`${architectureBaseUrl}${relativePath}`, {
      method,
      headers: {
        'X-Profile-Id': profile,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  async function architectureCatalogRequest(relativePath) {
    const response = await fetch(`${architectureBaseUrl}${relativePath}`);
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  return {
    genericRequest,
    auditEvents,
    database,
    logCache,
    architectureDatabase,
    architectureRequest,
    architectureCatalogRequest,
    request,
    get taskSyncs() { return taskSyncs; },
    async close() {
      await new Promise(resolve => server.close(resolve));
      database.close();
      logCache.close();
      architectureDatabase.close();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test('API scopes applications, resources, topology and collection by profile', async () => {
  const subject = await fixture();
  try {
    const created = await subject.request('/applications', {
      method: 'POST',
      body: { name: 'orders', region: 'us-east-1', environment: 'dev' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.profileId, 'local:dev');
    const applicationId = created.body.id;

    const usageBeforeCandidates = subject.database.getApiUsage('local:dev').total;
    const candidates = await subject.request('/candidates', {
      method: 'POST',
      body: {
        application: { name: 'payments api', environment: 'dev' },
        resources: [
          { type: 'lambda', name: 'orders-worker', tags: { Application: 'orders' } },
          { type: 'lambda', name: 'payments-api-handler' },
        ],
      },
    });
    assert.equal(candidates.status, 200);
    assert.deepEqual(candidates.body.estimate, { awsRequests: 0, kubernetesRequests: 0 });
    assert.equal(candidates.body.candidates[0].status, 'matched');
    assert.equal(candidates.body.candidates[1].status, 'suggested');
    assert.equal(subject.database.listResources(applicationId).length, 0);
    assert.equal(subject.database.getApiUsage('local:dev').total, usageBeforeCandidates);

    const hidden = await subject.request(`/applications/${applicationId}`, { profile: 'local:other' });
    assert.equal(hidden.status, 404);

    const added = await subject.request(`/applications/${applicationId}/resources`, {
      method: 'POST',
      body: {
        type: 'lambda', key: 'arn:orders', arn: 'arn:orders', name: 'orders',
        logGroup: '/aws/lambda/orders', associationSource: 'tags',
        metadata: { Application: 'orders', privateTag: 'not-a-secret-but-not-audited' },
      },
    });
    assert.equal(added.status, 201);

    const topology = await subject.request(`/applications/${applicationId}/topology`);
    assert.equal(topology.body.resources.length, 1);
    assert.deepEqual(topology.body.edges, []);

    const defaultThresholds = await subject.request(`/applications/${applicationId}/thresholds`);
    assert.equal(defaultThresholds.body.errorRatePercent, 5);
    const updatedThresholds = await subject.request(`/applications/${applicationId}/thresholds`, {
      method: 'PATCH',
      body: { errorRatePercent: 2.5, restartDelta: null },
    });
    assert.equal(updatedThresholds.body.errorRatePercent, 2.5);
    assert.equal(updatedThresholds.body.restartDelta, null);
    const invalidThresholds = await subject.request(`/applications/${applicationId}/thresholds`, {
      method: 'PATCH',
      body: { readyPodsPercent: 101 },
    });
    assert.equal(invalidThresholds.status, 400);

    const overview = await subject.request(`/applications/${applicationId}/overview`);
    assert.equal(overview.body.health.status, 'unknown');

    const forecast = await subject.request(`/applications/${applicationId}/forecast`);
    assert.deepEqual(forecast.body, {
      lambdaCount: 1,
      cadenceMinutes: 30,
      monthlyRequestsExpected: 1440,
      monthlyRequestsMaximum: 2880,
      localMonthlyLimit: 100000,
    });

    const collection = await subject.request(`/applications/${applicationId}/collect-now`, { method: 'POST' });
    assert.equal(collection.status, 200);
    assert.equal(collection.body.run.status, 'completed');
    assert.equal(JSON.stringify(subject.auditEvents).includes('privateTag'), false);
  } finally {
    await subject.close();
  }
});

test('API adds the variants of a SageMaker endpoint only with the consent to their cost (#217)', async () => {
  const subject = await fixture();
  try {
    const { body: application } = await subject.request('/applications', { method: 'POST', body: { name: 'assistant', region: 'us-east-1' } });
    const arn = 'arn:aws:sagemaker:us-east-1:123456789012:endpoint/chat';
    const body = { type: 'sagemaker-endpoint', provider: 'aws', key: arn, arn, name: 'chat', metadata: { endpointName: 'chat', variants: ['main'] } };
    const attach = extra => subject.request(`/applications/${application.id}/resources`, { method: 'POST', body: { ...body, ...extra } });
    const rejected = await attach({});
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.code, 'COLLECTION_COST_CONSENT_REQUIRED');
    assert.equal(subject.database.listResources(application.id).length, 0);
    const accepted = await attach({ collectionCostConsent: { applicationId: application.id, arn, region: 'us-east-1', variants: ['main'], metricsPerCollection: 11 } });
    assert.equal(accepted.status, 201);
    assert.deepEqual(accepted.body.metadata, { endpointName: 'chat', variants: ['main'] });
    assert.equal((await attach({})).status, 200, 'unchanged variants need no new consent');
  } finally { await subject.close(); }
});

test('API requires X-Profile-Id and derives profile ownership from the header', async () => {
  const subject = await fixture();
  try {
    const response = await fetch('http://127.0.0.1/').catch(() => null);
    assert.equal(response, null);
    const missing = await fetch(`${await (async () => {
      const result = subject.request('/applications', { profile: '' });
      return result;
    })()}`).catch(() => null);
    assert.equal(missing, null);
    const result = await subject.request('/applications', { profile: '' });
    assert.equal(result.status, 400);
  } finally {
    await subject.close();
  }
});

test('deployment routes pass the profile scope and preserve explicit stack selection', async () => {
  const calls = [];
  const subject = await fixture({
    deploymentReader: {
      async listDeployments(input) {
        calls.push(['list', input]);
        return {
          scope: { ...input, accountId: '073746111526' },
          estimate: { awsRequests: 1, kubernetesRequests: 0 },
          deployments: [{ id: 'stack-1', name: 'orders', status: 'UPDATE_COMPLETE' }],
        };
      },
      async preview(input) {
        calls.push(['preview', input]);
        return {
          estimate: { awsRequests: 1, kubernetesRequests: 0 },
          resources: [{ type: 'sqs', key: 'queue-1', name: 'orders', associationSource: 'deployment' }],
        };
      },
    },
  });
  try {
    const deployments = await subject.request('/deployments?region=us-west-2');
    assert.equal(deployments.status, 200);
    assert.equal(deployments.body.scope.accountId, '073746111526');

    const resources = await subject.request('/deployment-resources', {
      method: 'POST',
      body: { region: 'us-west-2', stackNames: ['orders'] },
    });
    assert.equal(resources.status, 200);
    assert.equal(resources.body.resources[0].associationSource, 'deployment');
    assert.deepEqual(calls, [
      ['list', { profileId: 'local:dev', region: 'us-west-2' }],
      ['preview', { profileId: 'local:dev', region: 'us-west-2', stackNames: ['orders'] }],
    ]);
  } finally {
    await subject.close();
  }
});

test('EKS discovery returns an explicit workload preview', async () => {
  const calls = [];
  const subject = await fixture({
    eksWorkloadReader: {
      async listWorkloads() {
        calls.push('list');
        return {
          estimate: { awsRequests: 0, kubernetesRequests: 3 },
          contexts: ['arn:aws:eks:us-east-1:123:cluster/dev'],
          workloads: [{
            key: 'arn:aws:eks:us-east-1:123:cluster/dev/orders/Deployment/api',
            context: 'arn:aws:eks:us-east-1:123:cluster/dev',
            namespace: 'orders',
            kind: 'Deployment',
            name: 'api',
          }],
        };
      },
    },
  });
  try {
    const result = await subject.request('/eks-workloads');
    assert.equal(result.status, 200);
    assert.equal(result.body.workloads[0].name, 'api');
    assert.deepEqual(result.body.estimate, { awsRequests: 0, kubernetesRequests: 3 });
    assert.deepEqual(calls, ['list']);
  } finally {
    await subject.close();
  }
});

test('cloud topology analysis is explicit and never confirms ASL suggestions automatically', async () => {
  const calls = [];
  const subject = await fixture({
    topologyReader: {
      async analyze(input) {
        calls.push(input);
        return {
          requests: 1,
          unresolvedReferences: [],
          failedResources: [],
          suggestions: [{
            sourceResourceId: 'flow', targetResourceId: 'worker', relationType: 'invokes',
            confidence: 1, confirmed: false,
            evidence: [{ type: 'asl_reference', values: ['Invoke worker', 'orders-worker'] }],
          }],
        };
      },
    },
  });
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    for (const resource of [
      { id: 'flow', type: 'stepfunctions', key: 'flow', name: 'orders-flow', arn: 'arn:flow', associationSource: 'manual' },
      { id: 'worker', type: 'lambda', key: 'worker', name: 'orders-worker', arn: 'arn:worker', associationSource: 'manual' },
      { id: 'kube', type: 'kubernetes', key: 'orders-eks/orders/Deployment/api', kubeContext: 'orders-eks', namespace: 'orders', kind: 'Deployment', name: 'api', associationSource: 'manual' },
    ]) {
      await subject.request(`/applications/${application.body.id}/resources`, { method: 'POST', body: resource });
    }

    const analysis = await subject.request(`/applications/${application.body.id}/topology/analyze-cloud`, { method: 'POST' });

    assert.equal(analysis.status, 200);
    assert.equal(analysis.body.analysis.suggestions[0].confirmed, false);
    assert.equal(analysis.body.analysis.cloudScan.requests, 1);
    assert.equal(analysis.body.analysis.cloudScan.suggestions[0].relationType, 'invokes');
    assert.equal(subject.database.listEdges(application.body.id).length, 0);
    assert.equal(calls[0].application.profileId, 'local:dev');
    assert.deepEqual(calls[0].resources.map(resource => resource.id).sort(), ['flow', 'worker']);
    assert.equal(analysis.body.resources.some(resource => resource.id === 'kube'), true);
  } finally {
    await subject.close();
  }
});

test('process trace is scoped, explicit and does not persist topology changes', async () => {
  const calls = [];
  const subject = await fixture({
    processTracer: {
      async trace(input) {
        calls.push(input);
        return {
          requests: 3, searchedFlows: 1, inspectedExecutions: 1,
          traces: [{ executionArn: 'arn:execution:one', matchPaths: ['$.requestId'], inputShape: { requestId: 'string' }, timeline: [] }],
        };
      },
    },
  });
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    await subject.request(`/applications/${application.body.id}/resources`, {
      method: 'POST',
      body: { type: 'stepfunctions', key: 'orders-flow', name: 'orders-flow', arn: 'arn:flow', associationSource: 'manual' },
    });

    const result = await subject.request(`/applications/${application.body.id}/process-traces`, {
      method: 'POST', body: { requestId: 'req-123', includeData: true },
    });

    assert.equal(result.status, 200);
    assert.deepEqual(result.body.traces[0].matchPaths, ['$.requestId']);
    assert.equal(calls[0].application.profileId, 'local:dev');
    assert.equal(calls[0].resources.length, 1);
    assert.equal(calls[0].requestId, 'req-123');
    assert.equal(calls[0].includeData, true);
    assert.equal(subject.database.listEdges(application.body.id).length, 0);
    assert.equal(subject.database.listResources(application.body.id).length, 1);
  } finally {
    await subject.close();
  }
});

test('API links an application to a profile-scoped Architecture project without moving resources', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    await subject.request(`/applications/${application.body.id}/resources`, {
      method: 'POST',
      body: { type: 'lambda', key: 'arn:aws:lambda:us-east-1:123:function:orders', arn: 'arn:aws:lambda:us-east-1:123:function:orders', name: 'orders', associationSource: 'manual' },
    });
    const project = subject.architectureDatabase.createProject({ profileId: 'local:dev', name: 'orders-architecture' });
    subject.architectureDatabase.saveGraph(project.id, {
      projectId: project.id,
      nodes: [{ id: 'aws:orders', name: 'orders', provider: 'aws', arn: 'arn:aws:lambda:us-east-1:123:function:orders' }],
    }, { expectedRevision: 0 });
    const foreignProject = subject.architectureDatabase.createProject({ profileId: 'local:other', name: 'other-architecture' });

    const rejected = await subject.request(`/applications/${application.body.id}/architecture-link`, {
      method: 'PATCH', body: { projectId: foreignProject.id },
    });
    assert.equal(rejected.status, 404);

    const linked = await subject.request(`/applications/${application.body.id}/architecture-link`, {
      method: 'PATCH', body: { projectId: project.id },
    });
    assert.equal(linked.status, 200);
    assert.equal(linked.body.application.architectureProjectId, project.id);
    assert.equal(linked.body.resources.matched.length, 1);
    assert.deepEqual(linked.body.resources.unmatched, []);

    const unlinked = await subject.request(`/applications/${application.body.id}/architecture-link`, { method: 'DELETE' });
    assert.equal(unlinked.status, 200);
    assert.equal(unlinked.body.architectureProjectId, null);
    assert.equal(subject.architectureDatabase.getProject(project.id).id, project.id);

    const created = await subject.request(`/applications/${application.body.id}/architecture-link/project`, { method: 'POST' });
    assert.equal(created.status, 201);
    assert.equal(created.body.project.profileId, 'local:dev');
    assert.equal(created.body.application.architectureProjectId, created.body.project.id);
    assert.equal(created.body.graph.revision, 1);
    assert.equal(created.body.graph.document.nodes.length, 1);
    assert.equal(created.body.graph.document.nodes[0].sourceId, `apm:application:${application.body.id}`);
  } finally {
    await subject.close();
  }
});

test('providerless KUA applications can create a local Architecture map and reconcile Kubernetes sources in one pass', async () => {
  const subject = await fixture();
  try {
    const application = subject.database.createApplication({ name: 'APP TEST - Desarrollo' });
    subject.database.addResource(application.id, {
      provider: 'kubernetes', type: 'kubernetes', key: 'dev-eks/orders/Deployment/api',
      kubeContext: 'dev-eks', namespace: 'orders', kind: 'Deployment', name: 'api', associationSource: 'manual',
    });

    const created = await subject.genericRequest(`/applications/${application.id}/architecture-link/project`, {
      profile: 'local', method: 'POST',
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.project.profileId, 'local');
    assert.equal(created.body.graph.document.nodes[0].namespace, 'orders');
    assert.equal(created.body.graph.document.nodes[0].kubeContext, 'dev-eks');

    const registry = await subject.genericRequest(`/applications/${application.id}/registry`, { profile: 'local' });
    assert.equal(registry.status, 200);
    assert.deepEqual(registry.body.resources[0].sources.sort(), ['apm_resource', 'architecture_node']);
    assert.equal(registry.body.syncStatus.divergentResourceCount, 0);
  } finally {
    await subject.close();
  }
});

test('API reconciles linked resources and relationships into one shared registry', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'checkout', region: 'us-east-1' },
    });
    const applicationId = application.body.id;
    const lambda = await subject.request(`/applications/${applicationId}/resources`, {
      method: 'POST',
      body: { type: 'lambda', key: 'arn:aws:lambda:us-east-1:123:function:checkout', arn: 'arn:aws:lambda:us-east-1:123:function:checkout', name: 'checkout', associationSource: 'manual' },
    });
    const queue = await subject.request(`/applications/${applicationId}/resources`, {
      method: 'POST',
      body: { type: 'sqs', key: 'arn:aws:sqs:us-east-1:123:checkout', arn: 'arn:aws:sqs:us-east-1:123:checkout', name: 'checkout', associationSource: 'manual' },
    });
    await subject.request(`/applications/${applicationId}/edges`, {
      method: 'POST', body: { sourceResourceId: lambda.body.id, targetResourceId: queue.body.id, relationType: 'depends_on' },
    });
    subject.database.upsertMetricBucket({
      resourceId: lambda.body.id, bucketStart: 1000, metricName: 'invocations_observed', sum: 4, count: 1, source: 'test',
    });
    const project = subject.architectureDatabase.createProject({ profileId: 'local:dev', name: 'checkout-architecture' });
    subject.architectureDatabase.saveGraph(project.id, {
      projectId: project.id,
      nodes: [
        { id: 'node:lambda', name: 'checkout', provider: 'aws', accountId: '123', region: 'us-east-1', resourceType: 'lambda', arn: 'arn:aws:lambda:us-east-1:123:function:checkout' },
        { id: 'node:queue', name: 'checkout', provider: 'aws', accountId: '123', region: 'us-east-1', resourceType: 'sqs', arn: 'arn:aws:sqs:us-east-1:123:checkout' },
        { id: 'node:architecture-worker', name: 'checkout-worker', provider: 'aws', accountId: '123', region: 'us-east-1', resourceType: 'lambda', arn: 'arn:aws:lambda:us-east-1:123:function:checkout-worker' },
      ],
      edges: [{ id: 'edge:checkout', sourceNodeId: 'node:lambda', targetNodeId: 'node:queue', relationType: 'depends_on', status: 'automatic' }],
    }, { expectedRevision: 0 });
    subject.database.updateArchitectureProjectLink(applicationId, project.id);

    const reconciled = await subject.request(`/applications/${applicationId}/registry/reconcile`, { method: 'POST' });
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.resources.length, 3);
    assert.equal(reconciled.body.relationships.length, 1);
    const graph = subject.architectureDatabase.getGraph(project.id);
    assert.ok(graph.document.nodes.every(node => node.registryResourceId));
    assert.ok(graph.document.edges[0].registryRelationshipId);
    assert.equal(subject.database.getOverview(applicationId, { from: 0, to: 2000 }).metrics[0].sum, 4);
    assert.deepEqual(subject.database.listResources(applicationId).map(resource => resource.name).sort(), [
      'checkout', 'checkout', 'checkout-worker',
    ]);
    assert.equal(subject.database.listResources(applicationId).find(resource => resource.name === 'checkout-worker').associationSource, 'architecture');
  } finally {
    await subject.close();
  }
});

test('API treats attaching the same resource twice as an idempotent retry', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    const path = `/applications/${application.body.id}/resources`;
    const resource = {
      type: 'lambda', key: 'arn:aws:lambda:us-east-1:123:function:orders',
      arn: 'arn:aws:lambda:us-east-1:123:function:orders', name: 'orders-api', associationSource: 'manual',
    };

    const first = await subject.request(path, { method: 'POST', body: resource });
    const retry = await subject.request(path, { method: 'POST', body: resource });

    assert.equal(first.status, 201);
    assert.equal(retry.status, 200);
    assert.equal(retry.body.id, first.body.id);
    assert.equal(subject.database.listResources(application.body.id).length, 1);
    assert.equal(subject.database.listRegistryResources(application.body.id).length, 1);
  } finally {
    await subject.close();
  }
});

test('resource attach, update and detach enforce application revisions', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    const resourcePath = `/applications/${application.body.id}/resources`;
    const attached = await subject.request(resourcePath, {
      method: 'POST',
      body: {
        type: 'lambda', key: 'arn:aws:lambda:us-east-1:123:function:orders',
        arn: 'arn:aws:lambda:us-east-1:123:function:orders', name: 'orders-api', expectedRevision: 0,
      },
    });
    assert.equal(attached.status, 201);

    const staleUpdate = await subject.request(`${resourcePath}/${attached.body.id}`, {
      method: 'PATCH', body: { name: 'stale-name', expectedRevision: 0 },
    });
    assert.equal(staleUpdate.status, 409);
    assert.equal(staleUpdate.body.code, 'REVISION_CONFLICT');
    assert.equal(staleUpdate.body.revision, 1);
    assert.equal(subject.database.getResource(attached.body.id).name, 'orders-api');

    const updated = await subject.request(`${resourcePath}/${attached.body.id}`, {
      method: 'PATCH', body: { name: 'orders-api-v2', expectedRevision: 1 },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.name, 'orders-api-v2');

    const detached = await subject.request(`${resourcePath}/${attached.body.id}?expectedRevision=2`, { method: 'DELETE' });
    assert.equal(detached.status, 204);
    assert.equal(subject.database.getResource(attached.body.id), null);
    assert.equal(subject.database.getApplication(application.body.id).revision, 3);
  } finally {
    await subject.close();
  }
});

test('generic Observability route updates local polling for a providerless application', async () => {
  const subject = await fixture();
  try {
    const application = subject.database.createApplication({ name: 'Orders' });
    assert.equal(application.pollingEnabled, false);

    const updated = await subject.genericRequest(`/applications/${application.id}`, {
      method: 'PATCH', body: { pollingEnabled: true },
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.pollingEnabled, true);
    assert.equal(updated.body.revision, application.revision);
    assert.equal(subject.database.getApplication(application.id).pollingEnabled, true);
    assert.equal(subject.taskSyncs, 1);
  } finally {
    await subject.close();
  }
});

test('resource attach records a partial projection failure and succeeds on reconciliation retry', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    const project = subject.architectureDatabase.createProject({ profileId: 'local:dev', name: 'orders-architecture' });
    subject.database.updateArchitectureProjectLink(application.body.id, project.id);
    const originalSaveGraph = subject.architectureDatabase.saveGraph.bind(subject.architectureDatabase);
    subject.architectureDatabase.saveGraph = () => { throw new Error('simulated projection failure'); };

    const attached = await subject.request(`/applications/${application.body.id}/resources`, {
      method: 'POST',
      body: {
        type: 'lambda', key: 'arn:aws:lambda:us-east-1:123:function:orders',
        arn: 'arn:aws:lambda:us-east-1:123:function:orders', name: 'orders-api',
      },
    });
    assert.equal(attached.status, 500);
    assert.equal(subject.database.listResources(application.body.id).length, 1);
    assert.equal(subject.database.getRegistrySyncStatus(application.body.id).lastError, 'simulated projection failure');

    subject.architectureDatabase.saveGraph = originalSaveGraph;
    const retried = await subject.request(`/applications/${application.body.id}/registry/reconcile`, { method: 'POST' });
    assert.equal(retried.status, 200);
    assert.equal(retried.body.syncStatus.lastError, null);
    assert.deepEqual(retried.body.resources[0].sources.sort(), ['apm_resource', 'architecture_node']);
  } finally {
    await subject.close();
  }
});

test('detaching a resource preserves its Architecture node without restoring application membership', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    const project = subject.architectureDatabase.createProject({ profileId: 'local:dev', name: 'orders-architecture' });
    subject.database.updateArchitectureProjectLink(application.body.id, project.id);
    const resourcePath = `/applications/${application.body.id}/resources`;
    const payload = {
      type: 'lambda', key: 'arn:aws:lambda:us-east-1:123:function:orders',
      arn: 'arn:aws:lambda:us-east-1:123:function:orders', name: 'orders-api',
    };
    const attached = await subject.request(resourcePath, { method: 'POST', body: payload });
    assert.equal(attached.status, 201);
    assert.equal(subject.database.listRegistryResources(application.body.id).length, 1);
    const graph = subject.architectureDatabase.getGraph(project.id);
    subject.architectureDatabase.saveGraph(project.id, {
      ...graph.document,
      nodes: [...graph.document.nodes, {
        id: 'orders-queue', name: 'orders-queue', provider: 'aws', resourceType: 'sqs',
        nativeId: 'arn:aws:sqs:us-east-1:123:orders', arn: 'arn:aws:sqs:us-east-1:123:orders',
        accountId: '123', region: 'us-east-1',
      }],
      edges: [{
        id: 'orders-depends-on-queue', sourceNodeId: graph.document.nodes[0].id,
        targetNodeId: 'orders-queue', relationType: 'depends_on', status: 'manual', decision: 'accepted',
      }],
    }, { expectedRevision: graph.revision });
    await subject.request(`/applications/${application.body.id}/registry/reconcile`, { method: 'POST' });

    const detached = await subject.request(`${resourcePath}/${attached.body.id}`, { method: 'DELETE' });
    assert.equal(detached.status, 204);
    assert.equal(subject.database.getResource(attached.body.id), null);
    const remainingRegistryResources = subject.database.listRegistryResources(application.body.id);
    assert.equal(remainingRegistryResources.length, 1);
    assert.equal(remainingRegistryResources[0].displayName, 'orders-queue');
    const graphAfterDetach = subject.architectureDatabase.getGraph(project.id).document;
    assert.equal(graphAfterDetach.nodes.length, 2, 'detaching membership must not remove the diagram node');
    const detachedNode = graphAfterDetach.nodes.find(node => node.id === `apm-resource:${attached.body.id}`);
    assert.ok(detachedNode);
    assert.equal(detachedNode.registryResourceId, undefined);
    assert.equal(graphAfterDetach.edges[0].status, 'manual');
    assert.equal(graphAfterDetach.edges[0].decision, 'accepted');
    assert.equal(graphAfterDetach.edges[0].registryRelationshipId, undefined);

    const repeatedDetach = await subject.request(`${resourcePath}/${attached.body.id}`, { method: 'DELETE' });
    assert.equal(repeatedDetach.status, 204);

    const reattached = await subject.request(resourcePath, { method: 'POST', body: payload });
    assert.equal(reattached.status, 201);
    assert.equal(subject.database.listRegistryResources(application.body.id).length, 2);
    assert.equal(subject.architectureDatabase.getGraph(project.id).document.nodes.length, 2);
  } finally {
    await subject.close();
  }
});

test('Architecture lets a verified scope profile create and list projects for a providerless application', async () => {
  const subject = await fixture();
  try {
    const application = subject.database.createApplication({ name: 'Checkout' });
    const scope = normalizeScope({ provider: 'aws', scopeId: '123456789012', location: 'us-east-1' });
    subject.database.addApplicationScope(application.id, scope);
    subject.database.setScopeBinding(application.id, scope.key, {
      profileId: 'local:dev', status: 'verified', verifiedIdentity: '123456789012',
    });

    const visibleApplications = await subject.architectureRequest('/applications');
    assert.equal(visibleApplications.status, 200);
    assert.ok(visibleApplications.body.some(item => item.id === application.id));

    const created = await subject.architectureRequest('/projects', {
      method: 'POST', body: { name: 'Checkout view', applicationId: application.id },
    });
    assert.equal(created.status, 201);
    const linkedProjects = await subject.architectureRequest(`/projects?applicationId=${application.id}`);
    assert.deepEqual(linkedProjects.body.map(project => project.id), [created.body.id]);
    const linkedApplications = await subject.architectureRequest(`/projects/${created.body.id}/applications`);
    assert.ok(linkedApplications.body.some(item => item.id === application.id));

    const addedNode = await subject.architectureRequest(`/projects/${created.body.id}/operations`, {
      method: 'POST',
      body: {
        expectedRevision: 0,
        operation: {
          type: 'node.upsert',
          value: {
            id: 'checkout-lambda', name: 'checkout', provider: 'aws', resourceType: 'lambda',
            nativeId: 'arn:aws:lambda:us-east-1:123456789012:function:checkout',
            arn: 'arn:aws:lambda:us-east-1:123456789012:function:checkout',
            accountId: '123456789012', region: 'us-east-1',
          },
        },
      },
    });
    assert.equal(addedNode.status, 200);
    assert.equal(subject.database.listRegistryResources(application.id).length, 1);
    assert.deepEqual(subject.database.listRegistryResources(application.id)[0].sources.sort(), ['apm_resource', 'architecture_node']);
  } finally {
    await subject.close();
  }
});

test('API resolves a Kubernetes workload to one shared registry resource whether observed via APM or discovered by Architecture', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    const applicationId = application.body.id;
    await subject.request(`/applications/${applicationId}/resources`, {
      method: 'POST',
      body: {
        type: 'kubernetes', key: 'orders-eks/orders/Deployment/authv1', kubeContext: 'orders-eks',
        namespace: 'orders', kind: 'Deployment', name: 'authv1', associationSource: 'manual',
      },
    });
    const project = subject.architectureDatabase.createProject({ profileId: 'local:dev', name: 'orders-architecture' });
    subject.architectureDatabase.saveGraph(project.id, {
      projectId: project.id,
      nodes: [{
        id: 'kubernetes:deploy-authv1', name: 'authv1', provider: 'kubernetes', resourceType: 'deployment', kind: 'Deployment',
        kubeContext: 'orders-eks', namespace: 'orders', nativeId: 'uid-1234',
        discoveryKey: 'orders-eks/orders/Deployment/authv1',
      }],
      edges: [],
    }, { expectedRevision: 0 });
    subject.database.updateArchitectureProjectLink(applicationId, project.id);

    const reconciled = await subject.request(`/applications/${applicationId}/registry/reconcile`, { method: 'POST' });
    assert.equal(reconciled.status, 200);

    const apmResources = subject.database.listResources(applicationId);
    assert.equal(apmResources.length, 1, 'the manually observed and Architecture-discovered workload must not duplicate');
    assert.equal(apmResources[0].associationSource, 'manual');

    const registryResources = subject.database.listRegistryResources(applicationId);
    assert.equal(registryResources.length, 1);
    assert.deepEqual(registryResources[0].sources.sort(), ['apm_resource', 'architecture_node']);
  } finally {
    await subject.close();
  }
});

test('API lets Observability accept a discovered relationship without opening Architecture', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    const applicationId = application.body.id;
    const project = subject.architectureDatabase.createProject({ profileId: 'local:dev', name: 'orders-architecture' });
    subject.architectureDatabase.saveGraph(project.id, {
      projectId: project.id,
      nodes: [
        { id: 'k8s:svc', name: 'api', provider: 'kubernetes', resourceType: 'service', kind: 'Service', kubeContext: 'eks', namespace: 'orders', nativeId: 'uid-svc' },
        { id: 'k8s:pod', name: 'api-1', provider: 'kubernetes', resourceType: 'pod', kind: 'Pod', kubeContext: 'eks', namespace: 'orders', nativeId: 'uid-pod' },
      ],
      // Inferred from naming, so it stays pending review rather than being auto-confirmed.
      edges: [{ id: 'edge-1', sourceNodeId: 'k8s:svc', targetNodeId: 'k8s:pod', relationType: 'calls', status: 'suggested', confidence: 0.75 }],
    }, { expectedRevision: 0 });
    subject.database.updateArchitectureProjectLink(applicationId, project.id);
    await subject.request(`/applications/${applicationId}/registry/reconcile`, { method: 'POST' });

    const registry = await subject.request(`/applications/${applicationId}/registry`);
    const pending = registry.body.relationships.find(item => item.divergent);
    assert.ok(pending, 'the suggested relationship must be listed as pending review');
    // The review table needs to name both ends; the registry rows only store ids.
    assert.equal(pending.sourceName, 'api');
    assert.equal(pending.targetName, 'api-1');

    const reviewed = await subject.request(`/applications/${applicationId}/registry/relationships/${pending.id}/review`, {
      method: 'POST', body: { decision: 'accept' },
    });
    assert.equal(reviewed.status, 200);
    assert.equal(reviewed.body.syncStatus.divergentRelationshipCount, 0);
    // Recorded as a change plan like agent changes (#329): readable by get_application_change.
    const reviewPlan = subject.database.getChangePlan(reviewed.body.change.planId);
    assert.equal(reviewPlan.operation, 'relationship.review');
    assert.equal(reviewPlan.status, 'applied');
    assert.deepEqual(reviewPlan.input, { relationshipId: pending.id, decision: 'accept' });

    // Accepting from Observability must be the same decision the Architecture canvas records.
    const edge = subject.architectureDatabase.getGraph(project.id).document.edges[0];
    assert.equal(edge.status, 'manual');
    assert.equal(edge.decision, 'accepted');
  } finally {
    await subject.close();
  }
});

test('reconciling auto-confirms declared relationships already in the graph, without re-importing', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    const applicationId = application.body.id;
    const project = subject.architectureDatabase.createProject({ profileId: 'local:dev', name: 'orders-architecture' });
    subject.architectureDatabase.saveGraph(project.id, {
      projectId: project.id,
      nodes: [
        { id: 'k8s:ing', name: 'public', provider: 'kubernetes', resourceType: 'ingress', kind: 'Ingress', kubeContext: 'eks', namespace: 'orders', nativeId: 'uid-ing' },
        { id: 'k8s:svc', name: 'api', provider: 'kubernetes', resourceType: 'service', kind: 'Service', kubeContext: 'eks', namespace: 'orders', nativeId: 'uid-svc' },
        { id: 'k8s:pod', name: 'api-1', provider: 'kubernetes', resourceType: 'pod', kind: 'Pod', kubeContext: 'eks', namespace: 'orders', nativeId: 'uid-pod' },
      ],
      edges: [
        // The Ingress declares this Service in its own spec: a fact, not a guess.
        { id: 'edge-declared', sourceNodeId: 'k8s:ing', targetNodeId: 'k8s:svc', relationType: 'routes_to', status: 'suggested', confidence: 1 },
        // Inferred from a name found in an environment variable.
        { id: 'edge-inferred', sourceNodeId: 'k8s:svc', targetNodeId: 'k8s:pod', relationType: 'calls', status: 'suggested', confidence: 0.75 },
      ],
    }, { expectedRevision: 0 });
    subject.database.updateArchitectureProjectLink(applicationId, project.id);

    const reconciled = await subject.request(`/applications/${applicationId}/registry/reconcile`, { method: 'POST' });
    assert.equal(reconciled.status, 200);
    assert.equal(reconciled.body.syncStatus.divergentRelationshipCount, 1, 'only the inferred relationship still needs review');

    const edges = subject.architectureDatabase.getGraph(project.id).document.edges;
    assert.equal(edges.find(edge => edge.id === 'edge-declared').status, 'automatic');
    assert.equal(edges.find(edge => edge.id === 'edge-inferred').status, 'suggested');
  } finally {
    await subject.close();
  }
});

test('API annotates registry resources and relationships with correlatable/divergent flags', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    const applicationId = application.body.id;
    // No linked Architecture project: a correlatable type (lambda) observed only by APM has nothing
    // to correlate against, so it must show up as genuinely divergent.
    await subject.request(`/applications/${applicationId}/resources`, {
      method: 'POST',
      body: { type: 'lambda', key: 'arn:aws:lambda:us-east-1:123:function:worker', arn: 'arn:aws:lambda:us-east-1:123:function:worker', name: 'worker', associationSource: 'manual' },
    });

    const registry = await subject.request(`/applications/${applicationId}/registry`);
    assert.equal(registry.status, 200);
    const lambdaResource = registry.body.resources.find(resource => resource.resourceType === 'lambda');
    assert.equal(lambdaResource.correlatable, true);
    assert.equal(lambdaResource.divergent, true);
  } finally {
    await subject.close();
  }
});

test('API seeds Architecture with Kubernetes kinds and reconciles later APM membership automatically', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders-kubernetes', region: 'us-east-1' },
    });
    const applicationId = application.body.id;
    await subject.request(`/applications/${applicationId}/resources`, {
      method: 'POST',
      body: { type: 'kubernetes', key: 'orders-eks/orders/Deployment/api', kubeContext: 'orders-eks', namespace: 'orders', kind: 'Deployment', name: 'api', associationSource: 'manual' },
    });
    const created = await subject.request(`/applications/${applicationId}/architecture-link/project`, { method: 'POST' });
    assert.equal(created.status, 201);
    assert.equal(created.body.graph.document.nodes[0].resourceType, 'deployment');
    assert.equal(created.body.graph.document.nodes[0].kubeContext, 'orders-eks');

    const added = await subject.request(`/applications/${applicationId}/resources`, {
      method: 'POST',
      body: { type: 'kubernetes', key: 'orders-eks/orders/Service/api', kubeContext: 'orders-eks', namespace: 'orders', kind: 'Service', name: 'api', associationSource: 'manual' },
    });
    assert.equal(added.status, 201);
    assert.equal(subject.database.listRegistryResources(applicationId).length, 2);
  } finally {
    await subject.close();
  }
});

test('APM changes automatically project compatible resources into an existing Architecture view', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'serverless', region: 'us-east-1' },
    });
    const project = await subject.architectureRequest('/projects', {
      method: 'POST', body: { name: 'serverless-architecture' },
    });
    const linked = await subject.request(`/applications/${application.body.id}/architecture-link`, {
      method: 'PATCH', body: { projectId: project.body.id },
    });
    assert.equal(linked.status, 200);

    const added = await subject.request(`/applications/${application.body.id}/resources`, {
      method: 'POST',
      body: {
        type: 'lambda', key: 'arn:aws:lambda:us-east-1:123456789012:function:serverless',
        arn: 'arn:aws:lambda:us-east-1:123456789012:function:serverless', name: 'serverless',
        associationSource: 'manual',
      },
    });
    assert.equal(added.status, 201);
    const graph = await subject.architectureRequest(`/projects/${project.body.id}/graph`);
    assert.equal(graph.body.document.nodes.length, 1);
    assert.equal(graph.body.document.nodes[0].resourceType, 'lambda');
    assert.equal(graph.body.document.nodes[0].arn, added.body.arn);
  } finally {
    await subject.close();
  }
});

test('Architecture changes automatically project observable resources into the linked APM application', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'platform', region: 'us-east-1' },
    });
    const project = await subject.architectureRequest('/projects', {
      method: 'POST', body: { name: 'platform-architecture', applicationId: application.body.id },
    });
    assert.equal(project.status, 201);

    const updated = await subject.architectureRequest(`/projects/${project.body.id}/operations`, {
      method: 'POST',
      body: {
        expectedRevision: 0,
        operation: {
          type: 'node.upsert',
          value: {
            id: 'kube:platform-api', name: 'platform-api', provider: 'kubernetes',
            resourceType: 'deployment', kind: 'Deployment', nativeId: 'eks-dev/platform/Deployment/platform-api',
            kubeContext: 'eks-dev', namespace: 'platform',
          },
        },
      },
    });
    assert.equal(updated.status, 200);

    const resources = subject.database.listResources(application.body.id);
    assert.equal(resources.length, 1);
    assert.deepEqual(resources[0], {
      ...resources[0], type: 'kubernetes', kind: 'Deployment', name: 'platform-api',
      associationSource: 'architecture', kubeContext: 'eks-dev', namespace: 'platform',
    });
  } finally {
    await subject.close();
  }
});

test('Architecture reconciles legacy AWS nodes without an explicit provider', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'syn agent-call', provider: 'aws', region: 'us-east-1' },
    });
    const project = await subject.architectureRequest('/projects', {
      method: 'POST', body: { name: 'syn-agent-call-architecture', applicationId: application.body.id },
    });
    assert.equal(project.status, 201);

    const updated = await subject.architectureRequest(`/projects/${project.body.id}/operations`, {
      method: 'POST',
      body: {
        expectedRevision: 0,
        operation: {
          type: 'node.upsert',
          value: {
            id: 'aws:agent-call', name: 'agent-call', resourceType: 'lambda',
            arn: 'arn:aws:lambda:us-east-1:123456789012:function:agent-call',
          },
        },
      },
    });
    assert.equal(updated.status, 200);

    const resources = subject.database.listResources(application.body.id);
    assert.equal(resources.length, 1);
    assert.equal(resources[0].provider, 'aws');
    assert.equal(resources[0].type, 'lambda');
    assert.equal(resources[0].name, 'agent-call');
    assert.equal(subject.database.listRegistryResources(application.body.id).length, 1);
  } finally {
    await subject.close();
  }
});

test('Architecture loads and creates the linked project by KUA Application context', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'application-first', environment: 'prod', team: 'platform', region: 'us-east-1' },
    });
    const applicationId = application.body.id;

    const catalog = await subject.architectureRequest('/applications');
    assert.equal(catalog.status, 200);
    assert.deepEqual(catalog.body.map(item => item.id), [applicationId]);

    const before = await subject.architectureRequest(`/projects?applicationId=${applicationId}`);
    assert.equal(before.status, 200);
    assert.deepEqual(before.body, []);

    const created = await subject.architectureRequest('/projects', {
      method: 'POST', body: { applicationId, name: 'application-first-architecture' },
    });
    assert.equal(created.status, 201);
    assert.equal(subject.database.getApplication(applicationId).architectureProjectId, created.body.id);

    const after = await subject.architectureRequest(`/projects?applicationId=${applicationId}`);
    assert.deepEqual(after.body.map(project => project.id), [created.body.id]);
    const linked = await subject.architectureRequest(`/projects/${created.body.id}/application`);
    assert.equal(linked.body.application.id, applicationId);
    assert.equal(linked.body.application.team, 'platform');
  } finally {
    await subject.close();
  }
});

test('Architecture exposes a cross-provider application catalog before profile selection', async () => {
  const subject = await fixture();
  try {
    const awsApplication = await subject.request('/applications', {
      method: 'POST', body: { name: 'aws-app', region: 'us-east-1' },
    });
    const kubeApplication = subject.database.createApplication({
      provider: 'kubernetes', profileId: 'local:kube', name: 'kube-app', region: 'cluster',
    });

    const catalog = await subject.architectureCatalogRequest('/applications/catalog');
    assert.equal(catalog.status, 200);
    assert.deepEqual(catalog.body.map(item => item.id), [awsApplication.body.id, kubeApplication.id]);
    assert.deepEqual(catalog.body.map(item => item.provider), ['aws', 'kubernetes']);
  } finally {
    await subject.close();
  }
});

test('API returns a read-only profile-scoped Kubernetes adapter preview', async () => {
  const calls = [];
  const subject = await fixture({
    kubernetesAdapter: {
      async preview(input) {
        calls.push(input);
        return {
          sources: [{ id: 'kubernetes:context:dev', context: 'dev' }],
          nodes: [{ id: 'kubernetes:pod', nativeId: 'pod-uid' }],
          relationships: [], health: [{ context: 'dev', status: 'healthy' }], capabilities: [], failures: [],
        };
      },
    },
  });
  try {
    const application = await subject.request('/applications', {
      method: 'POST', body: { name: 'orders', region: 'us-east-1' },
    });
    const preview = await subject.request(`/applications/${application.body.id}/discovery/kubernetes/preview`, {
      method: 'POST', body: { contexts: ['dev'], namespaces: ['orders'] },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.profileId, 'local:dev');
    assert.equal(preview.body.sources[0].profileId, 'local:dev');
    assert.deepEqual(calls, [{ provider: 'aws', contexts: ['dev'], namespaces: ['orders'] }]);
    assert.equal(subject.database.listResources(application.body.id).length, 0);
  } finally {
    await subject.close();
  }
});

test('API lists Kubernetes contexts before a targeted preview', async () => {
  const subject = await fixture({
    kubernetesAdapter: { listContexts: ({ provider }) => [{ id: `${provider}-cluster`, name: 'orders-eks' }] },
  });
  try {
    const application = await subject.request('/applications', { method: 'POST', body: { name: 'orders', region: 'us-east-1' } });
    const contexts = await subject.request(`/applications/${application.body.id}/discovery/kubernetes/contexts`);
    assert.equal(contexts.status, 200);
    assert.deepEqual(contexts.body.contexts, [{ id: 'aws-cluster', name: 'orders-eks' }]);
  } finally {
    await subject.close();
  }
});

test('cached log groups feed the intelligent topology with observed findings and reviewable suggestions', async () => {
  const subject = await fixture();
  try {
    const application = await subject.request('/applications', { method: 'POST', body: { name: 'orders', region: 'us-east-1' } });
    const applicationId = application.body.id;
    for (const body of [
      { type: 'lambda', key: 'arn:aws:lambda:us-east-1:111111111111:function:orders-api', arn: 'arn:aws:lambda:us-east-1:111111111111:function:orders-api', name: 'orders-api', associationSource: 'manual' },
      { type: 'sqs', key: 'arn:aws:sqs:us-east-1:111111111111:orders-queue', arn: 'arn:aws:sqs:us-east-1:111111111111:orders-queue', name: 'orders-queue', associationSource: 'manual' },
      { type: 'lambda', key: 'arn:aws:lambda:us-east-1:111111111111:function:billing', arn: 'arn:aws:lambda:us-east-1:111111111111:function:billing', name: 'billing', associationSource: 'manual' },
    ]) assert.equal((await subject.request(`/applications/${applicationId}/resources`, { method: 'POST', body })).status, 201);

    const now = Date.now();
    const scope = { profileId: 'local:dev', region: 'us-east-1', logGroup: '/aws/lambda/orders-api' };
    subject.logCache.enable(scope);
    await subject.logCache.ingest({ ...scope, events: [
      ...[1, 2, 3, 4].map(i => ({ eventId: `e${i}`, timestamp: now - i * 60000, message: `ERROR timeout sending to https://sqs.us-east-1.amazonaws.com/111111111111/orders-queue after ${i}000 ms token=abc${i}` })),
      { eventId: 'ok', timestamp: now - 1000, message: 'INFO processed order' },
    ] });

    const topology = await subject.request(`/applications/${applicationId}/topology`);
    assert.equal(topology.status, 200);
    const { analysis } = topology.body;
    const codes = analysis.findings.map(finding => finding.code);
    assert.ok(codes.includes('log_error_rate_high'));
    assert.ok(codes.includes('log_recurring_errors'));
    assert.ok(codes.includes('log_failure_keywords'));
    assert.ok(codes.includes('logs_not_cached'), 'billing has no cached logs');
    const signal = analysis.logs.signals[0];
    assert.equal(signal.last24h.events, 5);
    assert.equal(signal.last24h.errors, 4);
    assert.doesNotMatch(signal.recurringErrors[0].sample, /abc1/, 'samples are sanitized');
    const queue = topology.body.resources.find(resource => resource.name === 'orders-queue');
    const suggestion = analysis.suggestions.find(item => item.targetResourceId === queue.id);
    assert.equal(suggestion.relationType, 'sends_to');
    assert.equal(suggestion.confirmed, false);
    assert.equal(suggestion.evidence[0].type, 'observed_log_reference');
    assert.deepEqual(topology.body.edges, [], 'observed evidence never creates edges');
  } finally {
    await subject.close();
  }
});

test('a CloudFormation stack links to an application once and is found from the stack', async () => {
  const previews = [];
  const deploymentReader = {
    async listDeployments() { return { stacks: [] }; },
    async preview({ stackNames, region }) {
      previews.push({ stackNames, region });
      return { resources: [
        { type: 'lambda', key: 'arn:aws:lambda:us-east-1:111111111111:function:orders-fn', arn: 'arn:aws:lambda:us-east-1:111111111111:function:orders-fn', name: 'orders-fn', service: '', kind: 'AWS::Lambda::Function', stackName: 'orders' },
        { type: 'sqs', key: 'arn:aws:sqs:us-east-1:111111111111:orders-q', arn: 'arn:aws:sqs:us-east-1:111111111111:orders-q', name: 'orders-q', service: '', kind: 'AWS::SQS::Queue', stackName: 'orders' },
      ] };
    },
  };
  const subject = await fixture({ deploymentReader });
  try {
    const application = await subject.request('/applications', { method: 'POST', body: { name: 'orders', region: 'us-east-1' } });
    const id = application.body.id;
    const first = await subject.request(`/applications/${id}/link-stack`, { method: 'POST', body: { stackName: 'orders', region: 'us-east-1' } });
    assert.equal(first.status, 200);
    assert.equal(first.body.added, 2);
    assert.equal(subject.database.listResources(id).find(r => r.name === 'orders-fn').logGroup, '/aws/lambda/orders-fn');
    const again = await subject.request(`/applications/${id}/link-stack`, { method: 'POST', body: { stackName: 'orders', region: 'us-east-1' } });
    assert.deepEqual([again.body.added, again.body.alreadyLinked], [0, 2]);
    assert.equal(subject.database.listResources(id).length, 2);

    // Through the common membership service (#150): a stale revision writes nothing, and linking
    // the stack again brings back a resource the user had detached.
    const stale = await subject.request(`/applications/${id}/link-stack`, { method: 'POST', body: { stackName: 'orders', region: 'us-east-1', expectedRevision: 0 } });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'REVISION_CONFLICT');
    const queue = subject.database.listResources(id).find(r => r.name === 'orders-q');
    assert.equal((await subject.request(`/applications/${id}/resources/${queue.id}`, { method: 'DELETE' })).status, 204);
    assert.equal(subject.database.listRegistryDetachmentKeys(id).length, 1);
    const relinked = await subject.request(`/applications/${id}/link-stack`, { method: 'POST', body: { stackName: 'orders', region: 'us-east-1' } });
    assert.equal(relinked.body.added, 1);
    assert.equal(subject.database.listRegistryDetachmentKeys(id).length, 0);

    const links = await subject.request('/stack-applications?stackName=orders&region=us-east-1');
    assert.equal(links.body.linkable, 2);
    assert.deepEqual(links.body.applications.map(a => [a.name, a.matched]), [['orders', 2]]);
    assert.equal((await subject.request('/stack-applications?stackName=1bad')).status, 400);
    assert.ok(subject.auditEvents.some(event => event.action === 'CloudFormation stack linked'));
  } finally {
    await subject.close();
  }
});

test('API returns the product advisor of an application, scoped by profile', async () => {
  const subject = await fixture();
  try {
    const created = await subject.request('/applications', {
      method: 'POST',
      body: { name: 'checkout', region: 'us-east-1', environment: 'production' },
    });
    // Free plan: only the counts of the Advisor (it is a Pro feature). Set explicitly:
    // without KUA_PLAN the plan would come from the account linked on this computer.
    const previousPlan = process.env.KUA_PLAN;
    process.env.KUA_PLAN = 'free';
    const locked = await subject.architectureRequest(`/applications/${created.body.id}/advisor`);
    assert.equal(locked.status, 200);
    assert.equal(locked.body.locked, true);
    assert.equal(locked.body.required, 'pro');
    assert.deepEqual(locked.body.findings, []);
    assert.ok(locked.body.totals.findings >= 5);

    process.env.KUA_PLAN = 'pro';
    let advisor;
    try {
      advisor = await subject.architectureRequest(`/applications/${created.body.id}/advisor`);
    } finally {
      if (previousPlan === undefined) delete process.env.KUA_PLAN; else process.env.KUA_PLAN = previousPlan;
    }
    assert.equal(advisor.status, 200);
    assert.deepEqual(advisor.body.categories, ['product']);
    const ids = advisor.body.findings.map(finding => finding.id);
    for (const id of ['product.no_owner', 'product.no_staging', 'product.no_resources', 'product.default_slos', 'product.no_architecture']) {
      assert.ok(ids.includes(id), `expected ${id}`);
    }
    const otherProfile = await subject.architectureRequest(`/applications/${created.body.id}/advisor`, { profile: 'local:other' });
    assert.equal(otherProfile.status, 404);
  } finally {
    await subject.close();
  }
});

test('product advisor reads cached AWS and Kubernetes logs from each resource scope', async () => {
  const previousPlan = process.env.KUA_PLAN;
  process.env.KUA_PLAN = 'pro';
  let subject;
  try {
    subject = await fixture();
    const application = subject.database.createApplication({ name: 'checkout', environment: 'production', thresholds: { errorRatePercent: 2 } });
    const awsScope = normalizeScope({ provider: 'aws', scopeId: '111111111111', location: 'us-east-1' });
    const kubeScope = normalizeScope({ provider: 'kubernetes', scopeId: 'orders-prod' });
    subject.database.addApplicationScope(application.id, awsScope);
    subject.database.addApplicationScope(application.id, kubeScope);
    subject.database.setScopeBinding(application.id, awsScope.key, { profileId: 'aws:production', status: 'verified' });
    subject.database.setScopeBinding(application.id, kubeScope.key, { profileId: 'kube:production', status: 'verified' });
    subject.database.addResource(application.id, {
      type: 'lambda', key: 'arn:aws:lambda:us-east-1:111111111111:function:checkout-api',
      arn: 'arn:aws:lambda:us-east-1:111111111111:function:checkout-api', name: 'checkout-api',
    });
    subject.database.addResource(application.id, {
      type: 'kubernetes', key: 'orders-prod/payments/deployment/orders-worker',
      kubeContext: 'orders-prod', namespace: 'payments', kind: 'Deployment', name: 'orders-worker',
    });
    new ApplicationRegistryService({ database: subject.database, architectureDatabase: subject.architectureDatabase }).reconcile(application);
    new PostureStore(subject.database.db).cacheLatest('aws:aws:production:us-east-1', buildReport([
      check({ id: 'aws.public_ip', category: 'security', severity: 'high' }, [
        { kind: 'Lambda', name: 'checkout-api', detail: 'public endpoint' },
        { kind: 'Lambda', name: 'unregistered-function' },
      ]),
    ], { now: Date.now() }));

    const now = Date.now();
    const groups = [
      { profileId: 'aws:production', region: 'us-east-1', logGroup: '/aws/lambda/checkout-api' },
      { profileId: 'k8s:orders-prod', region: 'payments', logGroup: 'payments/deployments/orders-worker' },
    ];
    for (const scope of groups) {
      subject.logCache.enable(scope);
      await subject.logCache.ingest({ ...scope, events: [
        ...[1, 2, 3, 4].map(index => ({ eventId: `${scope.profileId}-${index}`, timestamp: now - index * 1000, message: 'ERROR timeout processing checkout' })),
        { eventId: `${scope.profileId}-ok`, timestamp: now - 500, message: 'INFO checkout completed' },
      ] });
      await subject.logCache.syncGroup({
        ...scope,
        client: { async send() { return { events: [] }; } },
        FilterLogEventsCommand: class { constructor(input) { this.input = input; } },
      });
    }

    const history = await subject.genericRequest(`/applications/${application.id}/log-series?from=${now - 24 * 60 * 60 * 1000}&to=${now}`);
    assert.equal(history.status, 200);
    assert.equal(history.body.coverage.sources.length, 2);
    assert.ok(history.body.points.some(point => point.errorRatePercent === 80));

    const overview = await subject.genericRequest(`/applications/${application.id}/overview`);
    assert.equal(overview.body.health.status, 'degraded');
    assert.ok(overview.body.health.signals.some(signal => signal.metric === 'logErrorRatePercent'));

    const advisor = await subject.architectureRequest(`/applications/${application.id}/advisor`, { profile: 'aws:production' });
    assert.equal(advisor.status, 200);
    const highRate = advisor.body.findings.find(finding => finding.id === 'product.resource_log_rate_high');
    assert.deepEqual(highRate.resources.map(resource => resource.name).sort(), ['checkout-api', 'orders-worker']);
    const recurring = advisor.body.findings.find(finding => finding.id === 'product.resource_recurring_log_errors');
    assert.deepEqual(recurring.resources.map(resource => resource.name).sort(), ['checkout-api', 'orders-worker']);
    const breached = advisor.body.findings.find(finding => finding.id === 'product.slo_breached');
    assert.ok(breached?.resources.some(resource => resource.name === 'Log error rate' && resource.detail === '80 vs ≤ 5'), JSON.stringify(breached));
    assert.ok(advisor.body.errorBudget.objectives.some(objective => objective.source === 'logs' && objective.burnRate > 1));
    assert.deepEqual(advisor.body.technical.findings[0].resources.map(resource => resource.name), ['checkout-api']);
    assert.equal(advisor.body.technical.dora.available, false);
    assert.ok(advisor.body.recommendations.some(item => item.id === 'error_budget_and_technical_risk'));
  } finally {
    await subject?.close();
    if (previousPlan === undefined) delete process.env.KUA_PLAN;
    else process.env.KUA_PLAN = previousPlan;
  }
});

// DORA (#96): frequency, lead time and change failure rate from the GitHub CI/CD reader (#238).
test('the product advisor computes DORA metrics when the application syncs with GitHub', async () => {
  const previousPlan = process.env.KUA_PLAN;
  process.env.KUA_PLAN = 'pro';
  let subject;
  try {
    const { createGithubCicd } = require('../lib/kua/githubCicd');
    const deployAt = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
    const commitAt = new Date(deployAt.getTime() - 2 * 60 * 60 * 1000);
    const run = (id, conclusion, at) => ({
      id, run_number: id, name: 'Deploy production', status: 'completed', conclusion,
      head_sha: `sha-${id}`, head_branch: 'main', updated_at: at.toISOString(),
      head_commit: { message: 'feat: checkout', author: { name: 'Ana' }, timestamp: commitAt.toISOString() },
      triggering_actor: { login: 'ana' },
      html_url: `https://github.com/acme/api/actions/runs/${id}`,
    });
    const github = createGithubCicd({ client: {
      async user() { return { login: 'ana' }; },
      async workflowRuns() {
        return { workflow_runs: [run(7, 'success', deployAt), run(6, 'failure', new Date(deployAt.getTime() - 3600000))] };
      },
      async deployments() { return []; },
    } });
    subject = await fixture({ githubCicd: github });
    const created = await subject.request('/applications', {
      method: 'POST',
      body: { name: 'checkout', region: 'us-east-1', environment: 'production' },
    });

    // Without the GitHub sync turned on, DORA stays unavailable.
    const before = await subject.architectureRequest(`/applications/${created.body.id}/advisor`);
    assert.equal(before.body.technical.dora.available, false);
    assert.equal(before.body.technical.dora.reason, 'deployment_history_unavailable');

    github.configure(created.body.id, { enabled: true, repositories: ['acme/api'] });
    const advisor = await subject.architectureRequest(`/applications/${created.body.id}/advisor`);
    assert.equal(advisor.status, 200);
    const dora = advisor.body.technical.dora;
    assert.equal(dora.available, true);
    assert.equal(dora.source, 'github.cicd');
    assert.deepEqual(dora.repositories, ['acme/api']);
    assert.equal(dora.deploys, 1);
    assert.equal(dora.leadTimeHours, 2);
    assert.equal(dora.leadTimeSamples, 1);
    assert.equal(dora.changeRuns, 2);
    assert.equal(dora.changeFailures, 1);
    assert.equal(dora.changeFailureRatePercent, 50);
  } finally {
    await subject?.close();
    if (previousPlan === undefined) delete process.env.KUA_PLAN;
    else process.env.KUA_PLAN = previousPlan;
  }
});

test('an application without provider is read through the generic routes by local or a verified scope profile', async () => {
  const { normalizeScope } = require('../lib/kua/applicationContract');
  const subject = await fixture();
  try {
    const application = subject.database.createApplication({ name: 'App360', environment: 'dev' });
    const kube = normalizeScope({ provider: 'kubernetes', scopeId: 'desarrollo' });
    subject.database.addApplicationScope(application.id, kube);
    subject.database.setScopeBinding(application.id, kube.key, { profileId: 'arn:aws:eks:us-east-1:073746111526:cluster/EKS130-360-Dev', status: 'verified' });
    subject.database.addResource(application.id, { type: 'kubernetes', key: 'desarrollo/api/deployment/api', kubeContext: 'arn:aws:eks:us-east-1:073746111526:cluster/EKS130-360-Dev', namespace: 'api', kind: 'Deployment', name: 'api' });

    const listed = await subject.genericRequest('/applications');
    assert.ok(listed.body.some(item => item.id === application.id));
    assert.equal((await subject.genericRequest(`/applications/${application.id}/topology`)).body.resources.length, 1);
    assert.equal((await subject.genericRequest(`/applications/${application.id}/registry`, { profile: 'arn:aws:eks:us-east-1:073746111526:cluster/EKS130-360-Dev' })).status, 200);
    assert.equal((await subject.genericRequest(`/applications/${application.id}/topology`, { profile: 'local:someone-else' })).status, 404);
    assert.equal((await subject.request(`/applications/${application.id}/topology`, { profile: 'local' })).status, 404, 'the AWS routes do not serve it');
    const collected = await subject.genericRequest(`/applications/${application.id}/collect-now`, { method: 'POST' });
    assert.equal(collected.status, 200);
  } finally { await subject.close(); }
});

test('GCP and Vercel log cache is estimated locally and opted into per verified application resource', async () => {
  const syncs = [];
  const subject = await fixture({ syncProviderLogs: async ({ cache, ...target }) => {
    syncs.push(target);
    return cache.syncGroup({
      ...target,
      client: { async send() { return { events: [] }; } },
      FilterLogEventsCommand: class { constructor(input) { this.input = input; } },
      maxPages: 1,
      latestOnly: true,
    });
  } });
  try {
    const application = subject.database.createApplication({ name: 'Multicloud app' });
    const gcpScope = normalizeScope({ provider: 'gcp', scopeId: 'project-1', location: 'us-central1' });
    const vercelScope = normalizeScope({ provider: 'vercel', scopeId: 'team-1', location: 'global' });
    subject.database.addApplicationScope(application.id, gcpScope);
    subject.database.addApplicationScope(application.id, vercelScope);
    subject.database.setScopeBinding(application.id, gcpScope.key, { profileId: 'gcp-profile', status: 'verified' });
    subject.database.setScopeBinding(application.id, vercelScope.key, { profileId: 'vercel-profile', status: 'verified' });
    const cloudRun = subject.database.addResource(application.id, {
      provider: 'gcp', type: 'gcp-cloud-run', key: 'us-central1/checkout', scopeId: 'project-1',
      location: 'us-central1', name: 'checkout',
    });
    const vercelProject = subject.database.addResource(application.id, {
      provider: 'vercel', type: 'vercel-project', key: 'prj_123', scopeId: 'team-1',
      location: 'global', name: 'web',
    });

    const estimate = await subject.genericRequest(`/applications/${application.id}/log-cache/estimate?resourceId=${cloudRun.id}`, { profile: 'gcp-profile' });
    assert.equal(estimate.status, 200);
    assert.equal(estimate.body.estimatedRequestsPerSync, 5);
    assert.equal(estimate.body.cloudReads, false);

    const enabledGcp = await subject.genericRequest(`/applications/${application.id}/log-cache`, {
      profile: 'gcp-profile', method: 'POST', body: { resourceId: cloudRun.id, historyHours: 3 },
    });
    assert.equal(enabledGcp.status, 200);
    assert.equal(enabledGcp.body.results[0].cache.historyMs, 3 * 60 * 60 * 1000);
    assert.equal(syncs[0].profileId, 'gcp-profile');
    assert.equal(syncs[0].logGroup, 'gcp:cloudrun:project-1:us-central1:checkout');

    const estimateVercel = await subject.genericRequest(`/applications/${application.id}/log-cache/estimate?resourceId=${vercelProject.id}`, { profile: 'vercel-profile' });
    assert.equal(estimateVercel.body.estimatedRequestsPerSync, 2);
    const enabledVercel = await subject.genericRequest(`/applications/${application.id}/log-cache`, {
      profile: 'vercel-profile', method: 'POST', body: { resourceId: vercelProject.id },
    });
    assert.equal(enabledVercel.status, 200);
    assert.equal(enabledVercel.body.results[0].cache.historyMs, 0);

    const status = await subject.genericRequest(`/applications/${application.id}/log-cache?resourceId=${cloudRun.id}`, { profile: 'gcp-profile' });
    assert.equal(status.body.groups[0].cache.lastSyncStatus, 'ok');
    const forbidden = await subject.genericRequest(`/applications/${application.id}/log-cache/estimate?resourceId=${cloudRun.id}`, { profile: 'unbound-profile' });
    assert.equal(forbidden.status, 404);

    const removed = await subject.genericRequest(`/applications/${application.id}/log-cache?resourceId=${cloudRun.id}`, {
      profile: 'gcp-profile', method: 'DELETE',
    });
    assert.equal(removed.body.removed, 1);
  } finally {
    await subject.close();
  }
});

test('CloudWatch log groups of an application resource are estimated and cached from the application too (#356)', async () => {
  const syncs = [];
  const subject = await fixture({ syncProviderLogs: async ({ cache, ...target }) => { syncs.push(target); return { status: 'ok', inserted: 0 }; } });
  try {
    const application = subject.database.createApplication({ name: 'Lambda app' });
    const awsScope = normalizeScope({ provider: 'aws', scopeId: '111111111111', location: 'us-east-1' });
    subject.database.addApplicationScope(application.id, awsScope);
    subject.database.setScopeBinding(application.id, awsScope.key, { profileId: 'local:dev', status: 'verified' });
    const fn = subject.database.addResource(application.id, {
      provider: 'aws', type: 'lambda', key: 'arn:aws:lambda:us-east-1:111111111111:function:api',
      arn: 'arn:aws:lambda:us-east-1:111111111111:function:api', scopeId: '111111111111', location: 'us-east-1', name: 'api',
    });
    const estimate = await subject.genericRequest(`/applications/${application.id}/log-cache/estimate?resourceId=${fn.id}`, { profile: 'local:dev' });
    assert.equal(estimate.status, 200);
    assert.deepEqual(estimate.body.groups, [{ logGroup: '/aws/lambda/api', provider: 'aws', requests: 10 }]);
    assert.deepEqual(estimate.body.cost, { usd: 0, transferUsdPerGb: 0.09 });

    const enabled = await subject.genericRequest(`/applications/${application.id}/log-cache`, {
      profile: 'local:dev', method: 'POST', body: { resourceId: fn.id },
    });
    assert.equal(enabled.status, 200);
    assert.deepEqual(syncs.map(item => [item.profileId, item.region, item.logGroup, item.provider]), [['local:dev', 'us-east-1', '/aws/lambda/api', 'aws']]);
  } finally {
    await subject.close();
  }
});

test('the Logs tab reads cached events without calling the cloud, and each resource says why it has no logs (#358)', async () => {
  const resolved = [];
  const subject = await fixture({ resolveLogSources: async resource => { resolved.push(resource.name); return { status: 'not_enabled', groups: [], reason: 'Logging is OFF for this state machine', resolvedAt: '2026-12-11T00:00:00.000Z' }; } });
  try {
    const application = subject.database.createApplication({ name: 'Orders' });
    const awsScope = normalizeScope({ provider: 'aws', scopeId: '111111111111', location: 'us-east-1' });
    subject.database.addApplicationScope(application.id, awsScope);
    subject.database.setScopeBinding(application.id, awsScope.key, { profileId: 'local:dev', status: 'verified' });
    const arn = name => `arn:aws:lambda:us-east-1:111111111111:function:${name}`;
    const fn = subject.database.addResource(application.id, { provider: 'aws', type: 'lambda', key: arn('api'), arn: arn('api'), scopeId: '111111111111', location: 'us-east-1', name: 'api' });
    const machineArn = 'arn:aws:states:us-east-1:111111111111:stateMachine:orders';
    const machine = subject.database.addResource(application.id, { provider: 'aws', type: 'stepfunctions', key: machineArn, arn: machineArn, scopeId: '111111111111', location: 'us-east-1', name: 'orders' });

    const now = Date.now();
    subject.logCache.enable({ profileId: 'local:dev', region: 'us-east-1', logGroup: '/aws/lambda/api' });
    await subject.logCache.ingest({ profileId: 'local:dev', region: 'us-east-1', logGroup: '/aws/lambda/api', events: [
      { eventId: 'a', timestamp: now - 60000, message: 'ERROR first' },
      { eventId: 'b', timestamp: now - 30000, message: 'INFO second' },
    ] });
    const status = await subject.genericRequest(`/applications/${application.id}/log-cache?resourceId=${fn.id}`, { profile: 'local:dev' });
    assert.equal(status.body.groups[0].provider, 'aws');
    assert.equal(status.body.groups[0].cache.events, 2);
    const events = await subject.genericRequest(`/applications/${application.id}/log-cache/events?resourceId=${fn.id}&from=${now - 3600000}`, { profile: 'local:dev' });
    assert.equal(events.status, 200);
    assert.equal(events.body.cached, true);
    assert.deepEqual(events.body.events.map(event => event.message), ['INFO second', 'ERROR first'], 'newest first');

    const unresolved = await subject.genericRequest(`/applications/${application.id}/log-cache?resourceId=${machine.id}`, { profile: 'local:dev' });
    assert.deepEqual([unresolved.status, unresolved.body.groups, unresolved.body.sources, unresolved.body.resolvable], [200, [], null, true]);
    const read = await subject.genericRequest(`/applications/${application.id}/log-cache/sources`, { profile: 'local:dev', method: 'POST', body: { resourceId: machine.id } });
    assert.equal(read.body.sources.status, 'not_enabled');
    assert.deepEqual(resolved, ['orders']);
    const after = await subject.genericRequest(`/applications/${application.id}/log-cache?resourceId=${machine.id}`, { profile: 'local:dev' });
    assert.equal(after.body.sources.reason, 'Logging is OFF for this state machine');
    const empty = await subject.genericRequest(`/applications/${application.id}/log-cache/events?resourceId=${machine.id}`, { profile: 'local:dev' });
    assert.deepEqual([empty.body.cached, empty.body.events], [false, []]);
  } finally {
    await subject.close();
  }
});

test('the log cache of a provider whose plugin is off answers PLUGIN_DISABLED and syncs nothing', async () => {
  const syncs = [];
  const subject = await fixture({ syncProviderLogs: async target => { syncs.push(target); return { status: 'ok', inserted: 0 }; }, providerActive: id => id !== 'vercel' });
  try {
    const application = subject.database.createApplication({ name: 'Vercel app' });
    const vercelScope = normalizeScope({ provider: 'vercel', scopeId: 'team-1', location: 'global' });
    subject.database.addApplicationScope(application.id, vercelScope);
    subject.database.setScopeBinding(application.id, vercelScope.key, { profileId: 'vercel-profile', status: 'verified' });
    const vercelProject = subject.database.addResource(application.id, {
      provider: 'vercel', type: 'vercel-project', key: 'prj_123', scopeId: 'team-1', location: 'global', name: 'web',
    });
    const enabled = await subject.genericRequest(`/applications/${application.id}/log-cache`, {
      profile: 'vercel-profile', method: 'POST', body: { resourceId: vercelProject.id },
    });
    assert.equal(enabled.status, 404);
    assert.equal(enabled.body.code, 'PLUGIN_DISABLED');
    assert.deepEqual(syncs, []);
    assert.equal((await subject.genericRequest('/applications')).status, 200, 'the application itself still opens');
  } finally {
    await subject.close();
  }
});

test('API confirms many dependencies in one batch with one registry reconciliation (#327)', async () => {
  const subject = await fixture();
  const reconcile = ApplicationRegistryService.prototype.reconcile;
  let reconciles = 0;
  ApplicationRegistryService.prototype.reconcile = function countedReconcile(...args) {
    reconciles += 1;
    return reconcile.apply(this, args);
  };
  try {
    const application = await subject.request('/applications', { method: 'POST', body: { name: 'checkout', region: 'us-east-1' } });
    const applicationId = application.body.id;
    const ids = [];
    for (const name of ['api', 'worker', 'queue']) {
      const resource = await subject.request(`/applications/${applicationId}/resources`, {
        method: 'POST', body: { type: 'lambda', key: `arn:aws:lambda:us-east-1:123:function:${name}`, arn: `arn:aws:lambda:us-east-1:123:function:${name}`, name, associationSource: 'manual' },
      });
      ids.push(resource.body.id);
    }
    await subject.request(`/applications/${applicationId}/edges`, {
      method: 'POST', body: { sourceResourceId: ids[0], targetResourceId: ids[1], relationType: 'invokes' },
    });
    reconciles = 0;

    const batch = await subject.request(`/applications/${applicationId}/edges/batch`, {
      method: 'POST',
      body: {
        edges: [
          { sourceResourceId: ids[0], targetResourceId: ids[1], relationType: 'invokes' },
          { sourceResourceId: ids[1], targetResourceId: ids[2], relationType: 'invokes' },
          { sourceResourceId: ids[0], targetResourceId: ids[2] },
          { sourceResourceId: ids[1], targetResourceId: ids[2], relationType: 'invokes' },
          { sourceResourceId: ids[0], targetResourceId: 'missing', relationType: 'invokes' },
          { sourceResourceId: ids[2], targetResourceId: ids[2], relationType: 'invokes' },
          { sourceResourceId: ids[2], targetResourceId: ids[0], relationType: 'DROP TABLE' },
        ],
      },
    });
    assert.equal(batch.status, 200);
    assert.deepEqual(batch.body.results.map(result => result.status), ['exists', 'created', 'created', 'exists', 'invalid', 'invalid', 'invalid']);
    assert.deepEqual(batch.body.results.slice(4).map(result => result.reason), ['resource_not_in_application', 'same_resource', 'relation_type']);
    assert.equal(batch.body.results[2].relationType, 'depends_on');
    assert.deepEqual([batch.body.created, batch.body.exists, batch.body.invalid], [2, 2, 3]);
    assert.equal(reconciles, 1, 'one reconciliation for the whole batch');
    assert.equal(subject.database.listEdges(applicationId).length, 3);
    const confirmed = subject.auditEvents.filter(event => event.action === 'Dependencies confirmed');
    assert.equal(confirmed.length, 1);
    // One change plan with the per-item outcome: invalid dependencies make it partial (#329).
    const plan = subject.database.getChangePlan(batch.body.change.planId);
    assert.equal(plan.operation, 'edge.confirm-batch');
    assert.equal(plan.status, 'partial');
    assert.deepEqual(plan.result.items.map(item => item.outcome), ['exists', 'created', 'created', 'exists', 'failed', 'failed', 'failed']);
    assert.equal(batch.body.change.status, 'partial');
    assert.equal(confirmed[0].details.planId, plan.id);
    assert.equal(confirmed[0].details.created, 2);

    reconciles = 0;
    const nothingNew = await subject.request(`/applications/${applicationId}/edges/batch`, {
      method: 'POST', body: { edges: [{ sourceResourceId: ids[0], targetResourceId: ids[1], relationType: 'invokes' }] },
    });
    assert.equal(nothingNew.body.created, 0);
    assert.equal(reconciles, 0, 'nothing written, nothing reconciled');

    const stale = await subject.request(`/applications/${applicationId}/edges/batch`, {
      method: 'POST', body: { expectedRevision: 9999, edges: [{ sourceResourceId: ids[2], targetResourceId: ids[0], relationType: 'invokes' }] },
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, 'REVISION_CONFLICT');
    assert.equal(subject.database.listEdges(applicationId).length, 3, 'a stale batch writes nothing');
    const conflicts = subject.database.db.prepare("SELECT status FROM kua_change_plans WHERE operation = 'edge.confirm-batch' AND status = 'conflict'").all();
    assert.equal(conflicts.length, 1, 'the refused batch is recorded as a conflict');

    for (const body of [{}, { edges: [] }, { edges: Array.from({ length: 201 }, () => ({})) }]) {
      const rejected = await subject.request(`/applications/${applicationId}/edges/batch`, { method: 'POST', body });
      assert.equal(rejected.status, 400);
    }
  } finally {
    ApplicationRegistryService.prototype.reconcile = reconcile;
    await subject.close();
  }
});

test('the last cloud analysis is reused until resources change or a refresh is asked (#328)', async () => {
  const calls = [];
  const subject = await fixture({
    topologyReader: {
      async analyze(input) {
        calls.push(input);
        return {
          requests: 1,
          unresolvedReferences: [],
          failedResources: [],
          suggestions: [{ sourceResourceId: 'flow', targetResourceId: 'worker', relationType: 'invokes', confidence: 1, confirmed: false, evidence: [] }],
        };
      },
    },
  });
  try {
    const application = await subject.request('/applications', { method: 'POST', body: { name: 'orders', region: 'us-east-1' } });
    const applicationId = application.body.id;
    for (const resource of [
      { id: 'flow', type: 'stepfunctions', key: 'flow', name: 'orders-flow', arn: 'arn:flow', associationSource: 'manual' },
      { id: 'worker', type: 'lambda', key: 'worker', name: 'orders-worker', arn: 'arn:worker', associationSource: 'manual' },
    ]) {
      await subject.request(`/applications/${applicationId}/resources`, { method: 'POST', body: resource });
    }
    const cloudSuggestions = body => body.analysis.suggestions.filter(item => item.sourceResourceId === 'flow' && item.targetResourceId === 'worker');

    const before = await subject.request(`/applications/${applicationId}/topology`);
    assert.equal(before.body.analysis.cloudScan, null, 'nothing analyzed yet');

    const first = await subject.request(`/applications/${applicationId}/topology/analyze-cloud`, { method: 'POST' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].edges.length, 0, 'cached without filtering by confirmed edges');
    assert.equal(first.body.analysis.cloudScan.cached, false);
    assert.equal(first.body.analysis.cloudScan.state, 'current');
    assert.ok(first.body.analysis.cloudScan.analyzedAt);

    const reread = await subject.request(`/applications/${applicationId}/topology`);
    assert.equal(cloudSuggestions(reread.body).length, 1, 'GET topology shows the cached suggestion');
    assert.equal(calls.length, 1, 'without querying AWS');

    const again = await subject.request(`/applications/${applicationId}/topology/analyze-cloud`, { method: 'POST', body: {} });
    assert.equal(again.body.analysis.cloudScan.cached, true);
    assert.equal(calls.length, 1);

    await subject.request(`/applications/${applicationId}/edges/batch`, {
      method: 'POST', body: { edges: [{ sourceResourceId: 'flow', targetResourceId: 'worker', relationType: 'invokes' }] },
    });
    const confirmed = await subject.request(`/applications/${applicationId}/topology`);
    assert.equal(cloudSuggestions(confirmed.body).length, 0, 'a confirmed suggestion is not suggested again');
    assert.equal(confirmed.body.analysis.cloudScan.state, 'current', 'confirming does not invalidate the analysis');
    assert.equal(calls.length, 1);

    await subject.request(`/applications/${applicationId}/topology/analyze-cloud`, { method: 'POST', body: { refresh: true } });
    assert.equal(calls.length, 2, 'refresh always queries AWS');

    await subject.request(`/applications/${applicationId}/resources`, {
      method: 'POST', body: { id: 'queue', type: 'sqs', key: 'queue', name: 'orders-queue', arn: 'arn:queue', associationSource: 'manual' },
    });
    const stale = await subject.request(`/applications/${applicationId}/topology`);
    assert.equal(stale.body.analysis.cloudScan.state, 'stale');
    assert.deepEqual(stale.body.analysis.cloudScan.suggestions, []);
    assert.equal(calls.length, 2, 'adding a resource does not analyze by itself');

    const reanalyzed = await subject.request(`/applications/${applicationId}/topology/analyze-cloud`, { method: 'POST' });
    assert.equal(calls.length, 3, 'a stale analysis is not reused');
    assert.equal(reanalyzed.body.analysis.cloudScan.state, 'current');
  } finally {
    await subject.close();
  }
});
