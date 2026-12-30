'use strict';

// GET /sagemaker through routes/aws.js: the profile it needs, the sources it
// accepts and how missing permissions are answered. No AWS call is made.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');

function stubModule(request, exports) {
  const resolved = require.resolve(request);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}

const calls = [];
let handlers = {};

/** An SDK package whose commands are answered by `handlers`, or with an empty response. */
function fakePackage(clientName) {
  const client = class {
    constructor(config) { this.config = config; }
    async send(command) {
      calls.push({ name: command.operation, region: this.config.region });
      return handlers[command.operation] ? handlers[command.operation](command.input) : {};
    }
  };
  return new Proxy({ [clientName]: client }, {
    get: (target, key) => target[key] || class { constructor(input) { this.operation = String(key).replace(/Command$/, ''); this.input = input; } },
  });
}

stubModule('../lib/awsProfileResolver', {
  awsProfilePaths: () => ({}),
  readLocalAwsProfiles: () => [],
  resolveAwsConfig: async () => ({ region: 'us-east-1', credentials: { accessKeyId: 'AKIA', secretAccessKey: 'x' } }),
});
stubModule('@aws-sdk/client-sagemaker', fakePackage('SageMakerClient'));
stubModule('@aws-sdk/client-application-auto-scaling', fakePackage('ApplicationAutoScalingClient'));

const pricedRegions = [];
let prices = async region => ({ region, rates: {} });
stubModule('../lib/awsSagemakerPricing', { sagemakerPrices: region => { pricedRegions.push(region); return prices(region); } });

const router = require('./aws');

async function request(path, headers = { 'X-Profile-Id': 'stored-profile' }) {
  calls.length = 0;
  const app = express();
  app.use('/api/cloud/aws', router);
  const server = app.listen(0);
  try {
    const { port } = server.address();
    return await new Promise((resolve, reject) => {
      http.get({ port, path: `/api/cloud/aws${path}`, headers }, res => {
        let body = '';
        res.on('data', chunk => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      }).on('error', reject);
    });
  } finally {
    server.close();
  }
}

function denied(action) {
  return () => {
    throw Object.assign(
      new Error(`User: arn:aws:iam::111122223333:user/demo is not authorized to perform: ${action} on resource: * because no identity-based policy allows the ${action} action`),
      { name: 'AccessDeniedException', $metadata: { httpStatusCode: 400 } },
    );
  };
}

test('a request without a profile is refused before any AWS call', async () => {
  const { status, body } = await request('/sagemaker', {});
  assert.equal(status, 400);
  assert.match(body.error, /X-Profile-Id/);
  assert.equal(calls.length, 0);
});

test('an empty region answers empty lists for every source', async () => {
  handlers = {};
  const { status, body } = await request('/sagemaker');
  assert.equal(status, 200);
  assert.equal(body.region, 'us-east-1');
  assert.deepEqual(Object.keys(body.resources).sort(), [
    'apps', 'autoscaling', 'domains', 'endpoints', 'inferenceComponents', 'modelPackages', 'models',
    'notebooks', 'processingJobs', 'spaces', 'trainingJobs', 'transformJobs',
  ]);
  assert.ok(Object.values(body.resources).every(items => Array.isArray(items) && !items.length));
  assert.deepEqual([body.unavailable, body.truncated, body.requests], [[], [], 12]);
  assert.ok(calls.every(call => call.region === 'us-east-1' && /^(List|Describe)/.test(call.name)));
});

test('sources limits what is read, and an unknown one is a bad request', async t => {
  t.mock.method(console, 'error', () => {});
  handlers = { ListModels: () => ({ Models: [{ ModelName: 'llm' }] }) };
  const { body } = await request('/sagemaker?sources=models,%20notebooks');
  assert.deepEqual(Object.keys(body.resources), ['models', 'notebooks']);
  assert.equal(body.resources.models[0].name, 'llm');
  assert.deepEqual(calls.map(call => call.name).sort(), ['ListModels', 'ListNotebookInstances']);

  for (const sources of ['secrets', 'models,secrets', 'constructor', ',']) {
    const { status } = await request(`/sagemaker?sources=${sources}`);
    assert.deepEqual([status, calls.length], [400, 0], sources);
  }
});

test('a source without permission is null with its access request; the others answer', async () => {
  handlers = {
    ListEndpoints: denied('sagemaker:ListEndpoints'),
    ListModels: () => ({ Models: [{ ModelName: 'llm' }] }),
  };
  const { status, body } = await request('/sagemaker?sources=endpoints,models');
  assert.equal(status, 200);
  assert.equal(body.resources.endpoints, null);
  assert.equal(body.resources.models.length, 1);
  const [{ source, access }] = body.unavailable;
  assert.deepEqual([source, access.route, access.failedAction], ['endpoints', 'GET /sagemaker', 'sagemaker:ListEndpoints']);
  assert.deepEqual(access.policy.Statement[0].Action, ['sagemaker:ListEndpoints', 'sagemaker:DescribeEndpoint', 'sagemaker:DescribeEndpointConfig']);
});

test('prices take only a region: no profile, no AWS call, and never read by the inventory', async t => {
  t.mock.method(console, 'error', () => {});
  handlers = {};
  await request('/sagemaker');
  assert.deepEqual(pricedRegions, []);

  const { status, body } = await request('/sagemaker/prices?region=us-east-1', {});
  assert.deepEqual([status, body.region, calls.length], [200, 'us-east-1', 0]);
  assert.deepEqual(pricedRegions, ['us-east-1']);

  prices = async () => { throw Object.assign(new Error('Invalid AWS region'), { status: 400 }); };
  const refused = await request('/sagemaker/prices', {});
  assert.deepEqual([refused.status, refused.body, calls.length], [400, { error: 'Invalid AWS region' }, 0]);
});

test('when nothing can be read it answers 403 with read-only actions to request', async t => {
  t.mock.method(console, 'error', () => {});
  handlers = { ListModels: denied('sagemaker:ListModels') };
  const { status, body } = await request('/sagemaker?sources=models');
  assert.equal(status, 403);
  assert.equal(body.code, 'AccessDenied');
  assert.deepEqual([body.access.route, body.access.failedAction, body.access.account], ['GET /sagemaker', 'sagemaker:ListModels', '111122223333']);
  assert.ok(body.access.actions.length > 1);
  assert.ok(body.access.actions.every(action => /^(sagemaker|application-autoscaling):(List|Describe)/.test(action)));
});
