'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { resolveLogSources, logGroupOfArn } = require('./logSourceResolver');

const A = 'arn:aws';
const R = 'us-east-1:111111111111';
const logArn = name => `${A}:logs:${R}:log-group:${name}:*`;

// Answers each "service.Operation" with a canned response (a function receives the input), and records the calls.
function sender(responses) {
  const calls = [];
  const send = async (service, operation, input) => {
    calls.push(`${service}.${operation}`);
    const answer = responses[`${service}.${operation}`];
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer(input) : (answer || {});
  };
  return { send, calls };
}
const resolve = (resource, responses) => resolveLogSources({ provider: 'aws', ...resource }, { send: sender(responses).send, now: () => 0 });

test('log group names come out of CloudWatch Logs ARNs', () => {
  assert.equal(logGroupOfArn(logArn('/aws/vendedlogs/states/orders')), '/aws/vendedlogs/states/orders');
  assert.equal(logGroupOfArn(`${A}:logs:${R}:log-group:api-access`), 'api-access');
  assert.equal(logGroupOfArn(`${A}:s3:::bucket`), null);
});

test('Lambda: its own log group, or the default (#357)', async () => {
  const fn = { type: 'lambda', name: 'api', arn: `${A}:lambda:${R}:function:api` };
  assert.deepEqual((await resolve(fn, { 'lambda.GetFunctionConfiguration': { FunctionName: 'api', LoggingConfig: { LogGroup: '/shared/functions' } } })).groups, ['/shared/functions']);
  assert.deepEqual((await resolve(fn, { 'lambda.GetFunctionConfiguration': { FunctionName: 'api' } })).groups, ['/aws/lambda/api']);
});

test('ECS: awslogs of the task definition, the names the logs view tries, or logging not enabled (#357)', async () => {
  const service = { type: 'ecs', name: 'web', arn: `${A}:ecs:${R}:service/prod/web` };
  const described = { 'ecs.DescribeServices': { services: [{ taskDefinition: 'web:7' }] } };
  const awslogs = await resolve(service, { ...described, 'ecs.DescribeTaskDefinition': { taskDefinition: { containerDefinitions: [
    { logConfiguration: { logDriver: 'awslogs', options: { 'awslogs-group': '/ecs/web' } } },
    { logConfiguration: { logDriver: 'awsfirelens' } },
  ] } } });
  assert.deepEqual([awslogs.status, awslogs.groups], ['resolved', ['/ecs/web']]);

  const none = await resolve(service, { ...described, 'ecs.DescribeTaskDefinition': { taskDefinition: { containerDefinitions: [{ name: 'web' }] } } });
  assert.equal(none.status, 'not_enabled');

  const named = await resolve(service, { ...described, 'ecs.DescribeTaskDefinition': { taskDefinition: { containerDefinitions: [{ logConfiguration: { logDriver: 'splunk' } }] } },
    'logs.DescribeLogGroups': input => ({ logGroups: input.logGroupNamePrefix === '/ecs/prod/web' ? [{ logGroupName: '/ecs/prod/web' }] : [] }) });
  assert.deepEqual(named.groups, ['/ecs/prod/web']);

  const cluster = await resolve({ type: 'ecs', name: 'prod', arn: `${A}:ecs:${R}:cluster/prod` }, { 'logs.DescribeLogGroups': { logGroups: [] } });
  assert.equal(cluster.status, 'not_enabled');
});

test('Step Functions, API Gateway, EventBridge, RDS and EKS read their logging configuration (#357)', async () => {
  const machine = { type: 'stepfunctions', name: 'orders', arn: `${A}:states:${R}:stateMachine:orders` };
  assert.deepEqual((await resolve(machine, { 'sfn.DescribeStateMachine': { loggingConfiguration: { level: 'ERROR', destinations: [{ cloudWatchLogsLogGroup: { logGroupArn: logArn('/aws/vendedlogs/states/orders') } }] } } })).groups, ['/aws/vendedlogs/states/orders']);
  assert.equal((await resolve(machine, { 'sfn.DescribeStateMachine': { loggingConfiguration: { level: 'OFF' } } })).status, 'not_enabled');

  const rest = { type: 'apigateway', name: 'api', arn: `${A}:apigateway:us-east-1::/restapis/abc123` };
  assert.deepEqual((await resolve(rest, { 'apigateway.GetStages': { item: [
    { stageName: 'prod', accessLogSettings: { destinationArn: logArn('api-access') }, methodSettings: { '*/*': { loggingLevel: 'INFO' } } },
    { stageName: 'dev', methodSettings: { '*/*': { loggingLevel: 'OFF' } } },
  ] } })).groups, ['api-access', 'API-Gateway-Execution-Logs_abc123/prod']);
  assert.equal((await resolve(rest, { 'apigateway.GetStages': { item: [{ stageName: 'prod' }] } })).status, 'not_enabled');
  const http = { type: 'apigateway', name: 'http', arn: `${A}:apigateway:us-east-1::/apis/xyz` };
  assert.deepEqual((await resolve(http, { 'apigatewayv2.GetStages': { Items: [{ AccessLogSettings: { DestinationArn: logArn('http-access') } }] } })).groups, ['http-access']);

  const rule = { type: 'eventbridge', name: 'audit', arn: `${A}:events:${R}:rule/orders-bus/audit` };
  const targets = sender({ 'events.ListTargetsByRule': input => ({ Targets: input.EventBusName === 'orders-bus' ? [{ Arn: logArn('/aws/events/audit') }, { Arn: `${A}:sqs:${R}:q` }] : [] }) });
  assert.deepEqual((await resolveLogSources({ provider: 'aws', ...rule }, { send: targets.send })).groups, ['/aws/events/audit']);

  const db = { type: 'rds', name: 'orders', arn: `${A}:rds:${R}:db:orders` };
  assert.deepEqual((await resolve(db, { 'rds.DescribeDBInstances': { DBInstances: [{ EnabledCloudwatchLogsExports: ['error', 'slowquery'] }] } })).groups, ['/aws/rds/instance/orders/error', '/aws/rds/instance/orders/slowquery']);
  assert.equal((await resolve(db, { 'rds.DescribeDBInstances': { DBInstances: [{}] } })).reason, 'No logs are exported to CloudWatch');

  const eks = { type: 'eks', name: 'main', arn: `${A}:eks:${R}:cluster/main` };
  assert.deepEqual((await resolve(eks, { 'eks.DescribeCluster': { cluster: { logging: { clusterLogging: [{ enabled: true, types: ['api', 'audit'] }] } } } })).groups, ['/aws/eks/main/cluster']);
  assert.equal((await resolve(eks, { 'eks.DescribeCluster': { cluster: { logging: { clusterLogging: [{ enabled: false, types: ['api'] }] } } } })).status, 'not_enabled');
});

test('EC2: groups that carry the instance id, across pages, or not found (#357)', async () => {
  const instance = { type: 'ec2', name: 'bastion', arn: `${A}:ec2:${R}:instance/i-0abc1234` };
  const pages = { 'logs.DescribeLogGroups': input => (input.nextToken
    ? { logGroups: [{ logGroupName: '/ec2/i-0abc1234/syslog' }] }
    : { logGroups: [{ logGroupName: '/aws/lambda/x' }], nextToken: 'p2' }) };
  assert.deepEqual((await resolve(instance, pages)).groups, ['/ec2/i-0abc1234/syslog']);
  assert.equal((await resolve(instance, { 'logs.DescribeLogGroups': { logGroups: [] } })).status, 'not_found');
});

test('without permission a resource is not evaluated, and other types are unsupported (#357)', async () => {
  const denied = Object.assign(new Error('User is not authorized to perform: rds:DescribeDBInstances'), { name: 'AccessDeniedException' });
  const result = await resolve({ type: 'rds', name: 'orders', arn: `${A}:rds:${R}:db:orders` }, { 'rds.DescribeDBInstances': denied });
  assert.deepEqual([result.status, result.reason], ['not_evaluated', 'No permission to read its configuration']);
  assert.equal((await resolve({ type: 's3', name: 'b' }, {})).status, 'unsupported');
  assert.equal(typeof result.resolvedAt, 'string');
});
