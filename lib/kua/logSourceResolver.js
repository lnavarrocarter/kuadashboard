'use strict';
/**
 * lib/kua/logSourceResolver.js
 * Where the logs of an AWS resource go, read from its configuration (#357). Every call is a free
 * control-plane read: GetFunctionConfiguration, DescribeServices, DescribeTaskDefinition,
 * DescribeStateMachine, GetStages, ListTargetsByRule, DescribeDBInstances, DescribeCluster and
 * DescribeLogGroups.
 *
 * The answer is { status, groups, reason }:
 *   resolved      the groups it writes to;
 *   not_enabled   the resource is configured without logs ("logging not enabled");
 *   not_found     no log group matches it (an EC2 instance without the CloudWatch agent);
 *   not_evaluated its configuration could not be read (no permission, throttled, gone).
 * A resource that cannot be read never stops the others.
 */

const RESOLVABLE_TYPES = new Set(['lambda', 'ecs', 'stepfunctions', 'apigateway', 'eventbridge', 'rds', 'eks', 'ec2']);
const MAX_LOG_GROUP_PAGES = 10;

const arnOf = resource => String(resource.arn || resource.key || '');
const arnTail = arn => arn.split(':').slice(5).join(':');

/** Log group name of a CloudWatch Logs ARN: arn:aws:logs:region:account:log-group:NAME(:*). */
function logGroupOfArn(arn) {
  const match = /^arn:aws[\w-]*:logs:[^:]*:[^:]*:log-group:(.+?)(?::\*)?$/.exec(String(arn || ''));
  return match ? match[1] : null;
}

const resolved = groups => {
  const unique = [...new Set(groups.filter(Boolean))];
  return unique.length ? { status: 'resolved', groups: unique } : null;
};
const notEnabled = reason => ({ status: 'not_enabled', groups: [], reason });

/**
 * send(service, operation, input) runs one AWS call: services lambda, ecs, sfn, apigateway,
 * apigatewayv2, events, rds, eks and logs, with operations named as in the SDK without "Command".
 */
const RESOLVERS = {
  async lambda(resource, send) {
    const conf = await send('lambda', 'GetFunctionConfiguration', { FunctionName: resource.arn || resource.name });
    return resolved([conf.LoggingConfig?.LogGroup || `/aws/lambda/${conf.FunctionName || resource.name}`]);
  },

  async ecs(resource, send) {
    const tail = arnTail(arnOf(resource));
    const service = /^service\/([^/]+)\/([^/]+)$/.exec(tail);
    if (!service) {
      // A cluster: Container Insights, when it is on.
      const cluster = /^cluster\/([^/]+)$/.exec(tail)?.[1] || resource.name;
      const groups = await groupsWithPrefix(send, `/aws/ecs/containerinsights/${cluster}/`);
      return resolved(groups) || notEnabled('Container Insights is not enabled for this cluster');
    }
    const [, cluster, name] = service;
    const described = await send('ecs', 'DescribeServices', { cluster, services: [name] });
    const taskDefinition = described.services?.[0]?.taskDefinition;
    if (taskDefinition) {
      const { taskDefinition: definition } = await send('ecs', 'DescribeTaskDefinition', { taskDefinition });
      const containers = definition?.containerDefinitions || [];
      const groups = containers
        .filter(container => container.logConfiguration?.logDriver === 'awslogs')
        .map(container => container.logConfiguration.options?.['awslogs-group']);
      if (resolved(groups)) return resolved(groups);
      if (containers.length && containers.every(container => !container.logConfiguration)) return notEnabled('No container of the task definition has a log configuration');
    }
    // The names the ECS logs view tries (routes/aws.js).
    for (const prefix of [`/ecs/${name}`, `/ecs/${cluster}/${name}`, `/aws/ecs/${name}`]) {
      const groups = await groupsWithPrefix(send, prefix, 1);
      if (groups.length) return resolved(groups);
    }
    return { status: 'not_found', groups: [], reason: 'No awslogs configuration and no log group named after the service' };
  },

  async stepfunctions(resource, send) {
    const machine = await send('sfn', 'DescribeStateMachine', { stateMachineArn: arnOf(resource) });
    const config = machine.loggingConfiguration || {};
    const groups = (config.destinations || []).map(item => logGroupOfArn(item.cloudWatchLogsLogGroup?.logGroupArn));
    if (!config.level || config.level === 'OFF' || !resolved(groups)) return notEnabled('Logging is OFF for this state machine');
    return resolved(groups);
  },

  async apigateway(resource, send) {
    const tail = arnTail(arnOf(resource));
    const rest = /^\/restapis\/([^/]+)/.exec(tail)?.[1];
    const http = /^\/apis\/([^/]+)/.exec(tail)?.[1];
    if (rest) {
      const { item: stages = [] } = await send('apigateway', 'GetStages', { restApiId: rest });
      const groups = stages.flatMap(stage => [
        logGroupOfArn(stage.accessLogSettings?.destinationArn),
        ['INFO', 'ERROR'].includes(stage.methodSettings?.['*/*']?.loggingLevel) ? `API-Gateway-Execution-Logs_${rest}/${stage.stageName}` : null,
      ]);
      return resolved(groups) || notEnabled('Neither access nor execution logs are enabled on its stages');
    }
    if (http) {
      const { Items: stages = [] } = await send('apigatewayv2', 'GetStages', { ApiId: http });
      return resolved(stages.map(stage => logGroupOfArn(stage.AccessLogSettings?.DestinationArn))) || notEnabled('Access logs are not enabled on its stages');
    }
    return { status: 'not_evaluated', groups: [], reason: 'Unrecognized API Gateway identifier' };
  },

  async eventbridge(resource, send) {
    const parts = /^rule\/(?:([^/]+)\/)?([^/]+)$/.exec(arnTail(arnOf(resource)));
    const rule = parts?.[2] || resource.name;
    const { Targets: targets = [] } = await send('events', 'ListTargetsByRule', { Rule: rule, ...(parts?.[1] ? { EventBusName: parts[1] } : {}) });
    return resolved(targets.map(target => logGroupOfArn(target.Arn))) || notEnabled('The rule sends no events to CloudWatch Logs');
  },

  async rds(resource, send) {
    const id = /^db:(.+)$/.exec(arnTail(arnOf(resource)))?.[1] || resource.name;
    const { DBInstances: [instance] = [] } = await send('rds', 'DescribeDBInstances', { DBInstanceIdentifier: id });
    const exports = instance?.EnabledCloudwatchLogsExports || [];
    return resolved(exports.map(log => `/aws/rds/instance/${id}/${log}`)) || notEnabled('No logs are exported to CloudWatch');
  },

  async eks(resource, send) {
    const name = /^cluster\/([^/]+)$/.exec(arnTail(arnOf(resource)))?.[1] || resource.name;
    const { cluster } = await send('eks', 'DescribeCluster', { name });
    const enabled = (cluster?.logging?.clusterLogging || []).some(item => item.enabled && item.types?.length);
    return enabled ? resolved([`/aws/eks/${name}/cluster`]) : notEnabled('Control plane logging is not enabled');
  },

  async ec2(resource, send) {
    const instanceId = /^instance\/(i-[0-9a-f]+)/.exec(arnTail(arnOf(resource)))?.[1] || (/^i-[0-9a-f]+$/.test(resource.key || '') ? resource.key : null);
    if (!instanceId) return { status: 'not_evaluated', groups: [], reason: 'No instance id' };
    // The CloudWatch agent names groups freely: only groups whose name carries the instance id are this machine's.
    const groups = await groupsWithPrefix(send, '', MAX_LOG_GROUP_PAGES, name => name.includes(instanceId));
    return resolved(groups) || { status: 'not_found', groups: [], reason: 'No log group carries this instance id; the CloudWatch agent may not be installed' };
  },
};

async function groupsWithPrefix(send, prefix, maxPages = MAX_LOG_GROUP_PAGES, match = () => true) {
  const groups = [];
  let nextToken;
  for (let page = 0; page < maxPages; page += 1) {
    const response = await send('logs', 'DescribeLogGroups', { ...(prefix ? { logGroupNamePrefix: prefix } : {}), ...(nextToken ? { nextToken } : {}) });
    groups.push(...(response.logGroups || []).map(group => group.logGroupName).filter(match));
    nextToken = response.nextToken;
    if (!nextToken) break;
  }
  return groups;
}

function failure(error) {
  const text = `${error?.name || ''} ${error?.message || ''}`;
  if (/AccessDenied|UnauthorizedOperation|not authorized|AuthorizationError/i.test(text)) return { status: 'not_evaluated', groups: [], reason: 'No permission to read its configuration' };
  if (/NotFound|does not exist|DBInstanceNotFound/i.test(text)) return { status: 'not_evaluated', groups: [], reason: 'The resource was not found' };
  return { status: 'not_evaluated', groups: [], reason: String(error?.message || 'Could not read its configuration').slice(0, 200) };
}

/** Where the logs of one resource go. Never throws. */
async function resolveLogSources(resource, { send, now = () => Date.now() }) {
  const resolver = resource.provider === 'aws' || !resource.provider ? RESOLVERS[resource.type] : null;
  if (!resolver) return { status: 'unsupported', groups: [], resolvedAt: new Date(now()).toISOString() };
  let result;
  try {
    result = await resolver(resource, send);
  } catch (error) {
    result = failure(error);
  }
  return { ...result, resolvedAt: new Date(now()).toISOString() };
}

const SDK = {
  lambda: ['@aws-sdk/client-lambda', 'LambdaClient'],
  ecs: ['@aws-sdk/client-ecs', 'ECSClient'],
  sfn: ['@aws-sdk/client-sfn', 'SFNClient'],
  apigateway: ['@aws-sdk/client-api-gateway', 'APIGatewayClient'],
  apigatewayv2: ['@aws-sdk/client-apigatewayv2', 'ApiGatewayV2Client'],
  events: ['@aws-sdk/client-eventbridge', 'EventBridgeClient'],
  rds: ['@aws-sdk/client-rds', 'RDSClient'],
  eks: ['@aws-sdk/client-eks', 'EKSClient'],
  logs: ['@aws-sdk/client-cloudwatch-logs', 'CloudWatchLogsClient'],
};

/** send() over the AWS SDK for a profile and region. */
function awsSender({ profileId, region }) {
  const clients = new Map();
  let config = null;
  return async (service, operation, input) => {
    const [pkg, clientName] = SDK[service];
    const sdk = require(pkg);
    if (!config) config = await require('../awsProfileResolver').resolveAwsConfig(profileId);
    if (!clients.has(service)) clients.set(service, new sdk[clientName]({ ...config, region }));
    return clients.get(service).send(new sdk[`${operation}Command`](input));
  };
}

module.exports = { resolveLogSources, awsSender, logGroupOfArn, RESOLVABLE_TYPES };
