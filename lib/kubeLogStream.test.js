'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const k8s = require('@kubernetes/client-node');
const { createKubeLogStream } = require('./kubeLogStream');

async function fixture(t, handler) {
  const server = http.createServer(handler);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    server.closeAllConnections();
    return new Promise(resolve => server.close(resolve));
  });
  const config = new k8s.KubeConfig();
  config.loadFromOptions({
    clusters: [{ name: 'fixture', server: `http://127.0.0.1:${server.address().port}`, skipTLSVerify: true }],
    users: [{ name: 'fixture', token: 'fixture-token' }],
    contexts: [{ name: 'fixture', cluster: 'fixture', user: 'fixture' }],
    currentContext: 'fixture',
  });
  return new k8s.Log(config);
}

test('closing a live Kubernetes log request handles the SDK readable AbortError', async t => {
  let received;
  const log = await fixture(t, (req, res) => {
    received = { url: new URL(req.url, 'http://fixture'), authorization: req.headers.authorization };
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('fixture log line\n');
  });
  const errors = [];
  let data;
  const receivedData = new Promise(resolve => { data = resolve; });
  const output = createKubeLogStream({ onData: data, onError: error => errors.push(error) });
  const closed = new Promise(resolve => output.once('close', resolve));
  const request = await log.log('default', 'api', 'app', output, { follow: true, tailLines: 200 });
  assert.equal((await receivedData).toString(), 'fixture log line\n');
  request.abort();
  await closed;
  assert.equal(errors.length, 1);
  assert.equal(errors[0].name, 'AbortError');
  assert.equal(received.authorization, 'Bearer fixture-token');
  assert.equal(received.url.searchParams.get('container'), 'app');
  assert.equal(received.url.searchParams.get('follow'), 'true');
  assert.equal(received.url.searchParams.get('tailLines'), '200');
});

test('an interrupted Kubernetes log body reaches the stream error handler', async t => {
  let response;
  const log = await fixture(t, (_req, res) => {
    response = res;
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.write('before disconnect\n');
  });
  let data;
  let fail;
  const receivedData = new Promise(resolve => { data = resolve; });
  const failure = new Promise(resolve => { fail = resolve; });
  const output = createKubeLogStream({ onData: data, onError: fail });
  await log.log('default', 'api', 'app', output, { follow: true });
  await receivedData;
  response.destroy();
  const error = await failure;
  assert.match(error.message, /terminated|closed|socket|aborted/i);
  assert.equal(output.destroyed, true);
});
