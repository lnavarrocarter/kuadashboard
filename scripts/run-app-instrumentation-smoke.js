'use strict';

// Integration test for #381: real Java and Python applications instrumented with
// the official OpenTelemetry agents, exporting OTLP/protobuf to the host agent's
// local relay, which forwards to the real KUA gateway. Verifies services, error
// spans, a distributed trace Java -> Python, host association, and that removing
// the instrumentation stops the signals.
//
// KUA_HOST_AGENT_BIN   absolute path of the built agent (required)
// KUA_SMOKE_JAVA=1     also run the Java application (needs `java` and network)
// Python needs `python3 -m venv` and network access to PyPI.

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const { OtlpGatewayStore, createOtlpGatewayRouter } = require('../lib/apm/otlpGateway');

const execute = promisify(execFile);
const children = [];

async function freePort() {
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

function start(command, args, env, name) {
  const child = spawn(command, args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', chunk => { output = (output + chunk).slice(-4000); });
  child.stderr.on('data', chunk => { output = (output + chunk).slice(-4000); });
  child.logs = () => output;
  child.label = name;
  children.push(child);
  return child;
}

async function stop(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  child.kill('SIGTERM');
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(10_000)]);
  if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
}

async function until(predicate, message, seconds = 90) {
  for (let i = 0; i < seconds * 4; i += 1) {
    if (await predicate()) return;
    await delay(250);
  }
  throw new Error(message);
}

async function get(url) {
  return new Promise(resolve => {
    const req = http.get(url, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', () => resolve(0));
    req.setTimeout(5000, () => { req.destroy(); resolve(0); });
  });
}

function envLines(text) {
  return Object.fromEntries(text.trim().split('\n').map(line => {
    const at = line.indexOf('=');
    return [line.slice(0, at), line.slice(at + 1)];
  }));
}

async function main() {
  const binary = process.env.KUA_HOST_AGENT_BIN;
  assert.ok(binary && path.isAbsolute(binary), 'KUA_HOST_AGENT_BIN must identify the built agent by absolute path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-app-smoke-'));
  const store = new OtlpGatewayStore({ filePath: ':memory:' });
  const app = express();
  app.use('/api/observability/otlp', createOtlpGatewayRouter({ store }));
  const gateway = http.createServer(app);
  await new Promise(resolve => gateway.listen(0, '127.0.0.1', resolve));
  const relayPort = await freePort();
  try {
    // Agent with the local relay.
    const state = path.join(dir, 'state');
    fs.mkdirSync(state, { mode: 0o700 });
    const config = path.join(dir, 'config.json');
    fs.writeFileSync(config, JSON.stringify({
      endpoint: `http://127.0.0.1:${gateway.address().port}/api/observability/otlp`, name: 'App host', intervalSeconds: 10,
      integrations: { otlpRelay: { enabled: true, port: relayPort } },
    }), { mode: 0o600 });
    const token = path.join(dir, 'enrollment-token');
    fs.writeFileSync(token, store.issueEnrollmentToken().token, { mode: 0o600 });
    await execute(binary, ['enroll', '-config', config, '-state-dir', state, '-token-file', token]);
    fs.unlinkSync(token);
    const identity = JSON.parse(fs.readFileSync(path.join(state, 'identity.json'), 'utf8'));
    const agent = start(binary, ['run', '-config', config, '-state-dir', state], {}, 'agent');
    await until(() => new Promise(resolve => {
      const socket = net.connect(relayPort, '127.0.0.1', () => { socket.destroy(); resolve(true); });
      socket.on('error', () => resolve(false));
    }), 'The agent relay never listened');

    const spans = service => store.db.prepare(`SELECT trace_id AS traceId, span_id AS spanId, parent_span_id AS parentSpanId,
      span_name AS name, span_kind AS kind, status_code AS status, resource_json AS resource FROM otlp_spans WHERE service_name = ?`).all(service);

    // Python: Flask with the official distro, configured only through kua-host's environment.
    const venv = path.join(dir, 'venv');
    await execute('python3', ['-m', 'venv', venv]);
    const python = path.join(venv, 'bin', 'python');
    await execute(python, ['-m', 'pip', 'install', '--quiet', '--disable-pip-version-check', 'flask==3.1.2',
      'opentelemetry-distro==0.66b2', 'opentelemetry-exporter-otlp-proto-http==1.45.2'], { timeout: 300_000 });
    await execute(path.join(venv, 'bin', 'opentelemetry-bootstrap'), ['-a', 'install'], { timeout: 300_000 });
    const pythonEnv = envLines((await execute(binary, ['instrument', 'python', '-service', 'billing-python', '-python', python,
      '-port', String(relayPort), '-env'])).stdout);
    assert.match(pythonEnv.PYTHONPATH, /auto_instrumentation$/);
    assert.equal(pythonEnv.OTEL_EXPORTER_OTLP_ENDPOINT, `http://127.0.0.1:${relayPort}`);
    assert.ok(!Object.keys(pythonEnv).some(key => /HEADERS|TOKEN/.test(key)), 'The application environment must not carry credentials');
    const appFile = path.join(dir, 'app.py');
    fs.writeFileSync(appFile, `from flask import Flask
app = Flask(__name__)
@app.get("/ok")
def ok():
    return "ok"
@app.get("/fail")
def fail():
    raise RuntimeError("billing failed")
if __name__ == "__main__":
    import sys
    app.run(host="127.0.0.1", port=int(sys.argv[1]))
`);
    const pythonPort = await freePort();
    // Flask's debugger and reloader must stay off: a crashed request is a 500, as in production.
    let pythonApp = start(python, [appFile, String(pythonPort)], { ...pythonEnv, OTEL_BSP_SCHEDULE_DELAY: '500' }, 'python');
    await until(async () => await get(`http://127.0.0.1:${pythonPort}/ok`) === 200, `Flask did not start: ${pythonApp.logs()}`);
    assert.equal(await get(`http://127.0.0.1:${pythonPort}/fail`), 500);
    await until(() => spans('billing-python').some(s => s.status === 2 && s.kind === 2),
      `No Python error span reached KUA. Agent: ${agent.logs()} Python: ${pythonApp.logs()}`);
    const pythonSpans = spans('billing-python');
    assert.ok(pythonSpans.some(s => s.kind === 2 && s.status !== 2), 'Python success span missing');
    assert.equal(JSON.parse(pythonSpans[0].resource)['host.id'], identity.hostId, 'Python service is not associated with the agent host');

    // Java: official agent v2.33.1 verified by kua-host's pinned checksum, calling Flask.
    let javaChecked = false;
    if (process.env.KUA_SMOKE_JAVA === '1') {
      const jar = path.join(dir, 'opentelemetry-javaagent.jar');
      const instructions = (await execute(binary, ['instrument', 'java', '-service', 'orders-java', '-javaagent', jar])).stdout;
      const url = instructions.match(/https:\/\/\S+opentelemetry-javaagent\.jar/)[0];
      const sha = instructions.match(/echo '([0-9a-f]{64}) /)[1];
      const response = await fetch(url);
      assert.equal(response.status, 200);
      fs.writeFileSync(jar, Buffer.from(await response.arrayBuffer()));
      assert.equal(crypto.createHash('sha256').update(fs.readFileSync(jar)).digest('hex'), sha, 'Java agent checksum mismatch');
      const javaEnv = envLines((await execute(binary, ['instrument', 'java', '-service', 'orders-java', '-javaagent', jar,
        '-port', String(relayPort), '-env'])).stdout);
      const javaFile = path.join(dir, 'App.java');
      fs.writeFileSync(javaFile, `import java.net.URI;
import java.net.http.*;
public class App {
  public static void main(String[] args) throws Exception {
    HttpClient client = HttpClient.newHttpClient();
    for (String route : new String[] {"/ok", "/fail"}) {
      HttpResponse<String> r = client.send(HttpRequest.newBuilder(URI.create(args[0] + route)).build(), HttpResponse.BodyHandlers.ofString());
      System.out.println(route + " " + r.statusCode());
    }
    Thread.sleep(3000);
  }
}
`);
      // Compile first: the Java agent does not start inside JDK tools, and the
      // single-file source launcher counts as one (javac runs in that JVM).
      await execute('javac', ['-d', dir, javaFile]);
      const java = start('java', ['-cp', dir, 'App', `http://127.0.0.1:${pythonPort}`], { ...javaEnv, OTEL_BSP_SCHEDULE_DELAY: '500' }, 'java');
      await new Promise(resolve => java.once('exit', resolve));
      assert.equal(java.exitCode, 0, `Java app failed: ${java.logs()}`);
      await until(() => spans('orders-java').filter(s => s.kind === 3).length >= 2, `No Java client spans. Java: ${java.logs()}`);
      const client = spans('orders-java').filter(s => s.kind === 3);
      assert.ok(client.some(s => s.status === 2), 'The Java call that got HTTP 500 is not an error span');
      // Distributed trace: Flask's server span continues the Java client span.
      await until(() => spans('billing-python').some(s => client.some(c => c.traceId === s.traceId && c.spanId === s.parentSpanId)),
        'The Python server span does not continue the Java trace');
      assert.equal(JSON.parse(client[0].resource)['host.id'], identity.hostId);
      javaChecked = true;
    }

    // Removal: the same application without the instrumentation environment sends nothing.
    await stop(pythonApp);
    await delay(1500);
    const before = spans('billing-python').length;
    pythonApp = start(python, [appFile, String(pythonPort)], {}, 'python-plain');
    await until(async () => await get(`http://127.0.0.1:${pythonPort}/ok`) === 200, 'Plain Flask did not start');
    await get(`http://127.0.0.1:${pythonPort}/fail`);
    await delay(4000);
    assert.equal(spans('billing-python').length, before, 'Spans still arrive after removing the instrumentation');

    // The relay reports its coverage and forwarded spans through the agent's own metrics.
    await until(() => store.queryMetrics({ agentId: identity.agentId, service: 'kua-host' })
      .some(p => p.metricName === 'kua.relay.spans' && p.attributes.point?.outcome === 'forwarded' && p.value > 0), 'Relay counters missing');
    console.log(`PASS: Python${javaChecked ? ' and Java' : ''} applications instrumented with the official OpenTelemetry agents reached KUA through the local relay: services, error spans,${javaChecked ? ' a Java -> Python trace,' : ''} host association and removal.`);
  } finally {
    for (const child of children.reverse()) await stop(child);
    await new Promise(resolve => gateway.close(resolve));
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

main().catch(error => {
  console.error(error.message);
  for (const child of children) if (child.logs) console.error(`--- ${child.label}:\n${child.logs()}`);
  process.exitCode = 1;
});
