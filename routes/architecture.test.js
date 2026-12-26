'use strict';

const assert = require('node:assert/strict');
const http = require('node:http');
const test = require('node:test');
const express = require('express');
const { ArchitectureDatabase } = require('../lib/architecture/database');
const { createArchitectureRouter } = require('./architecture');

async function fixture({ discoveryService, deploymentReader, inventoryReader, relationshipReader, kubernetesAdapter, gcpDiscoveryService, vercelDiscoveryService, proxmoxDiscoveryService, dockerDiscoveryService, databaseDiscoveryService, apmDatabase, awsDriftReader, providerActive } = {}) {
  const database = new ArchitectureDatabase({ filePath: ':memory:' });
  const auditEvents = [];
  const app = express();
  app.use(express.json());
  app.use('/api/architecture', createArchitectureRouter({
    database,
    ...(apmDatabase ? { apmDatabase } : {}),
    ...(discoveryService ? { discoveryService } : {}),
    ...(awsDriftReader ? { awsDriftReader } : {}),
    auditLog: { log(event) { auditEvents.push(event); } },
    deploymentReader,
    inventoryReader: inventoryReader || {
      async analyze() {
        return { accountId: '', resources: [], relationships: [], failures: [], requests: 0, truncated: false };
      },
    },
    relationshipReader,
    kubernetesAdapter,
    gcpDiscoveryService,
    vercelDiscoveryService,
    proxmoxDiscoveryService,
    ...(dockerDiscoveryService ? { dockerDiscoveryService } : {}),
    ...(databaseDiscoveryService ? { databaseDiscoveryService } : {}),
    ...(providerActive ? { providerActive } : {}),
  }));
  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}/api/architecture`;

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

  return {
    auditEvents,
    database,
    request,
    async close() {
      await new Promise(resolve => server.close(resolve));
      database.close();
    },
  };
}

test('API isolates architecture projects and snapshots by profile', async () => {
  const subject = await fixture();
  try {
    const created = await subject.request('/projects', {
      method: 'POST',
      body: { name: 'orders-platform', description: 'Orders architecture' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.profileId, 'local:dev');

    const hidden = await subject.request(`/projects/${created.body.id}/graph`, { profile: 'local:other' });
    assert.equal(hidden.status, 404);

    const graph = await subject.request(`/projects/${created.body.id}/graph`, {
      method: 'PUT',
      body: {
        expectedRevision: 0,
        document: {
          projectId: created.body.id,
          nodes: [{ id: 'manual:gateway', name: 'Public API', manual: true }],
        },
      },
    });
    assert.equal(graph.status, 200);
    assert.equal(graph.body.revision, 1);

    const snapshot = await subject.request(`/projects/${created.body.id}/snapshots`, {
      method: 'POST', body: { name: 'Initial design' },
    });
    assert.equal(snapshot.status, 201);
    assert.equal(snapshot.body.document.nodes[0].name, 'Public API');
    assert.equal(subject.auditEvents.every(event => event.category === 'architecture'), true);
  } finally {
    await subject.close();
  }
});

test('API reports revision conflicts without overwriting the graph', async () => {
  const subject = await fixture();
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'payments' } });
    await subject.request(`/projects/${created.body.id}/graph`, {
      method: 'PUT', body: { expectedRevision: 0, document: { projectId: created.body.id } },
    });
    const conflict = await subject.request(`/projects/${created.body.id}/graph`, {
      method: 'PUT', body: { expectedRevision: 0, document: { projectId: created.body.id } },
    });
    assert.equal(conflict.status, 409);
    assert.match(conflict.body.error, /revision conflict/);
  } finally {
    await subject.close();
  }
});

test('Kubernetes security scan is profile-scoped and finalizes findings per cluster context', async () => {
  const calls = [];
  const kubernetesAdapter = {
    listContexts: () => [{ name: 'orders-context', server: 'https://cluster.example' }],
    async securityFindings(options) {
      calls.push(options);
      return {
        generatedAt: '2026-10-06T12:00:00Z', failures: [],
        reports: [{
          context: 'orders-context',
          report: {
            generatedAt: '2026-10-06T12:00:00Z', scope: { provider: 'kubernetes', namespace: 'all' },
            categories: ['security'],
            summary: { security: { high: 1, medium: 0, low: 0, findings: 1, passed: 0, checks: 1 } },
            findings: [{ id: 'k8s.privileged', category: 'security', severity: 'high', resources: [{ kind: 'Deployment', name: 'api', namespace: 'orders' }] }],
            unavailable: [],
          },
        }],
      };
    },
  };
  const subject = await fixture({ kubernetesAdapter });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'orders' } });
    const hidden = await subject.request(`/projects/${created.body.id}/discovery/kubernetes/security`, {
      profile: 'local:other', method: 'POST', body: { contexts: ['orders-context'] },
    });
    assert.equal(hidden.status, 404);
    assert.equal(calls.length, 0);

    const result = await subject.request(`/projects/${created.body.id}/discovery/kubernetes/security`, {
      method: 'POST', body: { contexts: ['orders-context'] },
    });
    assert.equal(result.status, 200);
    assert.deepEqual(calls, [{ provider: 'generic', contexts: ['orders-context'] }]);
    assert.equal(result.body.reports[0].context, 'orders-context');
  } finally {
    await subject.close();
  }
});

test('Kubernetes rollout history is profile-scoped and limited to requested contexts', async () => {
  const calls = [];
  const kubernetesAdapter = {
    async rolloutHistory(options) {
      calls.push(options);
      return { generatedAt: '2026-10-06T12:00:00Z', rollouts: [], failures: [] };
    },
  };
  const subject = await fixture({ kubernetesAdapter });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'orders' } });
    const hidden = await subject.request(`/projects/${created.body.id}/discovery/kubernetes/rollouts`, {
      profile: 'local:other', method: 'POST', body: { contexts: ['orders-context'] },
    });
    assert.equal(hidden.status, 404);
    assert.equal(calls.length, 0);

    const result = await subject.request(`/projects/${created.body.id}/discovery/kubernetes/rollouts`, {
      method: 'POST', body: { contexts: ['orders-context'] },
    });
    assert.equal(result.status, 200);
    assert.deepEqual(calls, [{ provider: 'generic', contexts: ['orders-context'] }]);
    assert.equal(result.body.projectId, created.body.id);
  } finally {
    await subject.close();
  }
});

test('API deletes a profile-scoped project with its graph history', async () => {
  const subject = await fixture();
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'delete-me' } });
    const projectId = created.body.id;
    await subject.request(`/projects/${projectId}/operations`, {
      method: 'POST',
      body: {
        expectedRevision: 0,
        operation: { type: 'node.upsert', value: { id: 'manual:api', name: 'API', manual: true } },
      },
    });
    await subject.request(`/projects/${projectId}/snapshots`, { method: 'POST', body: { name: 'Before delete' } });

    const deleted = await subject.request(`/projects/${projectId}`, { method: 'DELETE' });
    assert.equal(deleted.status, 204);
    assert.equal(await subject.request(`/projects/${projectId}/graph`).then(result => result.status), 404);
    assert.deepEqual(await subject.request('/projects').then(result => result.body), []);
    assert.equal(subject.auditEvents.at(-1).action, 'Project deleted');
  } finally {
    await subject.close();
  }
});

test('API applies typed operations and exposes diff, revert and change history', async () => {
  const subject = await fixture();
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'checkout' } });
    const projectId = created.body.id;
    const added = await subject.request(`/projects/${projectId}/operations`, {
      method: 'POST',
      body: {
        expectedRevision: 0,
        reason: 'Initial component',
        operation: { type: 'node.upsert', value: { id: 'manual:api', name: 'Checkout API', manual: true } },
      },
    });
    assert.equal(added.status, 200);
    assert.equal(added.body.revision, 1);
    const baseline = await subject.request(`/projects/${projectId}/snapshots`, {
      method: 'POST', body: { name: 'Baseline' },
    });
    await subject.request(`/projects/${projectId}/operations`, {
      method: 'POST',
      body: {
        expectedRevision: 1,
        operation: { type: 'layout.set', value: { 'manual:api': { x: 120, y: 80 } } },
      },
    });

    const diff = await subject.request(`/projects/${projectId}/snapshots/${baseline.body.id}/diff`);
    assert.equal(diff.status, 200);
    assert.equal(diff.body.diff.changeCount, 1);
    const reverted = await subject.request(`/projects/${projectId}/snapshots/${baseline.body.id}/revert`, {
      method: 'POST', body: { expectedRevision: 2, reason: 'Undo layout experiment' },
    });
    assert.equal(reverted.status, 201);
    assert.equal(reverted.body.graph.revision, 3);
    assert.deepEqual(reverted.body.graph.document.layout, {});

    const changes = await subject.request(`/projects/${projectId}/changes`);
    assert.deepEqual(changes.body.map(change => change.type), [
      'snapshot.revert', 'layout.set', 'node.upsert',
    ]);
    assert.equal(changes.body[2].author, 'local:dev');
  } finally {
    await subject.close();
  }
});

test('API requires an expected revision for typed graph mutations', async () => {
  const subject = await fixture();
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'guarded' } });
    const result = await subject.request(`/projects/${created.body.id}/operations`, {
      method: 'POST',
      body: { operation: { type: 'node.upsert', value: { id: 'manual:api', name: 'API' } } },
    });
    assert.equal(result.status, 400);
    assert.equal(result.body.error, 'expectedRevision must be a non-negative integer');
  } finally {
    await subject.close();
  }
});

test('API previews AWS resources and imports only the confirmed selection', async () => {
  const calls = [];
  const deploymentReader = {
    async listDeployments(input) {
      calls.push(['list', input]);
      return {
        scope: { profileId: input.profileId, region: input.region, accountId: '123456789012' },
        estimate: { awsRequests: 1, kubernetesRequests: 0 },
        deployments: [{ id: 'stack-id', name: 'orders', status: 'UPDATE_COMPLETE' }],
      };
    },
    async preview(input) {
      calls.push(['preview', input]);
      return {
        estimate: { awsRequests: 1, kubernetesRequests: 0 },
        resources: [
          { type: 'lambda', key: 'AWS::Lambda::Function:worker', arn: null, name: 'worker', kind: 'AWS::Lambda::Function', stackName: 'orders', logicalId: 'Worker' },
          { type: 'sqs', key: 'AWS::SQS::Queue:orders', arn: null, name: 'orders', kind: 'AWS::SQS::Queue', stackName: 'orders', logicalId: 'Queue' },
        ],
      };
    },
  };
  const relationshipReader = {
    async analyze() {
      return {
        requests: 1,
        failures: [],
        relationships: [{
          stackName: 'orders', sourceLogicalId: 'Worker', targetLogicalId: 'Queue',
          relationType: 'depends_on', confidence: 0.95,
          evidence: [{ type: 'cloudformation_reference', path: 'Resources.Worker.Properties.Queue', intrinsic: 'Ref' }],
        }],
      };
    },
  };
  const subject = await fixture({ deploymentReader, relationshipReader });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'discovered' } });
    const projectId = created.body.id;
    const catalog = await subject.request(`/projects/${projectId}/discovery/aws/deployments?region=us-west-2`);
    assert.equal(catalog.status, 200);
    assert.equal(catalog.body.deployments[0].name, 'orders');

    const preview = await subject.request(`/projects/${projectId}/discovery/aws/preview`, {
      method: 'POST',
      body: { region: 'us-west-2', accountId: '123456789012', stackNames: ['orders'] },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.nodes.length, 2);
    assert.equal(preview.body.relationshipSuggestions.length, 1);
    assert.equal(preview.body.relationshipSuggestions[0].status, 'suggested');

    const imported = await subject.request(`/projects/${projectId}/discovery/aws/import`, {
      method: 'POST',
      body: {
        region: 'us-west-2', accountId: '123456789012', stackNames: ['orders'],
        selectedNodeIds: preview.body.nodes.map(node => node.id), expectedRevision: 0,
      },
    });
    assert.equal(imported.status, 200);
    assert.equal(imported.body.revision, 1);
    assert.deepEqual(imported.body.document.nodes.map(node => node.name), ['worker', 'orders']);
    assert.equal(imported.body.document.edges.length, 1);
    assert.equal(imported.body.document.edges[0].status, 'automatic');

    const reviewed = await subject.request(`/projects/${projectId}/operations`, {
      method: 'POST',
      body: {
        expectedRevision: 1,
        operation: {
          type: 'edge.review', subjectId: imported.body.document.edges[0].id,
          value: { decision: 'reject' },
        },
      },
    });
    assert.equal(reviewed.status, 200);
    assert.equal(reviewed.body.document.edges[0].status, 'rejected');

    const rediscovered = await subject.request(`/projects/${projectId}/discovery/aws/import`, {
      method: 'POST',
      body: {
        region: 'us-west-2', accountId: '123456789012', stackNames: ['orders'],
        selectedNodeIds: preview.body.nodes.map(node => node.id), expectedRevision: 2,
      },
    });
    assert.equal(rediscovered.status, 200);
    assert.equal(rediscovered.body.document.nodes.length, 2);
    assert.equal(rediscovered.body.document.edges.length, 1);
    assert.equal(rediscovered.body.document.edges[0].status, 'rejected');

    const viewUpdated = await subject.request(`/projects/${projectId}/operations`, {
      method: 'POST',
      body: {
        expectedRevision: 3,
        operation: {
          type: 'view.set',
          value: { layoutMode: 'resource-type', layoutDirection: 'vertical', showEdgeLabels: true },
        },
      },
    });
    assert.equal(viewUpdated.status, 200);
    const reloaded = await subject.request(`/projects/${projectId}/graph`);
    assert.deepEqual(reloaded.body.document.view, {
      layoutMode: 'resource-type', layoutDirection: 'vertical', showEdgeLabels: true,
      showHealthOverlay: false, showMetricsOverlay: false, showCollectionOverlay: false, showTraceOverlay: false, showEventsOverlay: false, showRolloutsOverlay: false, showSecurityOverlay: false, savedPaths: [],
      providerFilter: 'all', systemDomainFilter: 'all', kubeContextFilter: '', namespaceFilter: '',
      relationTypeFilter: 'all', relationStatusFilter: 'all',
    });
    assert.equal(calls.filter(([type]) => type === 'preview').length, 1);
  } finally {
    await subject.close();
  }
});

test('API returns AWS sync preview without changing graph revision', async () => {
  const deploymentReader = {
    async listDeployments() { return { scope: { accountId: '123456789012' }, estimate: { awsRequests: 1 }, deployments: [] }; },
    async preview() {
      return {
        estimate: { awsRequests: 1, kubernetesRequests: 0 },
        resources: [
          { type: 'lambda', key: 'AWS::Lambda::Function:worker', arn: null, name: 'worker-v2', kind: 'AWS::Lambda::Function', stackName: 'orders', logicalId: 'Worker' },
          { type: 'sqs', key: 'AWS::SQS::Queue:orders', arn: null, name: 'orders', kind: 'AWS::SQS::Queue', stackName: 'orders', logicalId: 'Queue' },
        ],
      };
    },
  };
  const relationshipReader = { async analyze() { return { requests: 0, failures: [], relationships: [] }; } };
  const subject = await fixture({ deploymentReader, relationshipReader });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'sync-http' } });
    const projectId = created.body.id;
    const preview = await subject.request(`/projects/${projectId}/discovery/aws/preview`, {
      method: 'POST', body: { region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'] },
    });
    await subject.request(`/projects/${projectId}/discovery/aws/import`, {
      method: 'POST',
      body: {
        region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'],
        selectedNodeIds: [preview.body.nodes[0].id], expectedRevision: 0,
      },
    });

    const sync = await subject.request(`/projects/${projectId}/discovery/aws/sync-preview`, {
      method: 'POST', body: { region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'] },
    });
    const graph = await subject.request(`/projects/${projectId}/graph`);

    assert.equal(sync.status, 200);
    assert.equal(graph.body.revision, 1);
    assert.equal(sync.body.summary.resources.changed, 0);
    assert.equal(sync.body.summary.resources.new, 1);
    assert.equal(sync.body.summary.resources.missing, 0);
  } finally {
    await subject.close();
  }
});

test('API applies an AWS sync atomically and preserves reviewed relationships', async () => {
  const deploymentReader = {
    async listDeployments() { return { scope: { accountId: '123456789012' }, estimate: { awsRequests: 1 }, deployments: [] }; },
    async preview() {
      return {
        estimate: { awsRequests: 1, kubernetesRequests: 0 },
        resources: [{
          type: 'lambda', key: 'AWS::Lambda::Function:worker', arn: 'arn:aws:lambda:us-east-1:123456789012:function:worker', name: 'worker-v2',
          kind: 'AWS::Lambda::Function', stackName: 'orders', logicalId: 'Worker',
        }],
      };
    },
  };
  const relationshipReader = {
    async analyze() {
      return {
        requests: 0,
        failures: [],
        relationships: [{
          stackName: 'orders', sourceLogicalId: 'Worker', targetLogicalId: 'Queue',
          relationType: 'depends_on', confidence: 0.95, evidence: [],
        }],
      };
    },
  };
  const subject = await fixture({ deploymentReader, relationshipReader });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'sync-apply' } });
    const projectId = created.body.id;
    const imported = await subject.request(`/projects/${projectId}/operations`, {
      method: 'POST',
      body: {
        expectedRevision: 0,
        operation: {
          type: 'discovery.import',
          value: {
            scopes: [],
            sources: [{ id: 'aws:cloudformation:123456789012:us-east-1:orders', type: 'cloudformation' }],
            nodes: [
              { id: 'manual:previous-worker', name: 'worker', provider: 'aws', accountId: '123456789012', region: 'us-east-1', kind: 'AWS::Lambda::Function', nativeId: 'worker', arn: 'arn:aws:lambda:us-east-1:123456789012:function:worker', sourceId: 'aws:cloudformation:123456789012:us-east-1:orders' },
              { id: 'aws:missing-queue', name: 'queue', provider: 'aws', accountId: '123456789012', region: 'us-east-1', kind: 'AWS::SQS::Queue', nativeId: 'queue', sourceId: 'aws:cloudformation:123456789012:us-east-1:orders' },
            ],
            edges: [{ id: 'edge:reviewed', sourceNodeId: 'manual:previous-worker', targetNodeId: 'aws:missing-queue', relationType: 'depends_on', status: 'rejected' }],
            retiredNodeKinds: [],
          },
        },
      },
    });
    assert.equal(imported.status, 200);

    const synced = await subject.request(`/projects/${projectId}/discovery/aws/sync-apply`, {
      method: 'POST',
      body: { region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'], expectedRevision: 1 },
    });
    assert.equal(synced.status, 200);
    assert.equal(synced.body.revision, 2);
    assert.equal(synced.body.document.nodes.find(node => node.id === 'manual:previous-worker').name, 'worker-v2');
    assert.equal(synced.body.document.nodes.find(node => node.id === 'aws:missing-queue').syncState, 'stale');
    assert.equal(synced.body.document.edges.find(edge => edge.id === 'edge:reviewed').status, 'rejected');
    assert.ok(synced.body.document.sources[0].sync.lastSuccessfulAt);
    assert.deepEqual(synced.body.document.sources[0].sync.selectedStackNames, ['orders']);

    const conflict = await subject.request(`/projects/${projectId}/discovery/aws/sync-apply`, {
      method: 'POST',
      body: { region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'], expectedRevision: 1 },
    });
    assert.equal(conflict.status, 409);
    assert.equal((await subject.request(`/projects/${projectId}/graph`)).body.revision, 2);
  } finally {
    await subject.close();
  }
});

test('API previews Kubernetes topology only for the selected project profile', async () => {
  const calls = [];
  const subject = await fixture({
    kubernetesAdapter: {
      listContexts: () => [{ id: 'eks-dev', name: 'orders-eks' }],
      async preview(input) {
        calls.push(input);
        return { sources: [{ id: 'kubernetes:context:eks-dev', context: 'eks-dev' }], nodes: [], relationships: [], health: [], capabilities: [], failures: [] };
      },
    },
  });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'kubernetes' } });
    const contexts = await subject.request(`/projects/${created.body.id}/discovery/kubernetes/contexts`);
    assert.equal(contexts.status, 200);
    assert.deepEqual(contexts.body.contexts, [{ id: 'eks-dev', name: 'orders-eks' }]);

    const preview = await subject.request(`/projects/${created.body.id}/discovery/kubernetes/preview`, {
      method: 'POST', body: { contexts: ['eks-dev'], namespaces: ['orders'] },
    });
    assert.equal(preview.status, 200);
    assert.equal(preview.body.profileId, 'local:dev');
    assert.equal(preview.body.sources[0].profileId, 'local:dev');
    assert.deepEqual(calls, [{ provider: 'generic', contexts: ['eks-dev'], namespaces: ['orders'] }]);
  } finally {
    await subject.close();
  }
});

test('MCP Kubernetes inventory lists contexts and previews architecture without a project profile', async () => {
  const calls = [];
  const subject = await fixture({
    kubernetesAdapter: {
      listContexts: () => [{ id: 'eks-dev', name: 'orders-eks', cluster: 'cluster-1', server: 'https://internal-api' }],
      async checkContext(context) { calls.push({ checkContext: context }); return { context, status: 'connected' }; },
      async preview(input) {
        calls.push(input);
        return { nodes: [{ id: 'deployment-1', resourceType: 'deployment' }], relationships: [], failures: [] };
      },
    },
  });
  try {
    const contexts = await subject.request('/kubernetes/contexts', { profile: '' });
    assert.equal(contexts.status, 200);
    assert.deepEqual(contexts.body.contexts, [{ id: 'eks-dev', name: 'orders-eks', cluster: 'cluster-1' }]);

    const check = await subject.request('/kubernetes/check', { profile: '', method: 'POST', body: { context: 'eks-dev' } });
    assert.equal(check.status, 200);
    assert.deepEqual(check.body, { context: 'eks-dev', status: 'connected' });

    const preview = await subject.request('/kubernetes/architecture/preview', {
      profile: '', method: 'POST', body: { context: 'orders-eks', namespace: 'orders' },
    });
    assert.equal(preview.status, 200);
    assert.deepEqual(calls, [
      { checkContext: 'eks-dev' },
      { provider: 'generic', contexts: ['eks-dev'], namespaces: ['orders'] },
    ]);

    const missingCheck = await subject.request('/kubernetes/check', { profile: '', method: 'POST', body: {} });
    assert.equal(missingCheck.status, 400);
    assert.equal(missingCheck.body.code, 'KUBERNETES_CONTEXT_REQUIRED');

    const missing = await subject.request('/kubernetes/architecture/preview', {
      profile: '', method: 'POST', body: { context: 'unknown' },
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.code, 'KUBERNETES_CONTEXT_NOT_FOUND');
  } finally {
    await subject.close();
  }
});

test('cloud architecture previews are read-only and do not require a project map', async () => {
  const calls = [];
  const subject = await fixture({
    discoveryService: { async preview(input) { calls.push(['aws', input]); return { nodes: [], scope: { provider: 'aws' } }; } },
    gcpDiscoveryService: { async preview(input) { calls.push(['gcp', input]); return { nodes: [], scope: { provider: 'gcp' } }; } },
    vercelDiscoveryService: { async preview(input) { calls.push(['vercel', input]); return { nodes: [], scope: { provider: 'vercel' } }; } },
  });
  try {
    const aws = await subject.request('/clouds/aws/architecture/preview', {
      method: 'POST', body: { region: 'eu-west-1', accountId: '123456789012' },
    });
    const gcp = await subject.request('/clouds/gcp/architecture/preview', { method: 'POST' });
    const vercel = await subject.request('/clouds/vercel/architecture/preview', { method: 'POST' });
    const unsupported = await subject.request('/clouds/azure/architecture/preview', { method: 'POST' });
    assert.equal(aws.status, 200);
    assert.equal(gcp.status, 200);
    assert.equal(vercel.status, 200);
    assert.equal(unsupported.status, 400);
    assert.deepEqual(calls, [
      ['aws', { profileId: 'local:dev', region: 'eu-west-1', accountId: '123456789012', stackNames: undefined, includeIamRoleReferences: false }],
      ['gcp', { profileId: 'local:dev' }],
      ['vercel', { profileId: 'local:dev' }],
    ]);
  } finally {
    await subject.close();
  }
});

test('API marks Kubernetes preview resources already present in the project graph', async () => {
  const existingNode = {
    id: 'kubernetes:existing', provider: 'kubernetes', resourceType: 'deployment', kind: 'Deployment',
    name: 'checkout', nativeId: 'uid-checkout', discoveryKey: 'eks-dev/orders/Deployment/checkout',
    kubeContext: 'eks-dev', namespace: 'orders',
  };
  const newNode = {
    id: 'kubernetes:new', provider: 'kubernetes', resourceType: 'deployment', kind: 'Deployment',
    name: 'billing', nativeId: 'uid-billing', discoveryKey: 'eks-dev/orders/Deployment/billing',
    kubeContext: 'eks-dev', namespace: 'orders',
  };
  const subject = await fixture({
    kubernetesAdapter: {
      listContexts: () => [{ id: 'eks-dev', name: 'orders-eks' }],
      async preview() {
        return { sources: [], nodes: [existingNode, newNode], relationships: [], health: [], capabilities: [], failures: [] };
      },
    },
  });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'kubernetes' } });
    await subject.request(`/projects/${created.body.id}/graph`, {
      method: 'PUT',
      body: { expectedRevision: 0, document: { projectId: created.body.id, nodes: [existingNode] } },
    });

    const preview = await subject.request(`/projects/${created.body.id}/discovery/kubernetes/preview`, {
      method: 'POST', body: { contexts: ['eks-dev'] },
    });

    assert.equal(preview.status, 200);
    assert.equal(preview.body.nodes.find(node => node.id === 'kubernetes:existing').alreadyInGraph, true);
    assert.equal(preview.body.nodes.find(node => node.id === 'kubernetes:new').alreadyInGraph, false);
  } finally {
    await subject.close();
  }
});

test('API exposes scoped GCP and Vercel discovery preview/import endpoints', async () => {
  const calls = [];
  const cloudService = provider => ({
    async preview(input) {
      calls.push([provider, 'preview', input]);
      return {
        provider,
        profileId: input.profileId,
        projectId: input.projectId,
        scope: { id: `${provider}:scope`, provider },
        sources: [{ id: `${provider}:source`, provider }],
        nodes: [{ id: `${provider}:node`, name: provider, provider, resourceType: provider === 'gcp' ? 'gcp-cloud-run' : 'vercel-project' }],
        relationships: [],
        failures: [],
      };
    },
    async importSelection(projectId, input) {
      calls.push([provider, 'import', projectId, input]);
      return { revision: 1, document: { nodes: [], edges: [] } };
    },
  });
  const subject = await fixture({ gcpDiscoveryService: cloudService('gcp'), vercelDiscoveryService: cloudService('vercel') });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'multi-cloud' } });
    const projectId = created.body.id;
    for (const provider of ['gcp', 'vercel']) {
      const preview = await subject.request(`/projects/${projectId}/discovery/${provider}/preview`, { method: 'POST' });
      assert.equal(preview.status, 200);
      assert.equal(preview.body.profileId, 'local:dev');
      const imported = await subject.request(`/projects/${projectId}/discovery/${provider}/import`, {
        method: 'POST', body: { selectedNodeIds: [`${provider}:node`], expectedRevision: 0 },
      });
      assert.equal(imported.status, 200);
    }
    assert.deepEqual(calls.map(call => call[0] + ':' + call[1]), ['gcp:preview', 'gcp:import', 'vercel:preview', 'vercel:import']);
    assert.equal(calls[1][3].profileId, 'local:dev');
    assert.equal(calls[1][3].expectedRevision, 0);
  } finally {
    await subject.close();
  }
});

test('API validates a Kubernetes map against the cluster and applies the confirmed refresh (#239)', async () => {
  const uids = new Map();
  const uuidFor = id => {
    if (!uids.has(id)) uids.set(id, `00000000-0000-4000-8000-${String(uids.size + 1).padStart(12, '0')}`);
    return uids.get(id);
  };
  const k8s = (id, resourceType, name, extra = {}) => ({
    id, provider: 'kubernetes', resourceType, kind: { deployment: 'Deployment', pod: 'Pod', configmap: 'ConfigMap', service: 'Service' }[resourceType],
    name, nativeId: uuidFor(id), kubeContext: 'eks-dev', namespace: 'orders', sourceId: 'kubernetes:context:eks-dev',
    discoveryKey: `eks-dev/orders/${{ deployment: 'Deployment', pod: 'Pod', configmap: 'ConfigMap', service: 'Service' }[resourceType]}/${name}`, ...extra,
  });
  const auth = k8s('k:auth', 'deployment', 'auth');
  const oldPod = k8s('k:pod-old', 'pod', 'auth-7d9f8c6b5d-x2k4p');
  const newPod = k8s('k:pod-new', 'pod', 'auth-5c4b3a2f1e-q9w8e');
  const billingOld = k8s('k:billing-old', 'deployment', 'billing');
  const billingNew = { ...k8s('k:billing-new', 'deployment', 'billing'), nativeId: '11111111-2222-4333-8444-555555555555' };
  const config = k8s('k:config', 'configmap', 'auth-config');
  const gateway = k8s('k:gateway', 'service', 'gateway');
  const elsewhere = { ...k8s('k:other', 'deployment', 'reports'), kubeContext: 'eks-prod', discoveryKey: 'eks-prod/orders/Deployment/reports', sourceId: 'kubernetes:context:eks-prod' };
  const calls = [];
  const subject = await fixture({
    kubernetesAdapter: {
      listContexts: () => [],
      async preview(input) {
        calls.push(input);
        if (input.contexts[0] === 'eks-prod') throw new Error('Unauthorized');
        return {
          sources: [{ id: 'kubernetes:context:eks-dev', type: 'kubernetes', provider: 'kubernetes', context: 'eks-dev', namespaces: input.namespaces }],
          nodes: [auth, newPod, billingNew, gateway],
          relationships: [{ id: 'owns-new', sourceNodeId: 'k:auth', targetNodeId: 'k:pod-new', relationType: 'owns', status: 'automatic' }],
          health: [], capabilities: [], failures: [],
        };
      },
    },
  });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'kubernetes' } });
    const projectId = created.body.id;
    await subject.request(`/projects/${projectId}/graph`, {
      method: 'PUT',
      body: { expectedRevision: 0, document: {
        projectId,
        nodes: [auth, oldPod, billingOld, config, gateway, elsewhere],
        edges: [
          { id: 'owns-old', sourceNodeId: 'k:auth', targetNodeId: 'k:pod-old', relationType: 'owns', status: 'automatic' },
          { id: 'drawn', sourceNodeId: 'k:gateway', targetNodeId: 'k:pod-old', relationType: 'routes_to', status: 'manual' },
        ],
        layout: { 'k:pod-old': { x: 300, y: 120 }, 'k:billing-old': { x: 40, y: 40 } },
      } },
    });

    const checked = await subject.request(`/projects/${projectId}/discovery/kubernetes/drift`, { method: 'POST', body: {} });
    assert.equal(checked.status, 200);
    assert.deepEqual(calls.map(call => [call.contexts[0], call.namespaces]), [['eks-dev', ['orders']], ['eks-prod', ['orders']]]);
    assert.equal(checked.body.present, 2);
    const byNode = Object.fromEntries(checked.body.changes.map(item => [item.nodeId, item]));
    assert.equal(byNode['k:pod-old'].change, 'replaced');
    assert.deepEqual(byNode['k:pod-old'].successors, [{ id: 'k:pod-new', name: 'auth-5c4b3a2f1e-q9w8e' }]);
    assert.equal(byNode['k:billing-old'].change, 'recreated');
    assert.equal(byNode['k:config'].change, 'gone');
    // An unreachable context marks nothing as gone.
    assert.equal(byNode['k:other'], undefined);
    assert.deepEqual(checked.body.contexts.find(item => item.context === 'eks-prod'), { context: 'eks-prod', namespaces: ['orders'], status: 'unreachable', error: 'Unauthorized' });

    const applied = await subject.request(`/projects/${projectId}/discovery/kubernetes/drift-apply`, { method: 'POST', body: { expectedRevision: 1 } });
    assert.equal(applied.status, 200);
    const { nodes, edges, layout } = applied.body.document;
    const ids = nodes.map(node => node.id).sort();
    assert.deepEqual(ids, ['k:auth', 'k:billing-old', 'k:gateway', 'k:other', 'k:pod-new']);
    // The recreated workload keeps its place and takes the new uid.
    assert.equal(nodes.find(node => node.id === 'k:billing-old').nativeId, '11111111-2222-4333-8444-555555555555');
    // The new pod takes the old one's place and the relationship drawn by hand.
    assert.deepEqual(layout['k:pod-new'], { x: 300, y: 120 });
    assert.ok(edges.some(edge => edge.sourceNodeId === 'k:gateway' && edge.targetNodeId === 'k:pod-new' && edge.status === 'manual'));
    assert.ok(edges.some(edge => edge.sourceNodeId === 'k:auth' && edge.targetNodeId === 'k:pod-new'));
    assert.ok(!edges.some(edge => edge.targetNodeId === 'k:pod-old'));
    const changes = await subject.request(`/projects/${projectId}/changes`);
    assert.match(changes.body[0].reason, /Refresh 3 resources that changed where they live/);

    const again = await subject.request(`/projects/${projectId}/discovery/kubernetes/drift-apply`, { method: 'POST', body: { expectedRevision: applied.body.revision } });
    assert.equal(again.status, 409);
  } finally {
    await subject.close();
  }
});

test('API refresh also moves the membership of a replaced workload and detaches a gone pod, so reconcile does not draw them again (#239)', async () => {
  const { ApmDatabase } = require('../lib/apm/database');
  const apmDatabase = new ApmDatabase({ filePath: ':memory:' });
  const context = 'arn:aws:eks:us-east-1:1:cluster/dev';
  const live = (id, resourceType, kind, name) => ({
    id, provider: 'kubernetes', resourceType, kind, name, nativeId: id === 'k:new-deploy' ? '00000000-0000-4000-8000-000000000001' : '00000000-0000-4000-8000-000000000002',
    kubeContext: context, namespace: 'backend360', sourceId: `kubernetes:context:${context}`, discoveryKey: `${context}/backend360/${kind}/${name}`,
  });
  const subject = await fixture({
    apmDatabase,
    kubernetesAdapter: {
      listContexts: () => [],
      async preview() {
        return {
          sources: [{ id: `kubernetes:context:${context}`, type: 'kubernetes', provider: 'kubernetes', context }],
          nodes: [live('k:new-deploy', 'deployment', 'Deployment', 'authv1-20261008-155437-6b16cc3'), live('k:new-pod', 'pod', 'Pod', 'authv1-20261008-155437-6b16cc3-65b67db6dc-7zdgr')],
          relationships: [], health: [], capabilities: [], failures: [],
        };
      },
    },
  });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'dev' } });
    const application = apmDatabase.createApplication({ profileId: 'local:dev', region: 'us-east-1', name: 'Dev' });
    apmDatabase.updateArchitectureProjectLink(application.id, created.body.id);
    for (const [kind, name] of [['Deployment', 'authv1-3.9.1'], ['Pod', 'authv1-3.9.1-64c66865cd-zjqhc']]) {
      apmDatabase.addResource(application.id, { type: 'kubernetes', kind, name, key: `${context}/backend360/${kind}/${name}`, kubeContext: context, namespace: 'backend360', associationSource: 'manual' });
    }
    // Reconcile projects both members into the map (apm-resource nodes).
    const { ApplicationRegistryService } = require('../lib/kua/applicationRegistryService');
    new ApplicationRegistryService({ database: apmDatabase, architectureDatabase: subject.database }).reconcile(apmDatabase.getApplication(application.id));
    const before = (await subject.request(`/projects/${created.body.id}/graph`)).body;
    assert.deepEqual(before.document.nodes.map(node => node.name).sort(), ['authv1-3.9.1', 'authv1-3.9.1-64c66865cd-zjqhc']);

    const checked = await subject.request(`/projects/${created.body.id}/discovery/kubernetes/drift`, { method: 'POST', body: {} });
    assert.deepEqual(checked.body.changes.map(item => [item.name, item.change, item.successors[0]?.name]).sort(), [
      ['authv1-3.9.1', 'replaced', 'authv1-20261008-155437-6b16cc3'],
      ['authv1-3.9.1-64c66865cd-zjqhc', 'replaced', 'authv1-20261008-155437-6b16cc3-65b67db6dc-7zdgr'],
    ]);

    const applied = await subject.request(`/projects/${created.body.id}/discovery/kubernetes/drift-apply`, { method: 'POST', body: { expectedRevision: before.revision } });
    assert.equal(applied.status, 200);
    // The members follow: the successor workload joins, the old workload and the old pod leave.
    assert.deepEqual(apmDatabase.listResources(application.id).map(resource => resource.name), ['authv1-20261008-155437-6b16cc3']);
    const names = applied.body.document.nodes.map(node => node.name);
    assert.ok(!names.includes('authv1-3.9.1'));
    assert.ok(!names.includes('authv1-3.9.1-64c66865cd-zjqhc'));
    assert.ok(names.includes('authv1-20261008-155437-6b16cc3-65b67db6dc-7zdgr'));
    assert.equal(names.filter(name => name === 'authv1-20261008-155437-6b16cc3').length, 1);
    // Checking again finds nothing to change.
    const again = await subject.request(`/projects/${created.body.id}/discovery/kubernetes/drift`, { method: 'POST', body: {} });
    assert.deepEqual(again.body.changes, []);
  } finally {
    await subject.close();
    apmDatabase.close();
  }
});

test('API checks the AWS resources of the map with the connection bound to their account and removes the gone ones (#239)', async () => {
  const { ApmDatabase } = require('../lib/apm/database');
  const { normalizeScope } = require('../lib/kua/applicationContract');
  const { ApplicationRegistryService } = require('../lib/kua/applicationRegistryService');
  const apmDatabase = new ApmDatabase({ filePath: ':memory:' });
  const calls = [];
  const subject = await fixture({
    apmDatabase,
    kubernetesAdapter: { listContexts: () => [], async preview() { return { sources: [], nodes: [], relationships: [], failures: [] }; } },
    // A Cloud Control reader that knows only the first security group.
    awsDriftReader: {
      async exists(item, location, identifier) {
        calls.push([identifier, location.profileId, location.region]);
        if (identifier === 'sg-0000000000000000b') throw Object.assign(new Error('not found'), { name: 'ResourceNotFoundException' });
        return true;
      },
    },
  });
  try {
    const created = await subject.request('/projects', { method: 'POST', body: { name: 'dev' } });
    const application = apmDatabase.createApplication({ profileId: 'local:dev', region: 'us-east-1', name: 'Dev' });
    apmDatabase.updateArchitectureProjectLink(application.id, created.body.id);
    const scope = normalizeScope({ provider: 'aws', scopeId: '073746111526', location: 'us-east-1' });
    apmDatabase.addApplicationScope(application.id, scope);
    apmDatabase.setScopeBinding(application.id, scope.key, { profileId: 'local:dev-sso', status: 'verified' });
    const node = (id, sg) => ({ id, provider: 'aws', resourceType: 'ec2', kind: 'AWS::EC2::SecurityGroup', name: sg, nativeId: `AWS::EC2::SecurityGroup:${sg}`, accountId: '073746111526', region: 'us-east-1' });
    await subject.request(`/projects/${created.body.id}/graph`, { method: 'PUT', body: { expectedRevision: 0, document: { projectId: created.body.id, nodes: [node('kept', 'sg-0000000000000000a'), node('old', 'sg-0000000000000000b')] } } });
    new ApplicationRegistryService({ database: apmDatabase, architectureDatabase: subject.database }).reconcile(apmDatabase.getApplication(application.id));
    const before = (await subject.request(`/projects/${created.body.id}/graph`)).body;

    const checked = await subject.request(`/projects/${created.body.id}/discovery/drift`, { method: 'POST', body: {} });
    assert.equal(checked.status, 200);
    assert.deepEqual(calls.sort(), [['sg-0000000000000000a', 'local:dev-sso', 'us-east-1'], ['sg-0000000000000000b', 'local:dev-sso', 'us-east-1']]);
    assert.deepEqual(checked.body.changes.map(change => [change.nodeId, change.provider, change.change]), [['old', 'aws', 'gone']]);
    assert.equal(checked.body.aws.present, 1);

    const applied = await subject.request(`/projects/${created.body.id}/discovery/drift-apply`, { method: 'POST', body: { expectedRevision: before.revision } });
    assert.equal(applied.status, 200);
    assert.deepEqual(applied.body.document.nodes.map(item => item.id), ['kept']);
  } finally {
    await subject.close();
    apmDatabase.close();
  }
});

test('saved path filters need Pro or Team; isolating a path and removing saved ones never do', async () => {
  const saved = { id: 'p1', name: 'Orders chain', rootId: 'node:a', direction: 'downstream', depth: 2 };
  const previous = { plan: process.env.KUA_PLAN, packaged: process.env.KUA_PACKAGED };
  delete process.env.KUA_PACKAGED;
  const attempt = async plan => {
    process.env.KUA_PLAN = plan;
    const subject = await fixture();
    try {
      const created = await subject.request('/projects', { method: 'POST', body: { name: `paths-${plan}` } });
      const projectId = created.body.id;
      await subject.request(`/projects/${projectId}/graph`, { method: 'PUT', body: { expectedRevision: 0, document: { projectId } } });
      return await subject.request(`/projects/${projectId}/operations`, { method: 'POST', body: { expectedRevision: 1, operation: { type: 'view.set', value: { savedPaths: [saved, { ...saved, depth: 9 }, { id: '', name: 'x', rootId: 'y' }] } } } });
    } finally { await subject.close(); }
  };
  try {
    const blocked = await attempt('free');
    assert.equal(blocked.status, 403);
    assert.equal(blocked.body.code, 'PLAN_REQUIRED');
    assert.equal(blocked.body.feature, 'savedPathFilters');
    const ok = await attempt('pro');
    assert.equal(ok.status, 200);
    assert.deepEqual(ok.body.document.view.savedPaths, [saved], 'duplicated and empty entries are dropped');
  } finally {
    if (previous.plan === undefined) delete process.env.KUA_PLAN; else process.env.KUA_PLAN = previous.plan;
    if (previous.packaged !== undefined) process.env.KUA_PACKAGED = previous.packaged;
  }
});

test('the discovery of a provider whose plugin is off answers PLUGIN_DISABLED and reads nothing', async () => {
  const calls = [];
  const subject = await fixture({
    vercelDiscoveryService: { async preview(input) { calls.push(input); return { nodes: [], scope: { provider: 'vercel' } }; } },
    providerActive: id => id !== 'vercel',
  });
  try {
    const preview = await subject.request('/clouds/vercel/architecture/preview', { method: 'POST' });
    assert.equal(preview.status, 404);
    assert.equal(preview.body.code, 'PLUGIN_DISABLED');
    const project = await subject.request('/projects/any/discovery/vercel/preview', { method: 'POST' });
    assert.equal(project.body.code, 'PLUGIN_DISABLED');
    assert.deepEqual(calls, []);
  } finally {
    await subject.close();
  }
});

test('Proxmox VE discovery is read while its plugin is on, and answers PLUGIN_DISABLED while it is off (#195)', async () => {
  const calls = [];
  let on = true;
  const subject = await fixture({
    proxmoxDiscoveryService: { async preview(input) { calls.push(input); return { nodes: [], sources: [], scope: { provider: 'proxmox', scopeId: 'homelab' } }; } },
    providerActive: id => id !== 'proxmox' || on,
  });
  try {
    const read = await subject.request('/clouds/proxmox/architecture/preview', { method: 'POST' });
    assert.equal(read.status, 200);
    assert.deepEqual(calls, [{ profileId: 'local:dev' }]);
    on = false;
    const off = await subject.request('/clouds/proxmox/architecture/preview', { method: 'POST' });
    assert.equal(off.body.code, 'PLUGIN_DISABLED');
    assert.equal((await subject.request('/projects/any/discovery/proxmox/import', { method: 'POST' })).body.code, 'PLUGIN_DISABLED');
    assert.equal(calls.length, 1);
  } finally {
    await subject.close();
  }
});

test('Docker hosts and database connections are added to any map: the Docker host may be named in the body (#197)', async () => {
  const calls = [];
  let dockerOn = true;
  const fake = provider => ({
    async preview(input) { calls.push([provider, 'preview', input.profileId]); return { nodes: [], sources: [], relationships: [], scope: { provider } }; },
    async importSelection(projectId, input) { calls.push([provider, 'import', input.profileId]); return { revision: 2, document: { nodes: [], edges: [] } }; },
  });
  const subject = await fixture({ dockerDiscoveryService: fake('docker'), databaseDiscoveryService: fake('mysql'), providerActive: id => id !== 'docker' || dockerOn });
  try {
    const project = (await subject.request('/projects', { method: 'POST', body: { name: 'shop' } })).body;
    assert.equal((await subject.request(`/projects/${project.id}/discovery/docker/preview`, { method: 'POST', body: { profileId: 'docker-host-1' } })).status, 200);
    await subject.request(`/projects/${project.id}/discovery/docker/import`, { method: 'POST', body: { profileId: 'docker-host-1', selectedNodeIds: ['n'] } });
    // A database preview reads every connection; a profileId in the body changes nothing.
    assert.equal((await subject.request(`/projects/${project.id}/discovery/mysql/preview`, { method: 'POST', body: { profileId: 'docker-host-1' } })).status, 200);
    assert.deepEqual(calls, [['docker', 'preview', 'docker-host-1'], ['docker', 'import', 'docker-host-1'], ['mysql', 'preview', 'local:dev']]);
    dockerOn = false;
    assert.equal((await subject.request(`/projects/${project.id}/discovery/docker/preview`, { method: 'POST', body: {} })).body.code, 'PLUGIN_DISABLED');
  } finally {
    await subject.close();
  }
});
