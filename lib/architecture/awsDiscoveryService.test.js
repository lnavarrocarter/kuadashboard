'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ArchitectureDatabase } = require('./database');
const { ArchitectureGraphService } = require('./graphService');
const { ArchitectureAwsDiscoveryService, mergeResources } = require('./awsDiscoveryService');

function fixture({ deploymentResources, inventory, inventoryCalls, now } = {}) {
  const database = new ArchitectureDatabase({ filePath: ':memory:' });
  const graphService = new ArchitectureGraphService({ database });
  const calls = [];
  const deploymentReader = {
    async listDeployments(input) { calls.push(['list', input]); return { deployments: [] }; },
    async preview(input) {
      calls.push(['preview', input]);
      return {
        estimate: { awsRequests: 1, kubernetesRequests: 0 },
        resources: deploymentResources || [
          {
            type: 'lambda', key: 'AWS::Lambda::Function:orders-worker', arn: null,
            name: 'orders-worker', kind: 'AWS::Lambda::Function', stackName: 'orders', logicalId: 'Worker',
          },
          {
            type: 'sqs', key: 'AWS::SQS::Queue:https://sqs.us-east-1.amazonaws.com/123/orders', arn: null,
            name: 'orders', kind: 'AWS::SQS::Queue', stackName: 'orders', logicalId: 'Queue',
          },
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
  const inventoryReader = {
    async analyze(input) {
      inventoryCalls?.push(input);
      return inventory || {
        accountId: '', resources: [], relationships: [], failures: [], requests: 0, truncated: false,
      };
    },
  };
  return {
    database,
    calls,
    service: new ArchitectureAwsDiscoveryService({ deploymentReader, inventoryReader, relationshipReader, graphService, now }),
  };
}

test('regional previews can skip IAM policy expansion and report that choice', async () => {
  const inventoryCalls = [];
  const subject = fixture({ inventoryCalls });
  try {
    const preview = await subject.service.preview({
      profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', includeIamRoleReferences: false, maxResources: 2000,
    });
    assert.equal(inventoryCalls[0].includeIamRoleReferences, false);
    assert.equal(inventoryCalls[0].maxResources, 2000);
    assert.equal(preview.estimate.iamRoleReferencesIncluded, false);
    assert.equal(preview.estimate.resourceLimit, 2000);
  } finally {
    subject.database.close();
  }
});

test('normalizes AWS deployment resources as deterministic evidence-backed candidates', async () => {
  const subject = fixture();
  try {
    const input = {
      profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'],
    };
    const first = await subject.service.preview(input);
    const second = await subject.service.preview(input);

    assert.deepEqual(first.nodes.map(node => node.id), second.nodes.map(node => node.id));
    assert.equal(first.scope.id, 'aws:123456789012:us-east-1');
    assert.equal(first.sources[0].readOnly, true);
    assert.equal(first.nodes[0].evidence[0].type, 'cloudformation_resource');
    assert.equal(first.relationshipSuggestions.length, 1);
    assert.equal(first.relationshipSuggestions[0].status, 'suggested');
    assert.deepEqual(first.relationshipAnalysis.supportedEvidence, [
      'cloudformation_reference', 'aws_inventory', 'eventbridge_target', 'lambda_event_source_mapping', 'asl_reference', 'lambda_environment_variable', 'iam_role_policy', 'lambda_code_reference', 'sns_subscription',
      'elb_target_group_attachment', 'ecs_load_balancer', 'elb_lambda_target', 'elb_instance_target', 'route53_record', 'cloudfront_origin',
    ]);
  } finally {
    subject.database.close();
  }
});

test('surfaces a cross-stack Fn::ImportValue dependency as a recommendation to add the exporting stack', async () => {
  const database = new ArchitectureDatabase({ filePath: ':memory:' });
  const graphService = new ArchitectureGraphService({ database });
  const deploymentReader = {
    async listDeployments() { return { deployments: [] }; },
    async preview() {
      return {
        estimate: { awsRequests: 1, kubernetesRequests: 0 },
        resources: [{
          type: 'lambda', key: 'AWS::Lambda::Function:orders-worker', arn: null,
          name: 'orders-worker', kind: 'AWS::Lambda::Function', stackName: 'orders', logicalId: 'Worker',
        }],
      };
    },
  };
  const relationshipReader = {
    async analyze() {
      return {
        requests: 1,
        failures: [],
        relationships: [],
        externalReferences: [{ stackName: 'orders', sourceLogicalId: 'Worker', exportName: 'network-QueueArn', path: 'Resources.Worker.Properties.Environment.Variables.QUEUE_ARN' }],
      };
    },
  };
  const inventoryReader = { async analyze() { return { accountId: '', resources: [], relationships: [], failures: [], requests: 0, truncated: false }; } };
  const service = new ArchitectureAwsDiscoveryService({ deploymentReader, inventoryReader, relationshipReader, graphService });
  try {
    const preview = await service.preview({ profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'] });
    assert.equal(preview.relationshipAnalysis.crossStackReferences.length, 1);
    assert.equal(preview.relationshipAnalysis.crossStackReferences[0].exportName, 'network-QueueArn');
    assert.equal(preview.relationshipAnalysis.crossStackReferences[0].sourceNodeId, preview.nodes[0].id);
  } finally {
    database.close();
  }
});

test('keeps relationships that connect a newly selected resource to one already in the project', async () => {
  const subject = fixture();
  try {
    const input = { profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'] };
    const initialPreview = await subject.service.preview(input);
    const workerNode = initialPreview.nodes.find(node => node.name === 'orders-worker');
    const queueNode = initialPreview.nodes.find(node => node.name === 'orders' && node.resourceType === 'sqs');

    const project = subject.database.createProject({ profileId: 'local:dev', name: 'orders-architecture' });
    const initialGraph = subject.database.getGraph(project.id);
    subject.database.saveGraph(project.id, { ...initialGraph.document, nodes: [workerNode] }, { expectedRevision: initialGraph.revision });
    const stored = subject.database.getGraph(project.id);

    // Only the queue is selected: the worker is already in the project, so the panel does not offer
    // it. The relationship between them must still be imported.
    const graph = await subject.service.importSelection(project.id, {
      ...input, projectId: project.id, selectedNodeIds: [queueNode.id], expectedRevision: stored.revision,
    });

    const edge = graph.document.edges.find(item =>
      (item.sourceNodeId === workerNode.id && item.targetNodeId === queueNode.id) ||
      (item.sourceNodeId === queueNode.id && item.targetNodeId === workerNode.id));
    assert.ok(edge, 'the relationship with the already-present resource must survive the import');
    // The already-present resource must not be duplicated by travelling as context.
    assert.equal(graph.document.nodes.filter(node => node.id === workerNode.id).length, 1);
  } finally {
    subject.database.close();
  }
});

test('marks preview resources already present in the project graph, so the panel can show them as already added', async () => {
  const subject = fixture();
  try {
    const input = { profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'] };
    const initialPreview = await subject.service.preview(input);
    const workerNode = initialPreview.nodes.find(node => node.name === 'orders-worker');
    const queueNode = initialPreview.nodes.find(node => node.name === 'orders' && node.resourceType === 'sqs');

    const project = subject.database.createProject({ profileId: 'local:dev', name: 'orders-architecture' });
    const graph = subject.database.getGraph(project.id);
    subject.database.saveGraph(project.id, { ...graph.document, nodes: [workerNode] }, { expectedRevision: graph.revision });

    const preview = await subject.service.preview({ ...input, projectId: project.id });

    const previewWorkerNode = preview.nodes.find(node => node.id === workerNode.id);
    const previewQueueNode = preview.nodes.find(node => node.id === queueNode.id);
    assert.equal(previewWorkerNode.alreadyInGraph, true);
    assert.equal(previewWorkerNode.existingNodeId, workerNode.id);
    assert.equal(previewQueueNode.alreadyInGraph, false);
    assert.equal(previewQueueNode.existingNodeId, null);
  } finally {
    subject.database.close();
  }
});

test('never marks resources as already added when no project is given (regional inventory without a linked project)', async () => {
  const subject = fixture();
  try {
    const preview = await subject.service.preview({ profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'] });
    assert.ok(preview.nodes.every(node => node.alreadyInGraph === false && node.existingNodeId === null));
  } finally {
    subject.database.close();
  }
});

test('keeps same-named non-regional resources from different stacks distinct', () => {
  const resources = mergeResources([
    {
      type: 'glue', key: 'AWS::Glue::Job:payments/TransformJob', arn: null,
      name: 'TransformJob', kind: 'AWS::Glue::Job', stackName: 'payments', logicalId: 'TransformJob',
    },
    {
      type: 'glue', key: 'AWS::Glue::Job:reporting/TransformJob', arn: null,
      name: 'TransformJob', kind: 'AWS::Glue::Job', stackName: 'reporting', logicalId: 'TransformJob',
    },
  ]);

  assert.equal(resources.length, 2);
  assert.deepEqual(resources.map(resource => resource.identity), [
    'AWS::Glue::Job:payments/TransformJob',
    'AWS::Glue::Job:reporting/TransformJob',
  ]);
});

test('identifies an application from regional AWS inventory without CloudFormation stacks', async () => {
  const workflowArn = 'arn:aws:states:us-east-1:123456789012:stateMachine:orders';
  const lambdaKey = 'AWS::Lambda::Function:orders-worker';
  const subject = fixture({
    inventory: {
      accountId: '123456789012',
      requests: 6,
      failures: [],
      truncated: false,
      resources: [
        {
          type: 'eventbridge', key: 'AWS::Events::Rule:default|orders', identity: 'AWS::Events::Rule:default|orders',
          arn: 'arn:aws:events:us-east-1:123456789012:rule/orders', name: 'orders', service: 'default',
          kind: 'AWS::Events::Rule', stackName: '', logicalId: '', sourceType: 'inventory',
        },
        {
          type: 'stepfunctions', key: workflowArn, identity: workflowArn, arn: workflowArn, name: 'orders',
          kind: 'AWS::StepFunctions::StateMachine', stackName: '', logicalId: '', sourceType: 'inventory',
        },
        {
          type: 'lambda', key: lambdaKey, identity: lambdaKey,
          arn: 'arn:aws:lambda:us-east-1:123456789012:function:orders-worker', name: 'orders-worker',
          kind: 'AWS::Lambda::Function', stackName: '', logicalId: '', sourceType: 'inventory',
        },
      ],
      relationships: [
        {
          sourceKey: 'AWS::Events::Rule:default|orders', targetKey: workflowArn,
          relationType: 'triggers', confidence: 0.99, evidence: [{ type: 'eventbridge_target' }],
        },
        {
          sourceKey: workflowArn, targetKey: lambdaKey,
          relationType: 'invokes', confidence: 0.98, evidence: [{ type: 'asl_reference' }],
        },
      ],
    },
  });
  try {
    const preview = await subject.service.preview({
      profileId: 'local:dev', region: 'us-east-1', stackNames: [],
    });

    assert.equal(preview.scope.accountId, '123456789012');
    assert.deepEqual(preview.nodes.map(node => node.name), ['orders', 'orders', 'orders-worker']);
    assert.deepEqual(preview.relationshipSuggestions.map(edge => edge.relationType), ['triggers', 'invokes']);
    assert.equal(preview.applicationCandidates.length, 1);
    assert.equal(preview.applicationCandidates[0].resourceCount, 3);
    assert.equal(preview.applicationCandidates[0].relationshipCount, 2);
    assert.deepEqual(preview.applicationCandidates[0].nodeIds, preview.nodes.map(node => node.id));
    assert.deepEqual(preview.applicationCandidates[0].resourceTypes, [
      { type: 'eventbridge', count: 1 },
      { type: 'stepfunctions', count: 1 },
      { type: 'lambda', count: 1 },
    ]);
    assert.deepEqual(preview.applicationCandidates[0].entrypoints.map(item => item.type), [
      'eventbridge', 'stepfunctions',
    ]);
    assert.equal(preview.sources[0].type, 'aws_inventory');
    assert.equal(preview.estimate.awsRequests, 6);
    assert.equal(subject.calls.length, 0);
  } finally {
    subject.database.close();
  }
});

test('limits CloudFormation previews to selected stack resources', async () => {
  const workflowArn = 'arn:aws:states:us-east-1:123456789012:stateMachine:orders';
  const subject = fixture({
    deploymentResources: [
      {
        type: 'stepfunctions', key: `AWS::StepFunctions::StateMachine:${workflowArn}`,
        arn: workflowArn, name: 'orders', kind: 'AWS::StepFunctions::StateMachine',
        stackName: 'orders', logicalId: 'Workflow',
      },
      {
        type: 'sqs', key: 'AWS::SQS::Queue:https://sqs.us-east-1.amazonaws.com/123456789012/orders',
        arn: null, name: 'orders', kind: 'AWS::SQS::Queue', stackName: 'orders', logicalId: 'Queue',
      },
    ],
    inventory: {
      accountId: '123456789012', requests: 4, failures: [], truncated: false,
      resources: [
        {
          type: 'stepfunctions', key: workflowArn, identity: workflowArn, arn: workflowArn, name: 'orders',
          kind: 'AWS::StepFunctions::StateMachine', stackName: '', logicalId: '', sourceType: 'inventory',
        },
        {
          type: 'lambda', key: 'AWS::Lambda::Function:unrelated-worker', identity: 'AWS::Lambda::Function:unrelated-worker',
          arn: 'arn:aws:lambda:us-east-1:123456789012:function:unrelated-worker', name: 'unrelated-worker',
          kind: 'AWS::Lambda::Function', stackName: '', logicalId: '', sourceType: 'inventory',
        },
      ],
      relationships: [{ sourceKey: workflowArn, targetKey: 'AWS::Lambda::Function:unrelated-worker', relationType: 'invokes', confidence: 0.98, evidence: [{ type: 'asl_reference' }] }],
    },
  });
  try {
    const preview = await subject.service.preview({
      profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'],
    });

    assert.deepEqual(preview.nodes.map(node => node.name), ['orders', 'orders']);
    assert.equal(preview.nodes.some(node => node.name === 'unrelated-worker'), false);
    assert.equal(preview.nodes.find(node => node.resourceType === 'stepfunctions').logicalId, 'Workflow');
    assert.equal(preview.nodes.find(node => node.resourceType === 'sqs').logicalId, 'Queue');
    assert.equal(preview.sources.some(source => source.type === 'aws_inventory'), false);
    assert.equal(preview.relationshipSuggestions.length, 0);
    assert.equal(preview.estimate.awsRequests, 2);
  } finally {
    subject.database.close();
  }
});

test('hides Lambda permissions while attaching their evidence to API routes', () => {
  const preview = require('./awsDiscoveryService').normalizePreview({
    profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'],
    resources: [
      { type: 'api-route', key: 'method', name: 'GetOrders', kind: 'AWS::ApiGateway::Method', stackName: 'orders', logicalId: 'GetOrders' },
      { type: 'lambda', key: 'worker', name: 'orders-worker', kind: 'AWS::Lambda::Function', stackName: 'orders', logicalId: 'Worker' },
      { type: 'policy', key: 'permission', name: 'permission', kind: 'AWS::Lambda::Permission', stackName: 'orders', logicalId: 'GetOrdersPermission' },
    ],
    relationships: [
      { stackName: 'orders', sourceLogicalId: 'GetOrders', targetLogicalId: 'Worker', relationType: 'routes_to', confidence: 0.99, evidence: [{ type: 'cloudformation_reference', route: 'GET /orders' }] },
      { stackName: 'orders', sourceLogicalId: 'GetOrdersPermission', targetLogicalId: 'Worker', relationType: 'authorizes', confidence: 0.95, evidence: [] },
    ], failures: [], estimate: { awsRequests: 1 },
  });

  assert.equal(preview.nodes.some(node => node.kind === 'AWS::Lambda::Permission'), false);
  assert.deepEqual(preview.relationshipSuggestions[0].evidence.map(item => item.type), [
    'cloudformation_reference', 'lambda_permission',
  ]);
});

test('imports only confirmed candidates in one graph revision', async () => {
  const subject = fixture();
  try {
    const project = subject.database.createProject({ profileId: 'local:dev', name: 'orders' });
    const preview = await subject.service.preview({
      profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'],
    });
    const graph = await subject.service.importSelection(project.id, {
      profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'],
      selectedNodeIds: preview.nodes.map(node => node.id), expectedRevision: 0, author: 'local:dev',
      automaticEdgeThreshold: 0.85,
    });

    assert.equal(graph.revision, 1);
    assert.deepEqual(graph.document.nodes.map(node => node.name), ['orders-worker', 'orders']);
    assert.deepEqual(graph.document.sources.map(source => source.name), ['orders']);
    assert.equal(graph.document.edges.length, 1);
    assert.equal(graph.document.edges[0].status, 'automatic');
    assert.equal(subject.database.listChanges(project.id)[0].type, 'discovery.import');
    assert.equal(subject.calls.filter(([type]) => type === 'preview').length, 1);
  } finally {
    subject.database.close();
  }
});

test('refreshes an expired preview before importing', async () => {
  let currentTime = 1_000;
  const subject = fixture({ now: () => currentTime });
  try {
    const project = subject.database.createProject({ profileId: 'local:dev', name: 'orders' });
    const input = {
      profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'],
    };
    const preview = await subject.service.preview(input);
    currentTime += 5 * 60 * 1000 + 1;

    await subject.service.importSelection(project.id, {
      ...input, selectedNodeIds: preview.nodes.map(node => node.id), expectedRevision: 0,
    });

    assert.equal(subject.calls.filter(([type]) => type === 'preview').length, 2);
  } finally {
    subject.database.close();
  }
});

test('keeps a rejected automatic relationship rejected after rediscovery', async () => {
  const subject = fixture();
  try {
    const project = subject.database.createProject({ profileId: 'local:dev', name: 'reviews' });
    const input = {
      profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'],
      expectedRevision: 0, author: 'local:dev', automaticEdgeThreshold: 0.85,
    };
    const preview = await subject.service.preview(input);
    const imported = await subject.service.importSelection(project.id, {
      ...input, selectedNodeIds: preview.nodes.map(node => node.id),
    });
    const edgeId = imported.document.edges[0].id;
    const rejected = subject.service.graphService.applyOperation(project.id, {
      type: 'edge.review', subjectId: edgeId, value: { decision: 'reject' },
    }, { expectedRevision: 1, author: 'local:dev' });
    assert.equal(rejected.document.edges[0].status, 'rejected');

    const rediscovered = await subject.service.importSelection(project.id, {
      ...input, expectedRevision: 2, selectedNodeIds: preview.nodes.map(node => node.id),
    });
    assert.equal(rediscovered.document.edges[0].status, 'rejected');
  } finally {
    subject.database.close();
  }
});

test('previews CloudFormation sync changes without mutating the graph', async () => {
  const subject = fixture({
    deploymentResources: [
      {
        type: 'lambda', key: 'AWS::Lambda::Function:orders-worker', arn: null,
        name: 'orders-worker-v2', kind: 'AWS::Lambda::Function', stackName: 'orders', logicalId: 'Worker',
      },
      {
        type: 'sqs', key: 'AWS::SQS::Queue:https://sqs.us-east-1.amazonaws.com/123/orders', arn: null,
        name: 'orders', kind: 'AWS::SQS::Queue', stackName: 'orders', logicalId: 'Queue',
      },
      {
        type: 's3', key: 'AWS::S3::Bucket:orders-audit', arn: null,
        name: 'orders-audit', kind: 'AWS::S3::Bucket', stackName: 'orders', logicalId: 'AuditBucket',
      },
    ],
  });
  try {
    const project = subject.database.createProject({ profileId: 'local:dev', name: 'sync-preview' });
    const input = { profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: ['orders'] };
    subject.service.graphService.applyOperation(project.id, {
      type: 'discovery.import',
      value: {
        scopes: [{ id: 'aws:123456789012:us-east-1', provider: 'aws', profileId: 'local:dev', accountId: '123456789012', region: 'us-east-1' }],
        sources: [{ id: 'aws:cloudformation:123456789012:us-east-1:orders', type: 'cloudformation', provider: 'aws', accountId: '123456789012', region: 'us-east-1', name: 'orders' }],
        nodes: [
          {
            id: 'existing-worker', name: 'orders-worker', provider: 'aws', accountId: '123456789012', region: 'us-east-1',
            resourceType: 'lambda', kind: 'AWS::Lambda::Function', nativeId: 'AWS::Lambda::Function:orders-worker',
            discoveryKey: 'AWS::Lambda::Function:orders-worker', sourceId: 'aws:cloudformation:123456789012:us-east-1:orders',
            stackName: 'orders', logicalId: 'Worker', evidence: [{ type: 'cloudformation_resource', sourceId: 'aws:cloudformation:123456789012:us-east-1:orders', values: ['orders', 'Worker', 'AWS::Lambda::Function'] }],
          },
          {
            id: 'existing-table', name: 'orders-table', provider: 'aws', accountId: '123456789012', region: 'us-east-1',
            resourceType: 'dynamodb', kind: 'AWS::DynamoDB::Table', nativeId: 'AWS::DynamoDB::Table:orders-table',
            discoveryKey: 'AWS::DynamoDB::Table:orders-table', sourceId: 'aws:cloudformation:123456789012:us-east-1:orders',
            stackName: 'orders', logicalId: 'Table', evidence: [{ type: 'cloudformation_resource', sourceId: 'aws:cloudformation:123456789012:us-east-1:orders', values: ['orders', 'Table', 'AWS::DynamoDB::Table'] }],
          },
        ],
        edges: [],
      },
    }, { expectedRevision: 0, author: 'local:dev' });

    const before = subject.database.getGraph(project.id);
    const sync = await subject.service.previewSync(project.id, input);
    const after = subject.database.getGraph(project.id);

    assert.equal(after.revision, before.revision);
    assert.equal(sync.summary.resources.changed, 1);
    assert.equal(sync.summary.resources.new, 2);
    assert.equal(sync.summary.resources.missing, 1);
    assert.deepEqual(sync.resources.changed[0].node.id, 'existing-worker');
    assert.equal(sync.resources.changed[0].preview.name, 'orders-worker-v2');
    assert.equal(sync.resources.missing[0].node.name, 'orders-table');
    assert.equal(sync.summary.changeCount, 5);
  } finally {
    subject.database.close();
  }
});

test('previews regional load balancer paths with portable nodes and reviewable relationships', async () => {
  const accountId = '123456789012';
  const region = 'us-east-1';
  const lbArn = `arn:aws:elasticloadbalancing:${region}:${accountId}:loadbalancer/app/orders/0123456789abcdef`;
  const targetArn = `arn:aws:elasticloadbalancing:${region}:${accountId}:targetgroup/orders-api/0123456789abcdef`;
  const serviceArn = `arn:aws:ecs:${region}:${accountId}:service/orders/orders-api`;
  const subject = fixture({ inventory: {
    accountId, failures: [], requests: 3, truncated: false,
    resources: [
      { type: 'route53-record', key: 'dns-record', identity: 'dns-record', arn: null, name: 'orders.example.com', kind: 'AWS::Route53::RecordSet', stackName: '', logicalId: '', sourceType: 'inventory' },
      { type: 'cloudfront', key: 'arn:aws:cloudfront::123456789012:distribution/D111', identity: 'arn:aws:cloudfront::123456789012:distribution/D111', arn: 'arn:aws:cloudfront::123456789012:distribution/D111', name: 'D111', kind: 'AWS::CloudFront::Distribution', stackName: '', logicalId: '', sourceType: 'inventory' },
      { type: 'loadbalancer', key: lbArn, identity: lbArn, arn: lbArn, name: 'orders', kind: 'AWS::ElasticLoadBalancingV2::LoadBalancer', stackName: '', logicalId: '', sourceType: 'inventory' },
      { type: 'targetgroup', key: targetArn, identity: targetArn, arn: targetArn, name: 'orders-api', kind: 'AWS::ElasticLoadBalancingV2::TargetGroup', stackName: '', logicalId: '', sourceType: 'inventory' },
      { type: 'ecs', key: serviceArn, identity: serviceArn, arn: serviceArn, name: 'orders-api', kind: 'AWS::ECS::Service', stackName: '', logicalId: '', sourceType: 'inventory' },
    ],
    relationships: [
      { sourceKey: 'dns-record', targetKey: 'arn:aws:cloudfront::123456789012:distribution/D111', relationType: 'routes_to', confidence: 0.98, evidence: [{ type: 'route53_record' }] },
      { sourceKey: 'arn:aws:cloudfront::123456789012:distribution/D111', targetKey: lbArn, relationType: 'routes_to', confidence: 0.98, evidence: [{ type: 'cloudfront_origin' }] },
      { sourceKey: lbArn, targetKey: targetArn, relationType: 'routes_to', confidence: 0.95, evidence: [{ type: 'elb_target_group_attachment' }] },
      { sourceKey: targetArn, targetKey: serviceArn, relationType: 'routes_to', confidence: 0.99, evidence: [{ type: 'ecs_load_balancer' }] },
    ],
  } });
  try {
    const preview = await subject.service.preview({ profileId: 'local:dev', region });
    assert.deepEqual(preview.nodes.map(node => node.name), ['orders.example.com', 'D111', 'orders', 'orders-api', 'orders-api']);
    assert.equal(new Set(preview.nodes.map(node => node.id)).size, 5);
    assert.deepEqual(preview.relationshipSuggestions.map(edge => [edge.relationType, edge.status]), [
      ['routes_to', 'suggested'], ['routes_to', 'suggested'], ['routes_to', 'suggested'], ['routes_to', 'suggested'],
    ]);
    assert.deepEqual(preview.relationshipAnalysis.supportedEvidence.slice(-6), ['elb_target_group_attachment', 'ecs_load_balancer', 'elb_lambda_target', 'elb_instance_target', 'route53_record', 'cloudfront_origin']);
    assert.deepEqual(preview.relationshipSuggestions.slice(0, 2).map(edge => edge.evidence[0].type), ['route53_record', 'cloudfront_origin']);
  } finally {
    subject.database.close();
  }
});

test('inventory addresses reach the node, a moved address is a change, and a database span links to it (#463)', () => {
  const { normalizePreview, summarizeSyncPreview } = require('./awsDiscoveryService');
  const { projectTraceToArchitecture } = require('../apm/traceProjection');
  const preview = address => normalizePreview({
    profileId: 'local:dev', region: 'us-east-1', accountId: '123456789012', stackNames: [],
    resources: [
      { type: 'rds-cluster', key: 'arn:aws:rds:us-east-1:123456789012:cluster:orders', identity: 'arn:aws:rds:us-east-1:123456789012:cluster:orders', arn: 'arn:aws:rds:us-east-1:123456789012:cluster:orders',
        name: 'orders', kind: 'AWS::RDS::DBCluster', stackName: '', logicalId: '', sourceType: 'inventory',
        network: { endpoints: ['orders.cluster-abc.us-east-1.rds.amazonaws.com', 'orders.cluster-ro-abc.us-east-1.rds.amazonaws.com'], privateAddress: '', publicAddress: '', hostname: '', port: 5432, engine: 'aurora-postgresql' } },
      { type: 'ec2', key: 'arn:aws:ec2:us-east-1:123456789012:instance/i-0abc', identity: 'arn:aws:ec2:us-east-1:123456789012:instance/i-0abc', arn: 'arn:aws:ec2:us-east-1:123456789012:instance/i-0abc',
        name: 'mysql-vm', kind: 'AWS::EC2::Instance', stackName: '', logicalId: '', sourceType: 'inventory',
        network: { endpoints: [], privateAddress: address, publicAddress: '', hostname: 'ip-10-0-3-14.ec2.internal', port: null, engine: '' } },
    ], relationships: [], failures: [], estimate: { awsRequests: 3 },
  });
  const first = preview('10.0.3.14');
  const cluster = first.nodes.find(node => node.name === 'orders');
  assert.deepEqual([cluster.endpoints.length, cluster.port, cluster.engine], [2, 5432, 'aurora-postgresql']);
  const vm = first.nodes.find(node => node.name === 'mysql-vm');
  assert.equal(vm.privateAddress, '10.0.3.14');

  const graph = { projectId: 'p', nodes: first.nodes.map(node => ({ ...node })), edges: [] };
  assert.equal(summarizeSyncPreview({ graph, preview: first }).resources.changed.length, 0);
  assert.deepEqual(summarizeSyncPreview({ graph, preview: preview('10.0.3.20') }).resources.changed.map(item => item.node.name), ['mysql-vm']);

  const span = (spanId, address, system) => ({ traceId: 't', spanId, parentSpanId: '', serviceName: 'api', name: 'query', kind: 3, statusCode: 0, resource: {},
    attributes: { 'db.system.name': system, 'server.address': address }, startTime: new Date().toISOString(), endTime: new Date().toISOString() });
  const projection = projectTraceToArchitecture({ traceId: 't', links: [], spans: [
    span('a', 'orders.cluster-ro-abc.us-east-1.rds.amazonaws.com', 'postgresql'), span('b', '10.0.3.14', 'mysql'), span('c', 'ip-10-0-3-14.ec2.internal', 'mysql'), span('d', '10.9.9.9', 'mysql'),
  ] }, { id: 'p', name: 'p', profileId: 'local:dev' }, { document: graph });
  const target = id => projection.spans.find(item => item.spanId === id).databaseTarget;
  assert.equal(target('a').node.id, cluster.id, 'the Aurora reader endpoint links to the cluster');
  assert.equal(target('b').node.id, vm.id, 'a database on an EC2 instance links to the instance by private IP');
  assert.equal(target('c').node.id, vm.id, 'and by private DNS name');
  assert.equal(target('d').status, 'unmatched');
});
