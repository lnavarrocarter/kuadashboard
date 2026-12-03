'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { spawn, execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { setTimeout: delay } = require('node:timers/promises');
const express = require('express');
const { OtlpGatewayStore, createOtlpGatewayRouter } = require('../lib/apm/otlpGateway');
const execute = promisify(execFile);

async function main() {
  const binary = process.env.KUA_HOST_AGENT_BIN;
  assert.ok(binary && path.isAbsolute(binary), 'KUA_HOST_AGENT_BIN must identify the built agent by absolute path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kua-agent-smoke-'));
  const store = new OtlpGatewayStore({ filePath: ':memory:' });
  const app = express();
  app.use('/api/observability/otlp', createOtlpGatewayRouter({ store }));
  const server = http.createServer(app);
  let child;
  let done;
  let logs = '';
  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    let timer;
    try {
      await Promise.race([done, new Promise((_, reject) => {
        timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('Agent shutdown timed out')); }, 10_000);
      })]);
    } finally { clearTimeout(timer); }
  }
  function start(config, state) {
    logs = '';
    child = spawn(binary, ['run', '-config', config, '-state-dir', state], { stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', chunk => { logs = (logs + chunk.toString()).slice(-16_384); });
    done = new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => resolve(code)); });
  }
  async function until(predicate, message, seconds = 40) {
    for (let i = 0; i < seconds * 10; i += 1) {
      if (predicate()) return;
      if (child && child.exitCode !== null) throw new Error('Agent exited before expected condition');
      await delay(100);
    }
    throw new Error(message);
  }
  try {
    if (process.platform === 'win32') {
      const owner = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
      await execute('icacls.exe', [dir, '/inheritance:r', '/grant:r', `${owner}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F']);
    }
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const config = path.join(dir, 'config.json');
    const token = path.join(dir, 'enrollment-token');
    const state = path.join(dir, 'state');
    const issued = store.issueEnrollmentToken();
    fs.writeFileSync(config, JSON.stringify({
      endpoint: `http://127.0.0.1:${port}/api/observability/otlp`,
      name: 'Isolated host agent', intervalSeconds: 10, maxBufferedBatches: 3,
      maxBufferedBytes: 131072, collectProcesses: true, collectServices: false,
    }), { mode: 0o600 });
    fs.writeFileSync(token, issued.token, { mode: 0o600 });
    await execute(binary, ['enroll', '-config', config, '-state-dir', state, '-token-file', token]);
    fs.unlinkSync(token);
    const id = JSON.parse(fs.readFileSync(path.join(state, 'identity.json'), 'utf8'));
    const points = () => store.queryMetrics({ agentId: id.agentId, service: 'kua-host' });
    const queue = () => JSON.parse(fs.readFileSync(path.join(state, 'queue.json'), 'utf8'));
    start(config, state);
    await until(() => points().some(p => p.metricName === 'system.memory.usage'), 'Host measurements never reached the real OTLP gateway');
    assert.ok(points().some(p => p.metricName === 'kua.agent.memory.usage'));
    assert.ok(points().every(p => p.attributes.resource['host.id'] === id.hostId));
    assert.ok(points().every(p => Date.now() - Date.parse(p.timestamp) < 20_000));
    // Sustained consumption (#377/#378): with KUA_SMOKE_SOAK_SECONDS the agent keeps sending for
    // that long, and its own measurements must stay inside the service limits (128 MiB, 10% CPU).
    const soakSeconds = Number(process.env.KUA_SMOKE_SOAK_SECONDS || 0);
    if (soakSeconds > 0) {
      const own = name => store.queryMetrics({ agentId: id.agentId, service: 'kua-host', from: Date.now() - (soakSeconds + 120) * 1000, to: Date.now(), limit: 5000 })
        .filter(p => p.metricName === name).sort((a, b) => Date.parse(a.timestamp) - Date.parse(b.timestamp));
      await delay(soakSeconds * 1000);
      const memory = own('kua.agent.memory.usage').map(p => p.value);
      const cpu = own('kua.agent.cpu.time');
      assert.ok(memory.length >= 3 && cpu.length >= 3, `Too few self-measurements during the soak: memory ${memory.length}, cpu ${cpu.length}`);
      const peakMiB = Math.max(...memory) / (1024 * 1024);
      const cpuShare = (cpu.at(-1).value - cpu[0].value) / ((Date.parse(cpu.at(-1).timestamp) - Date.parse(cpu[0].timestamp)) / 1000);
      console.log(`SOAK: ${soakSeconds}s, ${memory.length} samples, peak memory ${peakMiB.toFixed(1)} MiB, CPU ${(cpuShare * 100).toFixed(2)}% of one core`);
      assert.ok(peakMiB < 128, `Agent memory peaked at ${peakMiB.toFixed(1)} MiB, above the 128 MiB service limit`);
      assert.ok(cpuShare < 0.10, `Agent used ${(cpuShare * 100).toFixed(2)}% of one core, above the 10% service limit`);
    }
    server.closeIdleConnections();
    await new Promise(resolve => server.close(resolve));
    // Only a batch collected after the gateway closed is certain to stay unsent:
    // one queued just before could still leave on a connection that was open.
    const closedAt = Date.now();
    await until(() => queue().batches.some(batch => batch.at > closedAt), 'Disconnected agent did not persist its samples');
    await stop();
    const retained = queue().batches.find(batch => batch.at > closedAt)?.at;
    assert.ok(retained, 'The disconnected batch was lost when the agent stopped');
    await new Promise(resolve => server.listen(port, '127.0.0.1', resolve));
    start(config, state);
    await until(() => points().some(p => Date.parse(p.timestamp) === retained) && queue().batches.length === 0, 'Restarted agent did not replay the durable buffer');
    assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'identity.json'), 'utf8')).hostId, id.hostId);
    store.revoke(id.agentId);
    const code = await Promise.race([done, delay(20_000).then(() => { throw new Error('Revoked agent did not stop'); })]);
    assert.equal(code, 3, 'Revocation must exit with the operator-action status so systemd does not restart it');
    assert.equal(JSON.parse(fs.readFileSync(path.join(state, 'identity.json'), 'utf8')).disabled, true);
    assert.equal(queue().batches.length, 0);
    assert.ok(!logs.includes(id.token) && !logs.includes(issued.token), 'Agent logs exposed a credential');
    assert.equal(points().length, 0);
    console.log('PASS: native agent enrollment, host/self metrics, freshness, durable offline replay/restart, stable identity and revocation against the real KUA gateway.');
  } finally {
    try { await stop(); } finally {
      server.closeAllConnections();
      if (server.listening) await new Promise(resolve => server.close(resolve));
      store.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
