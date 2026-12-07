'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { adaptApiClient, apiParameters, legacyArguments, legacyResponse, normalizeApiError, patchKubeConfigPrototype } = require('./kubeApiClientCompat');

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
