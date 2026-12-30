'use strict';

// GET /accelerators through routes/aws.js: the profile it needs, the sources it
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
stubModule('@aws-sdk/client-ec2', fakePackage('EC2Client'));
stubModule('@aws-sdk/client-eks', fakePackage('EKSClient'));
stubModule('@aws-sdk/client-sagemaker', fakePackage('SageMakerClient'));
const priced = [];
stubModule('../lib/awsSagemakerPricing', { sagemakerPrices: async region => { priced.push(region); return {}; } });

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

const denied = action => () => {
  throw Object.assign(new Error(`User: arn:aws:iam::111122223333:user/demo is not authorized to perform: ${action} on resource: *`), { name: 'UnauthorizedOperation', $metadata: { httpStatusCode: 403 } });
};

test('a request without a profile is refused before any AWS call', async () => {
  const { status, body } = await request('/accelerators', {});
  assert.equal(status, 400);
  assert.match(body.error, /X-Profile-Id/);
  assert.equal(calls.length, 0);
});

test('without sources it reads the four views, only with List and Describe, and no prices', async () => {
  handlers = {};
  const { status, body } = await request('/accelerators');
  assert.equal(status, 200);
  assert.equal(body.region, 'us-east-1');
  assert.deepEqual(Object.entries(body.sources).map(([name, source]) => [name, source.status, source.items.length]), [['ec2', 'ok', 0], ['reservations', 'ok', 0], ['eks', 'ok', 0], ['sagemaker', 'ok', 0]]);
  assert.ok(calls.length && calls.every(call => call.region === 'us-east-1' && /^(List|Describe)/.test(call.name)));
  assert.equal(body.requests, calls.length);
  assert.deepEqual(priced, []);
});

test('sources limits what is read, and an unknown one is a bad request', async t => {
  t.mock.method(console, 'error', () => {});
  handlers = {};
  const { body } = await request('/accelerators?sources=reservations,%20eks');
  assert.deepEqual(Object.keys(body.sources), ['reservations', 'eks']);
  assert.deepEqual(calls.map(call => call.name).sort(), ['DescribeCapacityReservations', 'ListClusters']);
  for (const sources of ['secrets', 'ec2,secrets', 'constructor', ',']) {
    const { status } = await request(`/accelerators?sources=${sources}`);
    assert.deepEqual([status, calls.length], [400, 0], sources);
  }
});

test('a missing permission hides only its source; when nothing can be read it answers 403', async t => {
  t.mock.method(console, 'error', () => {});
  handlers = { DescribeCapacityReservations: denied('ec2:DescribeCapacityReservations') };
  const partial = await request('/accelerators?sources=ec2,reservations');
  assert.equal(partial.status, 200);
  assert.deepEqual([partial.body.sources.ec2.items, partial.body.sources.reservations.items], [[], null]);
  assert.deepEqual([partial.body.unavailable[0].source, partial.body.unavailable[0].access.failedAction], ['reservations', 'ec2:DescribeCapacityReservations']);

  const refused = await request('/accelerators?sources=reservations');
  assert.equal(refused.status, 403);
  assert.deepEqual([refused.body.access.route, refused.body.access.account], ['GET /accelerators', '111122223333']);
  assert.ok(refused.body.access.actions.every(action => /^(ec2|eks|sagemaker):(List|Describe)/.test(action)));
});
