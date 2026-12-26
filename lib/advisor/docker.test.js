'use strict';
// Docker Advisor (#198): each rule on an inspect that breaks it, nothing on a clean one, no
// environment value in a finding, and sources that fail are reported instead of hidden.

const test = require('node:test');
const assert = require('node:assert/strict');
const { RULES, adviseDocker, collectDocker } = require('./docker');

const clean = {
  Id: 'c0', Name: '/api', RestartCount: 0,
  State: { Status: 'running', Running: true, Health: { Status: 'healthy' } },
  Config: { Image: 'ghcr.io/acme/api:1.4.2', User: '1000', Env: ['PORT=8080', 'DB_PASSWORD='], Healthcheck: { Test: ['CMD', 'curl', '-f', 'http://localhost/health'] } },
  HostConfig: { Privileged: false, CapAdd: null, NetworkMode: 'shop_default', RestartPolicy: { Name: 'unless-stopped' }, Memory: 536870912, PortBindings: { '8080/tcp': [{ HostIp: '127.0.0.1', HostPort: '8080' }] } },
  Mounts: [{ Type: 'volume', Name: 'api_data', Destination: '/data', RW: true }],
};
const risky = {
  Id: 'c1', Name: '/legacy', RestartCount: 7,
  State: { Status: 'running', Running: true, Restarting: false, OOMKilled: true, Health: { Status: 'unhealthy' } },
  Config: { Image: 'nginx', User: '', Env: ['API_TOKEN=s3cr3t-value', 'PATH=/bin'], Cmd: ['redis-server', '--requirepass', 'hunter2', '--port', '6379'], Healthcheck: null },
  HostConfig: { Privileged: true, CapAdd: ['CAP_SYS_ADMIN', 'NET_BIND_SERVICE'], NetworkMode: 'host', PidMode: 'host', RestartPolicy: { Name: 'no' }, Memory: 0, PortBindings: { '80/tcp': [{ HostIp: '', HostPort: '80' }] } },
  Mounts: [{ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' }, { Type: 'bind', Source: '/etc', Destination: '/host/etc', RW: false }],
};
const crashed = { Id: 'c2', Name: '/job', State: { Status: 'exited', Running: false, ExitCode: 137 }, Config: { Image: 'busybox:1.36', User: 'root', Env: [] }, HostConfig: { NetworkMode: 'bridge' }, Mounts: [] };
const version = { Version: '24.0.7', Components: [{ Name: 'Engine' }] };
const images = [{ Id: 'sha256:aaa', RepoTags: ['nginx:latest'], Size: 1 }, { Id: 'sha256:bbbbbbbbbbbbbbbb', RepoTags: ['<none>:<none>'], Size: 50 * 1048576 }];
const volumes = [{ Name: 'api_data' }, { Name: 'orphan' }];

const byId = report => Object.fromEntries(report.findings.map(finding => [finding.id, finding]));

test('a clean container breaks no container rule', () => {
  const report = adviseDocker({ version: { Version: '27.3.1', Components: [] }, containers: [clean], images: [], volumes: [{ Name: 'api_data' }] });
  assert.deepEqual(report.findings, []);
  assert.equal(report.summary.security.passed, 9);
});

test('each risky setting is a finding, named by container, never with an env value', () => {
  const report = adviseDocker({ version, containers: [clean, risky, crashed], images, volumes });
  const found = byId(report);
  for (const key of ['privileged', 'dangerousCaps', 'socketMounted', 'hostPathMounted', 'hostNamespace', 'publicPorts', 'secretEnv', 'secretInCommand', 'runsAsRoot', 'unhealthy', 'restartLoop', 'oomKilled', 'exitedWithError', 'noRestartPolicy', 'noMemoryLimit', 'floatingImage', 'noHealthcheck', 'danglingImages', 'unusedVolumes', 'engineOld']) {
    assert.ok(found[RULES[key].id], key);
  }
  assert.deepEqual(found['docker.dangerous_capabilities'].resources, [{ name: 'legacy', kind: 'container', detail: 'SYS_ADMIN' }]);
  assert.equal(found['docker.host_namespace'].resources[0].detail, 'network, pid');
  assert.equal(found['docker.ports_all_interfaces'].resources[0].detail, '80→80/tcp');
  assert.equal(found['docker.secret_env'].resources[0].detail, 'API_TOKEN');
  assert.deepEqual(found['docker.runs_as_root'].resources.map(item => item.name), ['legacy', 'job']);
  assert.equal(found['docker.exited_with_error'].resources[0].detail, 'exit 137');
  assert.deepEqual(found['docker.unused_volumes'].resources, [{ name: 'orphan', kind: 'volume' }]);
  assert.equal(found['docker.dangling_images'].params.size, '50 MiB');
  assert.equal(found['docker.engine_outdated'].params.oldest, 'Docker 26');
  assert.ok(!found['docker.default_bridge'], 'a stopped container on the default bridge is not a finding');
  assert.equal(found['docker.secret_in_command'].resources[0].detail, 'requirepass');
  assert.ok(!JSON.stringify(report).includes('s3cr3t'));
  assert.ok(!JSON.stringify(report).includes('hunter2'));
  assert.equal(report.findings[0].severity, 'high');
});

test('collectDocker inspects every container and reports what it could not read', async () => {
  const seen = [];
  const read = async (name, input) => {
    seen.push(input?.id ? `${name}:${input.id}` : name);
    if (name === 'version') return { Version: '6.2.1', Components: [{ Name: 'Podman Engine' }] };
    if (name === 'containers') return [{ Id: 'c0' }, { Id: 'c1' }];
    if (name === 'container') { if (input.id === 'c1') throw new Error('gone'); return clean; }
    if (name === 'images') throw Object.assign(new Error('denied'), { kind: 'forbidden' });
    return { Volumes: [] };
  };
  const data = await collectDocker(read);
  assert.deepEqual(seen.filter(item => item.startsWith('container:')).sort(), ['container:c0', 'container:c1']);
  assert.equal(data.containers.length, 1);
  assert.deepEqual(data.unavailable.map(item => item.source), ['images', 'inspect']);
  const report = adviseDocker(data);
  assert.equal(report.engine.engine, 'podman');
  assert.ok(!report.findings.some(item => item.id === 'docker.unused_volumes'), 'volumes are not judged when an inspect failed');
  await assert.rejects(collectDocker(async () => { throw Object.assign(new Error('no socket'), { kind: 'unreachable' }); }), { kind: 'unreachable' });
});
