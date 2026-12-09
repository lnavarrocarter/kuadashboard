'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const k8s = require('@kubernetes/client-node');
const { adaptApiClient, apiParameters, legacyArguments, legacyResponse, normalizeApiError, patchKubeConfigPrototype } = require('./kubeApiClientCompat');

async function localKubernetesApi(t) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const source = Buffer.concat(chunks).toString('utf8');
    const body = source ? JSON.parse(source) : undefined;
    requests.push({ method: req.method, url: req.url, headers: req.headers, body });
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'PATCH'
      && req.headers['content-type'] === 'application/json-patch+json' && !Array.isArray(body)) {
      res.writeHead(400);
      res.end(JSON.stringify({ kind: 'Status', status: 'Failure', code: 400, message: 'Expected JSON Patch operations' }));
      return;
    }
    if (req.method === 'GET') {
      res.end(JSON.stringify({ apiVersion: 'v1', kind: 'PodList', items: [{ metadata: { name: 'api-1', namespace: 'default' } }] }));
    } else {
      res.end(JSON.stringify({ apiVersion: 'v1', kind: 'Status', status: 'Success', code: 200 }));
    }
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const config = new k8s.KubeConfig();
  config.loadFromOptions({
    clusters: [{ name: 'fixture', server: `http://127.0.0.1:${server.address().port}`, skipTLSVerify: true }],
    users: [{ name: 'fixture' }],
    contexts: [{ name: 'fixture', cluster: 'fixture', user: 'fixture' }],
    currentContext: 'fixture',
  });
  return {
    requests,
    core: adaptApiClient(config.makeApiClient(k8s.CoreV1Api)),
    apps: adaptApiClient(config.makeApiClient(k8s.AppsV1Api)),
  };
}

class GeneratedApi {
  listNamespacedPod(param, options) {
    return Promise.resolve({ namespace: param.namespace, pretty: param.pretty, timeout: options?.timeout });
  }

  listNamespacedPodWithHttpInfo(param, options) {
    return Promise.resolve({
      body: { namespace: param.namespace, pretty: param.pretty, timeout: options?.timeout },
      statusCode: 206,
      headers: { 'x-kubernetes-pf-flags': 'test' },
    });
  }

  readNamespacedPodLog(param) {
    return Promise.resolve({ name: param.name, namespace: param.namespace, tailLines: param.tailLines });
  }
}

test('maps legacy positional Kubernetes calls to the current parameter object', async () => {
  const client = adaptApiClient(new GeneratedApi());
  const response = await client.listNamespacedPod('monitoring', 'true');
  assert.deepEqual(response, {
    body: { namespace: 'monitoring', pretty: 'true', timeout: undefined },
    response: { statusCode: 206, headers: { 'x-kubernetes-pf-flags': 'test' } },
  });
});

test('passes object-style calls through and preserves generated log parameter names', async () => {
  const client = adaptApiClient(new GeneratedApi());
  assert.deepEqual(await client.readNamespacedPodLog({ name: 'api', namespace: 'default', tailLines: 9 }), {
    body: { name: 'api', namespace: 'default', tailLines: 9 },
    response: { statusCode: 200 },
  });
  assert.deepEqual(apiParameters(GeneratedApi.prototype.readNamespacedPodLog), ['name', 'namespace', 'tailLines']);
});

test('uses deserialized HttpInfo data when listing namespaces and pods', async () => {
  class ResponseContext {
    constructor() {
      this.httpStatusCode = 200;
      this.headers = { 'content-type': 'application/json' };
      this.body = { text: async () => 'raw HTTP body' };
    }
  }
  class HttpInfo extends ResponseContext {
    constructor(data) {
      super();
      this.data = data;
    }
  }
  class Api {
    listNamespace() { throw new Error('Expected WithHttpInfo'); }
    listNamespaceWithHttpInfo() {
      return Promise.resolve(new HttpInfo({ items: [{ metadata: { name: 'default' } }] }));
    }
    listNamespacedPod(param) { throw new Error(`Expected WithHttpInfo for ${param.namespace}`); }
    listNamespacedPodWithHttpInfo(param) {
      return Promise.resolve(new HttpInfo({
        items: [{ metadata: { name: 'api', namespace: param.namespace } }],
      }));
    }
  }

  const client = adaptApiClient(new Api());
  const namespaces = await client.listNamespace();
  assert.deepEqual(namespaces.body.items.map(ns => ns.metadata.name), ['default']);
  const pods = await client.listNamespacedPod('default');
  assert.deepEqual(pods.body.items.map(pod => pod.metadata), [{ name: 'api', namespace: 'default' }]);
  assert.deepEqual(pods.response, { statusCode: 200, headers: { 'content-type': 'application/json' } });
});

test('preserves empty and void HttpInfo data without returning the raw HTTP body', () => {
  for (const data of [{ items: [] }, undefined, null, '']) {
    assert.deepEqual(legacyResponse({ data, body: { text() {} }, httpStatusCode: 204, headers: {} }), {
      body: data,
      response: { statusCode: 204, headers: {} },
    });
  }
});

test('real Kubernetes PATCH calls retain their body, content type and caller middleware', async t => {
  const { apps, core, requests } = await localKubernetesApi(t);
  const strategic = 'application/strategic-merge-patch+json';
  const cases = [
    { name: 'scale', client: apps, method: 'patchNamespacedDeployment', args: ['api', 'default'], body: { spec: { replicas: 3 } } },
    { name: 'stop', client: apps, method: 'patchNamespacedDeployment', args: ['api', 'default'], body: { spec: { replicas: 0 } } },
    { name: 'restart', client: apps, method: 'patchNamespacedDeployment', args: ['api', 'default'], body: { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': '2026-12-07T00:00:00Z' } } } } } },
    { name: 'statefulset', client: apps, method: 'patchNamespacedStatefulSet', args: ['db', 'default'], body: { spec: { replicas: 0 } } },
    { name: 'cordon', client: core, method: 'patchNode', args: ['node-a'], body: { spec: { unschedulable: true } } },
    { name: 'uncordon', client: core, method: 'patchNode', args: ['node-a'], body: { spec: { unschedulable: false } } },
    { name: 'JSON Patch', client: apps, method: 'patchNamespacedDeployment', args: ['api', 'default'], body: [{ op: 'add', path: '/spec/template/spec/containers/0/env', value: [] }], contentType: 'application/json-patch+json' },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async () => {
      let postCalls = 0;
      const middleware = k8s.setHeaderMiddleware('X-Fixture', 'preserved');
      const options = {
        headers: { 'Content-Type': entry.contentType || strategic },
        middleware: [{
          ...middleware,
          post(context) { postCalls += 1; return middleware.post(context); },
        }],
      };
      await entry.client[entry.method](...entry.args, entry.body,
        undefined, undefined, undefined, undefined, undefined, options);
      const request = requests.at(-1);
      assert.equal(request.method, 'PATCH');
      assert.equal(request.headers['content-type'], entry.contentType || strategic);
      assert.equal(request.headers['x-fixture'], 'preserved');
      assert.deepEqual(request.body, entry.body);
      assert.equal(postCalls, 1);
      assert.equal(options.middleware.length, 1);
    });
  }
});

test('real drain calls preserve the node selector, eviction body and delete target', async t => {
  const { core, requests } = await localKubernetesApi(t);
  const pods = await core.listPodForAllNamespaces({ fieldSelector: 'spec.nodeName=node-a' });
  assert.equal(new URL(requests[0].url, 'http://fixture').searchParams.get('fieldSelector'), 'spec.nodeName=node-a');
  assert.equal(pods.body.items[0].metadata.name, 'api-1');
  const eviction = { apiVersion: 'policy/v1', kind: 'Eviction', metadata: { name: 'api-1', namespace: 'default' } };
  await core.createNamespacedPodEviction('api-1', 'default', eviction);
  assert.equal(requests[1].method, 'POST');
  assert.equal(requests[1].url, '/api/v1/namespaces/default/pods/api-1/eviction');
  assert.deepEqual(requests[1].body, eviction);
  await core.deleteNamespacedPod('api-1', 'default');
  assert.equal(requests[2].method, 'DELETE');
  assert.equal(requests[2].url, '/api/v1/namespaces/default/pods/api-1');
});

test('normalizes v2 API error codes to the legacy status fields without changing the body', () => {
  const error = Object.assign(new Error('Not found'), { code: 404, body: { message: 'missing' } });
  assert.equal(normalizeApiError(error), error);
  assert.equal(error.statusCode, 404);
  assert.deepEqual(error.response, { statusCode: 404, headers: {} });
  assert.deepEqual(error.body, { message: 'missing' });
});

test('patches KubeConfig makeApiClient once and wraps the returned client', () => {
  class TestKubeConfig {
    makeApiClient(Api) { return new Api(); }
  }
  class Api { listNamespacedPod(param) { return Promise.resolve({ namespace: param.namespace }); } }
  patchKubeConfigPrototype(TestKubeConfig);
  patchKubeConfigPrototype(TestKubeConfig);
  const client = new TestKubeConfig().makeApiClient(Api);
  return assert.doesNotReject(async () => {
    assert.deepEqual(await client.listNamespacedPod('default'), { body: { namespace: 'default' }, response: { statusCode: 200 } });
  });
});
