'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createAwsRegionalInventoryReader: createReader } = require('./awsRegionalInventoryReader');

// EC2 and RDS (#463) answer empty unless a test gives them answers.
const emptyClient = { async send() { return {}; } };
const createAwsRegionalInventoryReader = options => createReader({ ec2Factory: () => emptyClient, rdsFactory: () => emptyClient, ...options });

test('identifies a connected AWS application from regional inventory and definitions', async () => {
  const accountId = '123456789012';
  const region = 'us-east-1';
  const workerArn = `arn:aws:lambda:${region}:${accountId}:function:orders-worker`;
  const queueArn = `arn:aws:sqs:${region}:${accountId}:orders-queue`;
  const workflowArn = `arn:aws:states:${region}:${accountId}:stateMachine:orders-workflow`;
  const ruleArn = `arn:aws:events:${region}:${accountId}:rule/orders-created`;
  const calls = [];
  const client = responses => ({
    async send(command) {
      calls.push(command.constructor.name);
      return responses[command.constructor.name] || {};
    },
  });
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({
      ListFunctionsCommand: { Functions: [{ FunctionName: 'orders-worker', FunctionArn: workerArn }] },
      ListEventSourceMappingsCommand: {
        EventSourceMappings: [{
          UUID: 'mapping-1', State: 'Enabled', BatchSize: 10,
          EventSourceArn: queueArn, FunctionArn: workerArn,
        }],
      },
    }),
    eventBridgeFactory: () => client({
      ListEventBusesCommand: { EventBuses: [{ Name: 'default' }] },
      ListRulesCommand: { Rules: [{
        Name: 'orders-created', Arn: ruleArn, State: 'ENABLED',
        EventPattern: JSON.stringify({ source: ['orders'] }),
      }] },
      ListTargetsByRuleCommand: { Targets: [
        { Id: 'queue', Arn: queueArn },
        { Id: 'workflow', Arn: workflowArn },
      ] },
    }),
    sfnFactory: () => client({
      ListStateMachinesCommand: { stateMachines: [{ name: 'orders-workflow', stateMachineArn: workflowArn }] },
      DescribeStateMachineCommand: {
        definition: JSON.stringify({
          StartAt: 'Process order',
          States: {
            'Process order': { Type: 'Task', Resource: workerArn, End: true },
          },
        }),
      },
    }),
    snsFactory: () => client({ ListTopicsCommand: { Topics: [] } }),
  });

  const result = await reader.analyze({ profileId: 'local:dev', region });

  assert.equal(result.accountId, accountId);
  assert.equal(result.failures.length, 0);
  assert.deepEqual(result.resources.map(resource => resource.name).sort(), [
    'orders-created', 'orders-queue', 'orders-worker', 'orders-workflow',
  ]);
  assert.deepEqual(result.relationships.map(relationship => relationship.relationType).sort(), [
    'invokes', 'triggers', 'triggers', 'triggers',
  ]);
  assert.deepEqual(result.relationships.map(relationship => relationship.evidence[0].type).sort(), [
    'asl_reference', 'eventbridge_target', 'eventbridge_target', 'lambda_event_source_mapping',
  ]);
  const eventEvidence = result.relationships
    .flatMap(relationship => relationship.evidence)
    .find(evidence => evidence.type === 'eventbridge_target');
  assert.equal(eventEvidence.eventPattern, JSON.stringify({ source: ['orders'] }));
  assert.equal(result.requests, calls.length + 3, "plus DescribeInstances, DescribeDBClusters and DescribeDBInstances (#463)");
  assert.deepEqual(calls, [
    'ListFunctionsCommand', 'ListEventSourceMappingsCommand',
    'ListStateMachinesCommand', 'DescribeStateMachineCommand',
    'ListEventBusesCommand', 'ListRulesCommand', 'ListTargetsByRuleCommand',
    'ListTopicsCommand',
  ]);
});

test('stops before AWS when the request budget is exhausted', async () => {
  let sends = 0;
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => ({ async send() { sends += 1; return {}; } }),
    eventBridgeFactory: () => ({ async send() { sends += 1; return {}; } }),
    sfnFactory: () => ({ async send() { sends += 1; return {}; } }),
    snsFactory: () => ({ async send() { sends += 1; return {}; } }),
    beforeRequest() {
      throw Object.assign(new Error('AWS request budget exhausted'), { statusCode: 429 });
    },
  });

  await assert.rejects(
    reader.analyze({ profileId: 'local:dev', region: 'us-east-1' }),
    error => error.statusCode === 429,
  );
  assert.equal(sends, 0);
});

test('infers Lambda references to SQS/DynamoDB/S3 from environment variables without downloading or running the function', async () => {
  const accountId = '123456789012';
  const region = 'us-east-1';
  const dispatcherArn = `arn:aws:lambda:${region}:${accountId}:function:dispatcher`;
  const queueArn = `arn:aws:sqs:${region}:${accountId}:dispatch-queue`;
  const tableArn = `arn:aws:dynamodb:${region}:${accountId}:table/dispatch-jobs`;
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({
      ListFunctionsCommand: {
        Functions: [{
          FunctionName: 'dispatcher',
          FunctionArn: dispatcherArn,
          Environment: {
            Variables: {
              QUEUE_URL: `https://sqs.${region}.amazonaws.com/${accountId}/dispatch-queue`,
              JOBS_TABLE_ARN: tableArn,
              LOG_LEVEL: 'debug',
              API_KEY: 'super-secret-value',
            },
          },
        }],
      },
    }),
    eventBridgeFactory: () => client({ ListEventBusesCommand: { EventBuses: [] } }),
    sfnFactory: () => client({ ListStateMachinesCommand: { stateMachines: [] } }),
    snsFactory: () => client({ ListTopicsCommand: { Topics: [] } }),
  });

  const result = await reader.analyze({ profileId: 'local:dev', region });

  assert.deepEqual(result.resources.map(resource => resource.name).sort(), [
    'dispatch-jobs', 'dispatch-queue', 'dispatcher',
  ]);
  assert.equal(result.resources.find(resource => resource.name === 'dispatch-queue').kind, 'AWS::SQS::Queue');
  assert.equal(result.resources.find(resource => resource.name === 'dispatch-jobs').kind, 'AWS::DynamoDB::Table');
  assert.deepEqual(result.relationships.map(relationship => relationship.relationType).sort(), ['references', 'references']);
  const evidenceKeys = result.relationships.map(relationship => relationship.evidence[0].key).sort();
  assert.deepEqual(evidenceKeys, ['JOBS_TABLE_ARN', 'QUEUE_URL']);
  const evidenceValues = result.relationships.flatMap(relationship => relationship.evidence.map(evidence => evidence.value));
  assert.ok(!evidenceValues.includes('super-secret-value'), 'plain secret values must never be copied into evidence');
});

test('ignores environment variables that do not resolve to a known AWS resource reference', async () => {
  const { referenceFromEnvValue } = require('./awsRegionalInventoryReader');
  assert.equal(referenceFromEnvValue('super-secret-value'), null);
  assert.equal(referenceFromEnvValue(''), null);
  assert.equal(referenceFromEnvValue(undefined), null);
  assert.deepEqual(referenceFromEnvValue('arn:aws:s3:::my-bucket/prefix'), { type: 's3', name: 'my-bucket', arn: 'arn:aws:s3:::my-bucket/prefix' });
});

test('infers Lambda capability references from its execution role policies without executing anything', async () => {
  const accountId = '123456789012';
  const region = 'us-east-1';
  const dispatcherArn = `arn:aws:lambda:${region}:${accountId}:function:dispatcher`;
  const roleArn = `arn:aws:iam::${accountId}:role/dispatcher-role`;
  const managedPolicyArn = `arn:aws:iam::${accountId}:policy/dispatcher-sqs-policy`;
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const inlineDocument = encodeURIComponent(JSON.stringify({
    Statement: [{
      Effect: 'Allow',
      Action: ['dynamodb:PutItem'],
      Resource: `arn:aws:dynamodb:${region}:${accountId}:table/dispatch-jobs`,
    }],
  }));
  const managedDocument = encodeURIComponent(JSON.stringify({
    Statement: [
      { Effect: 'Allow', Action: ['sqs:SendMessage'], Resource: `arn:aws:sqs:${region}:${accountId}:dispatch-queue` },
      { Effect: 'Deny', Action: ['sqs:DeleteQueue'], Resource: '*' },
      { Effect: 'Allow', Action: ['s3:GetObject'], Resource: '*' },
    ],
  }));
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({
      ListFunctionsCommand: { Functions: [{ FunctionName: 'dispatcher', FunctionArn: dispatcherArn, Role: roleArn }] },
    }),
    eventBridgeFactory: () => client({ ListEventBusesCommand: { EventBuses: [] } }),
    sfnFactory: () => client({ ListStateMachinesCommand: { stateMachines: [] } }),
    iamFactory: () => client({
      ListAttachedRolePoliciesCommand: { AttachedPolicies: [{ PolicyName: 'dispatcher-sqs-policy', PolicyArn: managedPolicyArn }] },
      GetPolicyCommand: { Policy: { DefaultVersionId: 'v1' } },
      GetPolicyVersionCommand: { PolicyVersion: { Document: managedDocument } },
      ListRolePoliciesCommand: { PolicyNames: ['inline-dynamodb-access'] },
      GetRolePolicyCommand: { PolicyDocument: inlineDocument },
    }),
    snsFactory: () => client({ ListTopicsCommand: { Topics: [] } }),
  });

  const result = await reader.analyze({ profileId: 'local:dev', region });

  assert.deepEqual(result.resources.map(resource => resource.name).sort(), [
    'dispatch-jobs', 'dispatch-queue', 'dispatcher',
  ]);
  assert.deepEqual(result.relationships.map(relationship => relationship.relationType).sort(), ['accesses', 'accesses']);
  const evidence = result.relationships.flatMap(relationship => relationship.evidence);
  assert.deepEqual(evidence.map(item => item.type).sort(), ['iam_role_policy', 'iam_role_policy']);
  // 'Deny' statements and wildcard '*' resources must never be turned into a relationship
  assert.ok(!evidence.some(item => item.actions.includes('sqs:DeleteQueue')));
  assert.ok(!evidence.some(item => item.actions.includes('s3:GetObject')));
});

test('can skip IAM role policy scans while preserving the regional resource inventory', async () => {
  const arn = 'arn:aws:lambda:us-east-1:123456789012:function:orders-worker';
  let iamRequests = 0;
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({ ListFunctionsCommand: { Functions: [{ FunctionName: 'orders-worker', FunctionArn: arn, Role: 'arn:aws:iam::123456789012:role/worker' }] } }),
    eventBridgeFactory: () => client({ ListEventBusesCommand: { EventBuses: [] } }),
    sfnFactory: () => client({ ListStateMachinesCommand: { stateMachines: [] } }),
    iamFactory: () => ({ async send() { iamRequests += 1; return {}; } }),
    snsFactory: () => client({ ListTopicsCommand: { Topics: [] } }),
  });

  const result = await reader.analyze({ profileId: 'local:dev', region: 'us-east-1', includeIamRoleReferences: false });
  assert.equal(iamRequests, 0);
  assert.deepEqual(result.resources.map(resource => resource.name), ['orders-worker']);
  assert.equal(result.failures.length, 0);
});

test('honors the requested regional resource cap and reports truncation at that cap', async () => {
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({ ListFunctionsCommand: { Functions: [
      { FunctionName: 'worker-one', FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:worker-one' },
      { FunctionName: 'worker-two', FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:worker-two' },
      { FunctionName: 'worker-three', FunctionArn: 'arn:aws:lambda:us-east-1:123456789012:function:worker-three' },
    ] } }),
    eventBridgeFactory: () => client({ ListEventBusesCommand: { EventBuses: [] } }),
    sfnFactory: () => client({ ListStateMachinesCommand: { stateMachines: [] } }),
    iamFactory: () => client({}),
    snsFactory: () => client({ ListTopicsCommand: { Topics: [] } }),
  });

  const result = await reader.analyze({ profileId: 'local:dev', region: 'us-east-1', maxResources: 2, includeIamRoleReferences: false });
  assert.deepEqual(result.resources.map(resource => resource.name), ['worker-one', 'worker-two']);
  assert.equal(result.truncated, true);
});

test('only runs Lambda static code analysis for functions explicitly opted in via lambdaCodeAnalysisNames', async () => {
  const region = 'us-east-1';
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  let analyzedFunctionNames = [];
  const codeReader = {
    async analyze({ functionName }) {
      analyzedFunctionNames.push(functionName);
      return {
        references: [{ type: 'sqs', name: 'dispatch-queue', arn: null, files: ['index.js'] }],
        sdkClients: ['sqs'],
      };
    },
  };
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({
      ListFunctionsCommand: {
        Functions: [
          { FunctionName: 'dispatcher', FunctionArn: `arn:aws:lambda:${region}:123456789012:function:dispatcher` },
          { FunctionName: 'other-fn', FunctionArn: `arn:aws:lambda:${region}:123456789012:function:other-fn` },
        ],
      },
    }),
    eventBridgeFactory: () => client({ ListEventBusesCommand: { EventBuses: [] } }),
    sfnFactory: () => client({ ListStateMachinesCommand: { stateMachines: [] } }),
    snsFactory: () => client({ ListTopicsCommand: { Topics: [] } }),
    codeReader,
  });

  const result = await reader.analyze({ profileId: 'local:dev', region, lambdaCodeAnalysisNames: ['dispatcher'] });

  assert.deepEqual(analyzedFunctionNames, ['dispatcher']);
  assert.deepEqual(result.relationships.map(relationship => relationship.relationType), ['references']);
  assert.equal(result.relationships[0].evidence[0].type, 'lambda_code_reference');
});

test('never runs static code analysis when no codeReader is configured, even if names are provided', async () => {
  const region = 'us-east-1';
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({
      ListFunctionsCommand: { Functions: [{ FunctionName: 'dispatcher', FunctionArn: `arn:aws:lambda:${region}:123456789012:function:dispatcher` }] },
    }),
    eventBridgeFactory: () => client({ ListEventBusesCommand: { EventBuses: [] } }),
    sfnFactory: () => client({ ListStateMachinesCommand: { stateMachines: [] } }),
    snsFactory: () => client({ ListTopicsCommand: { Topics: [] } }),
  });

  const result = await reader.analyze({ profileId: 'local:dev', region, lambdaCodeAnalysisNames: ['dispatcher'] });

  assert.deepEqual(result.relationships, []);
});

test('generalizes ARN resolution so services without dedicated handling still surface as a resource instead of being dropped', () => {
  const { referenceFromArn, genericArnReference } = require('./awsRegionalInventoryReader');
  assert.deepEqual(
    referenceFromArn('arn:aws:kinesis:us-east-1:123456789012:stream/orders-stream'),
    { type: 'kinesis', name: 'orders-stream', arn: 'arn:aws:kinesis:us-east-1:123456789012:stream/orders-stream' },
  );
  assert.deepEqual(
    referenceFromArn('arn:aws:events:us-east-1:123456789012:api-destination/my-destination/abc123'),
    { type: 'events', name: 'abc123', arn: 'arn:aws:events:us-east-1:123456789012:api-destination/my-destination/abc123' },
  );
  assert.equal(genericArnReference('not-an-arn'), null);
  assert.equal(genericArnReference(''), null);
});

test('EventBridge targets that are not Lambda/SQS/Step Functions (e.g. Kinesis) are still discovered as resources', async () => {
  const region = 'us-east-1';
  const ruleArn = `arn:aws:events:${region}:123456789012:rule/orders-created`;
  const streamArn = `arn:aws:kinesis:${region}:123456789012:stream/orders-stream`;
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({ ListFunctionsCommand: { Functions: [] } }),
    sfnFactory: () => client({ ListStateMachinesCommand: { stateMachines: [] } }),
    snsFactory: () => client({ ListTopicsCommand: { Topics: [] } }),
    eventBridgeFactory: () => client({
      ListEventBusesCommand: { EventBuses: [{ Name: 'default' }] },
      ListRulesCommand: { Rules: [{ Name: 'orders-created', Arn: ruleArn, State: 'ENABLED' }] },
      ListTargetsByRuleCommand: { Targets: [{ Id: 'stream', Arn: streamArn }] },
    }),
  });

  const result = await reader.analyze({ profileId: 'local:dev', region });

  assert.deepEqual(result.resources.map(resource => resource.name).sort(), ['orders-created', 'orders-stream']);
  assert.equal(result.relationships.length, 1);
  assert.equal(result.relationships[0].relationType, 'triggers');
});

test('discovers SNS topics and their SQS/Lambda subscriptions as a fan-out relationship', async () => {
  const region = 'us-east-1';
  const topicArn = `arn:aws:sns:${region}:123456789012:order-events`;
  const queueArn = `arn:aws:sqs:${region}:123456789012:billing-queue`;
  const workerArn = `arn:aws:lambda:${region}:123456789012:function:notify-worker`;
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({ ListFunctionsCommand: { Functions: [] } }),
    sfnFactory: () => client({ ListStateMachinesCommand: { stateMachines: [] } }),
    eventBridgeFactory: () => client({ ListEventBusesCommand: { EventBuses: [] } }),
    snsFactory: () => client({
      ListTopicsCommand: { Topics: [{ TopicArn: topicArn }] },
      ListSubscriptionsByTopicCommand: {
        Subscriptions: [
          { Protocol: 'sqs', Endpoint: queueArn, SubscriptionArn: 'sub-1' },
          { Protocol: 'lambda', Endpoint: workerArn, SubscriptionArn: 'sub-2' },
          { Protocol: 'email', Endpoint: 'ops@example.com', SubscriptionArn: 'sub-3' },
          { Protocol: 'sqs', Endpoint: queueArn, SubscriptionArn: 'PendingConfirmation' },
        ],
      },
    }),
  });

  const result = await reader.analyze({ profileId: 'local:dev', region });

  assert.deepEqual(result.resources.map(resource => resource.name).sort(), [
    'billing-queue', 'notify-worker', 'order-events',
  ]);
  assert.equal(result.relationships.length, 2);
  assert.deepEqual(result.relationships.map(relationship => relationship.relationType), ['triggers', 'triggers']);
  assert.deepEqual(result.relationships.map(relationship => relationship.evidence[0].type), ['sns_subscription', 'sns_subscription']);
  // Email/http(s)/sms endpoints are never turned into resources or evidence (not AWS resources, may contain PII)
  assert.ok(!result.resources.some(resource => resource.name === 'ops@example.com'));
});

test('discovers load balancers, target groups and ECS services as a declared request path', async () => {
  const region = 'us-east-1';
  const accountId = '123456789012';
  const loadBalancerArn = `arn:aws:elasticloadbalancing:${region}:${accountId}:loadbalancer/app/orders/0123456789abcdef`;
  const targetGroupArn = `arn:aws:elasticloadbalancing:${region}:${accountId}:targetgroup/orders-api/0123456789abcdef`;
  const serviceArn = `arn:aws:ecs:${region}:${accountId}:service/orders/orders-api`;
  const calls = [];
  const ecsClient = responses => ({ async send(command) { calls.push(command.constructor.name); return responses[command.constructor.name] || {}; } });
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => ecsClient({ ListFunctionsCommand: { Functions: [] }, ListEventSourceMappingsCommand: {} }),
    eventBridgeFactory: () => ecsClient({ ListEventBusesCommand: { EventBuses: [] } }),
    sfnFactory: () => ecsClient({ ListStateMachinesCommand: { stateMachines: [] } }),
    snsFactory: () => ecsClient({ ListTopicsCommand: { Topics: [] } }),
    ecsFactory: () => ecsClient({
      ListClustersCommand: { clusterArns: ['cluster/orders'] },
      ListServicesCommand: { serviceArns: [serviceArn] },
      DescribeServicesCommand: { services: [{
        serviceName: 'orders-api', serviceArn,
        loadBalancers: [{ targetGroupArn, containerName: 'api', containerPort: 8080 }],
      }] },
    }),
    async loadBalancerReader({ beforeRequest }) {
      beforeRequest({ operation: 'DescribeLoadBalancers' });
      return {
        loadBalancers: [{
          arn: loadBalancerArn, name: 'orders', dnsName: 'orders-1.us-east-1.elb.amazonaws.com',
          listeners: [{ port: 443 }],
          targetGroups: [{
            arn: targetGroupArn, name: 'orders-api', loadBalancerArns: [loadBalancerArn],
            targetType: 'lambda', targetRefs: [{ id: `arn:aws:lambda:${region}:${accountId}:function:orders-api`, port: null, state: 'healthy' }],
          }],
        }],
        unavailable: [],
      };
    },
  });

  const result = await reader.analyze({ profileId: 'local:dev', region });
  const names = new Set(result.resources.map(resource => resource.name));
  assert.deepEqual([...names].sort(), ['orders', 'orders-api']);
  assert.ok(result.resources.some(resource => resource.type === 'lambda' && resource.name === 'orders-api'));
  assert.equal(result.resources.find(resource => resource.type === 'ecs').kind, 'AWS::ECS::Service');
  assert.equal(result.resources.find(resource => resource.type === 'loadbalancer').details.dnsName, 'orders-1.us-east-1.elb.amazonaws.com');
  assert.deepEqual(result.resources.find(resource => resource.type === 'targetgroup').details.loadBalancerArns, [loadBalancerArn]);
  assert.deepEqual(result.relationships.map(item => item.relationType), ['routes_to', 'routes_to', 'routes_to']);
  assert.deepEqual(result.relationships.map(item => item.evidence[0].type), ['elb_target_group_attachment', 'elb_lambda_target', 'ecs_load_balancer']);
  assert.equal(result.relationships[2].evidence[0].containerPort, 8080);
  assert.equal(result.requests, calls.length + 4);
});

test('adds declared DNS and CloudFront paths to the same regional discovery inventory', async () => {
  const emptyClient = () => ({ async send() { return {}; } });
  const lbArn = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/web/abcdef0123456789';
  const dnsIdentity = 'AWS::Route53::RecordSet:123456789012:ZPUBLIC:app.example.com:a:';
  const cfArn = 'arn:aws:cloudfront::123456789012:distribution/D111';
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: emptyClient, eventBridgeFactory: emptyClient, sfnFactory: emptyClient,
    snsFactory: emptyClient, ecsFactory: emptyClient,
    loadBalancerReader: async () => ({ loadBalancers: [{
      arn: lbArn, name: 'web', dnsName: 'web-123.us-east-1.elb.amazonaws.com',
      targetGroups: [{ arn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/web/abcdef0123456789', name: 'web' }],
    }], unavailable: [] }),
    publicPathReader: { async analyze({ accountId, loadBalancers }) {
      assert.equal(accountId, '123456789012');
      assert.equal(loadBalancers[0].arn, lbArn);
      return {
        resources: [
          { type: 'route53-record', key: dnsIdentity, identity: dnsIdentity, name: 'app.example.com.', kind: 'AWS::Route53::RecordSet', sourceType: 'inventory' },
          { type: 'cloudfront', key: cfArn, identity: cfArn, arn: cfArn, name: 'D111', kind: 'AWS::CloudFront::Distribution', sourceType: 'inventory' },
        ],
        relationships: [{ sourceKey: dnsIdentity, targetKey: cfArn, relationType: 'routes_to', confidence: 0.98, evidence: [{ type: 'route53_record' }] }],
        failures: [], truncated: false,
      };
    } },
  });

  const result = await reader.analyze({ profileId: 'local:dev', accountId: '123456789012', region: 'us-east-1' });
  assert.ok(result.resources.some(resource => resource.identity === dnsIdentity));
  assert.ok(result.resources.some(resource => resource.identity === cfArn));
  assert.ok(result.relationships.some(relationship => relationship.sourceKey === dnsIdentity && relationship.targetKey === cfArn));
});
test('Lambda does not fill the inventory before the other services are read (#280)', async () => {
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const fn = index => ({ FunctionName: `worker-${index}`, FunctionArn: `arn:aws:lambda:us-east-1:123456789012:function:worker-${index}` });
  const topic = name => ({ TopicArn: `arn:aws:sns:us-east-1:123456789012:${name}` });
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({ ListFunctionsCommand: { Functions: Array.from({ length: 8 }, (_, index) => fn(index)) } }),
    eventBridgeFactory: () => client({ ListEventBusesCommand: { EventBuses: [] } }),
    sfnFactory: () => client({ ListStateMachinesCommand: { stateMachines: [] } }),
    iamFactory: () => client({}),
    snsFactory: () => client({ ListTopicsCommand: { Topics: [topic('orders'), topic('alerts')] } }),
  });

  const result = await reader.analyze({ profileId: 'local:dev', region: 'us-east-1', maxResources: 5, includeIamRoleReferences: false });
  const byType = type => result.resources.filter(resource => resource.type === type).length;
  assert.equal(result.resources.length, 5, 'the cap still holds');
  assert.equal(byType('sns'), 2, 'SNS is read even though there are more Lambdas than the cap');
  assert.equal(byType('lambda'), 3, 'Lambda takes the room SNS did not need');
  assert.equal(result.truncated, true);
  assert.deepEqual(result.truncatedSources, ['lambda']);
});

test('a source alone can still use the whole cap (#280)', async () => {
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const reader = createAwsRegionalInventoryReader({
    configResolver: async () => ({}),
    lambdaFactory: () => client({ ListFunctionsCommand: { Functions: Array.from({ length: 4 }, (_, index) => ({ FunctionName: `w${index}`, FunctionArn: `arn:aws:lambda:us-east-1:123456789012:function:w${index}` })) } }),
    eventBridgeFactory: () => client({ ListEventBusesCommand: { EventBuses: [] } }),
    sfnFactory: () => client({ ListStateMachinesCommand: { stateMachines: [] } }),
    iamFactory: () => client({}),
    snsFactory: () => client({ ListTopicsCommand: { Topics: [] } }),
  });
  const result = await reader.analyze({ profileId: 'local:dev', region: 'us-east-1', maxResources: 10, includeIamRoleReferences: false });
  assert.equal(result.resources.length, 4);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.truncatedSources, []);
});

test('EC2 instances and RDS/Aurora databases keep the addresses traces name (#463)', async () => {
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const empty = () => client({ ListEventBusesCommand: { EventBuses: [] }, ListStateMachinesCommand: { stateMachines: [] }, ListTopicsCommand: { Topics: [] } });
  const reader = createReader({
    configResolver: async () => ({}), lambdaFactory: empty, eventBridgeFactory: empty, sfnFactory: empty, iamFactory: empty, snsFactory: empty,
    ec2Factory: () => client({ DescribeInstancesCommand: { Reservations: [{ OwnerId: '123456789012', Instances: [
      { InstanceId: 'i-0abc', State: { Name: 'running' }, PrivateIpAddress: '10.0.3.14', PrivateDnsName: 'ip-10-0-3-14.ec2.internal', PublicIpAddress: '203.0.113.9', PublicDnsName: '', Tags: [{ Key: 'Name', Value: 'mysql-vm' }] },
      { InstanceId: 'i-0dead', State: { Name: 'terminated' }, PrivateIpAddress: '10.0.3.99' },
    ] }] } }),
    rdsFactory: () => client({
      DescribeDBClustersCommand: { DBClusters: [{ DBClusterIdentifier: 'orders', DBClusterArn: 'arn:aws:rds:us-east-1:123456789012:cluster:orders', Engine: 'aurora-postgresql', Port: 5432,
        Endpoint: 'orders.cluster-abc.us-east-1.rds.amazonaws.com', ReaderEndpoint: 'orders.cluster-ro-abc.us-east-1.rds.amazonaws.com', CustomEndpoints: [] }] },
      DescribeDBInstancesCommand: { DBInstances: [
        { DBInstanceIdentifier: 'orders-1', DBInstanceArn: 'arn:aws:rds:us-east-1:123456789012:db:orders-1', DBClusterIdentifier: 'orders', Engine: 'aurora-postgresql', Endpoint: { Address: 'orders-1.abc.us-east-1.rds.amazonaws.com', Port: 5432 } },
        { DBInstanceIdentifier: 'legacy', DBInstanceArn: 'arn:aws:rds:us-east-1:123456789012:db:legacy', Engine: 'mysql', Endpoint: { Address: 'Legacy.abc.us-east-1.rds.amazonaws.com.', Port: 3306 } },
      ] },
    }),
  });
  const result = await reader.analyze({ profileId: 'local:dev', region: 'us-east-1', includeIamRoleReferences: false });
  assert.deepEqual(result.failures, []);
  const byName = name => result.resources.find(resource => resource.name === name);
  assert.deepEqual(byName('mysql-vm').network, { endpoints: [], privateAddress: '10.0.3.14', publicAddress: '203.0.113.9', hostname: 'ip-10-0-3-14.ec2.internal', port: null, engine: '' });
  assert.equal(byName('mysql-vm').arn, 'arn:aws:ec2:us-east-1:123456789012:instance/i-0abc');
  assert.equal(result.resources.some(resource => resource.name === 'i-0dead'), false, 'terminated instances are not inventory');
  assert.deepEqual(byName('orders').network.endpoints, ['orders.cluster-abc.us-east-1.rds.amazonaws.com', 'orders.cluster-ro-abc.us-east-1.rds.amazonaws.com']);
  assert.equal(byName('orders').kind, 'AWS::RDS::DBCluster');
  assert.deepEqual([byName('legacy').kind, byName('legacy').network.endpoints, byName('legacy').network.port, byName('legacy').network.engine],
    ['AWS::RDS::DBInstance', ['legacy.abc.us-east-1.rds.amazonaws.com'], 3306, 'mysql']);
  const member = result.relationships.find(item => item.evidence[0].type === 'rds_cluster_member');
  assert.deepEqual([member.sourceKey, member.targetKey], [byName('orders').identity, byName('orders-1').identity]);
});

test('an EC2 instance behind a load balancer gains its addresses and name from DescribeInstances (#463)', async () => {
  const client = responses => ({ async send(command) { return responses[command.constructor.name] || {}; } });
  const empty = () => client({ ListEventBusesCommand: { EventBuses: [] }, ListStateMachinesCommand: { stateMachines: [] }, ListTopicsCommand: { Topics: [] } });
  const groupArn = 'arn:aws:elasticloadbalancing:us-east-1:123456789012:targetgroup/web/1';
  const reader = createReader({
    configResolver: async () => ({}), lambdaFactory: empty, eventBridgeFactory: empty, sfnFactory: empty, iamFactory: empty, snsFactory: empty, rdsFactory: empty,
    loadBalancerReader: async () => ({ loadBalancers: [{ name: 'web', arn: 'arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/web/1', listeners: [], targetGroups: [{ arn: groupArn, name: 'web', targetType: 'instance', targetRefs: [{ id: 'i-0abc' }], loadBalancerArns: [] }] }] }),
    ec2Factory: () => client({ DescribeInstancesCommand: { Reservations: [{ OwnerId: '123456789012', Instances: [
      { InstanceId: 'i-0abc', State: { Name: 'running' }, PrivateIpAddress: '10.0.1.5', Tags: [{ Key: 'Name', Value: 'web-1' }] }] }] } }),
  });
  const result = await reader.analyze({ profileId: 'local:dev', region: 'us-east-1', includeIamRoleReferences: false });
  const instances = result.resources.filter(resource => resource.type === 'ec2');
  assert.equal(instances.length, 1);
  assert.equal(instances[0].name, 'web-1');
  assert.equal(instances[0].network.privateAddress, '10.0.1.5');
});
