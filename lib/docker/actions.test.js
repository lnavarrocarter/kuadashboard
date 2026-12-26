'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { cleanupCandidates, createDockerActions } = require('./actions');

/** A fake Docker host: containers, images and volumes it removes as asked. */
function fakeHost() {
  const state = {
    containers: [
      { Id: 'c-web', Names: ['/web'], Image: 'nginx:1.27', ImageID: 'sha256:img-nginx', State: 'running', Status: 'Up 2 hours', Mounts: [{ Type: 'volume', Name: 'web-data' }] },
      { Id: 'c-old', Names: ['/old-job'], Image: 'busybox', ImageID: 'sha256:img-busybox', State: 'exited', Status: 'Exited (0)', Mounts: [] },
    ],
    images: [
      { Id: 'sha256:img-nginx', RepoTags: ['nginx:1.27'], Size: 190e6 },
      { Id: 'sha256:aaaaaaaaaaaaaaaa', RepoTags: ['<none>:<none>'], Size: 300e6, Created: 1700000000 },
      { Id: 'sha256:bbbbbbbbbbbbbbbb', RepoTags: [], Size: 50e6 },
    ],
    volumes: [{ Name: 'web-data', Driver: 'local' }, { Name: 'orphan', Driver: 'local' }],
    calls: [],
  };
  const byRef = ref => state.containers.find(container => container.Id === ref || container.Names[0] === `/${ref}`);
  const read = async (name, input = {}) => {
    if (name === 'containers') return state.containers;
    if (name === 'images') return state.images;
    if (name === 'volumes') return { Volumes: state.volumes };
    if (name === 'df') return { Containers: [{ Id: 'c-old', SizeRw: 4096 }], Volumes: [{ Name: 'orphan', UsageData: { RefCount: 0, Size: 1e6 } }] };
    if (name === 'container') {
      const found = byRef(input.id);
      if (!found) throw Object.assign(new Error('No such container'), { kind: 'not_found' });
      return { Id: found.Id, Name: found.Names[0], Config: { Image: found.Image, Labels: {} }, State: { Status: found.State, Running: found.State === 'running' } };
    }
    throw new Error(`unexpected read ${name}`);
  };
  const write = async (name, input) => {
    state.calls.push([name, input.id || input.name]);
    if (name === 'stop') byRef(input.id).State = 'exited';
    if (name === 'start' || name === 'restart') byRef(input.id).State = 'running';
    if (name === 'removeContainer') state.containers = state.containers.filter(container => container.Id !== input.id);
    if (name === 'removeImage') state.images = state.images.filter(image => image.Id !== input.id);
    if (name === 'removeVolume') state.volumes = state.volumes.filter(volume => volume.Name !== input.name);
    return '';
  };
  const client = { session: fn => fn(read, write) };
  return { state, read, open: async () => ({ client, hostName: 'build-01' }) };
}

test('cleanup candidates: stopped containers, untagged unused images, unmounted volumes, with sizes', async () => {
  const host = fakeHost();
  const found = await cleanupCandidates(host.read);
  assert.deepEqual(found.containers.map(item => item.name), ['old-job']);
  assert.deepEqual(found.images.map(item => item.shortId), ['aaaaaaaaaaaa', 'bbbbbbbbbbbb']);
  assert.deepEqual(found.volumes.map(item => item.name), ['orphan']);
  assert.equal(found.bytes, 4096 + 300e6 + 50e6 + 1e6);
  await assert.rejects(cleanupCandidates(host.read, ['networks']), { kind: 'invalid_request' });
  // Newer engines (Docker API 1.52, Podman 6) nest the usage under *Usage.Items.
  const newer = async (name, input) => (name === 'df' ? { ContainerUsage: { Items: [{ Id: 'c-old', SizeRw: 10 }] }, VolumeUsage: { Items: [{ Name: 'orphan', UsageData: { RefCount: 0, Size: 20 } }] } } : host.read(name, input));
  const sized = await cleanupCandidates(newer, ['containers', 'volumes']);
  assert.deepEqual([sized.containers[0].sizeBytes, sized.volumes[0].sizeBytes], [10, 20]);
});

test('the person runs container actions; remove needs the name and a stopped container', async () => {
  const host = fakeHost();
  const logged = [];
  const actions = createDockerActions({ open: host.open, audit: { log: entry => logged.push(entry) } });
  await assert.rejects(actions.run({ profileId: 'h1', action: 'start', container: 'web' }), { kind: 'conflict' });
  const stopped = await actions.run({ profileId: 'h1', action: 'stop', container: 'web' });
  assert.equal(stopped.outcome.state, 'exited');
  await assert.rejects(actions.run({ profileId: 'h1', action: 'remove', container: 'web', confirm: 'wbe' }), { kind: 'confirm_required' });
  await actions.run({ profileId: 'h1', action: 'remove', container: 'web', confirm: 'web' });
  assert.deepEqual(host.state.calls, [['stop', 'c-web'], ['removeContainer', 'c-web']]);
  // The refused start is recorded too, as an error.
  assert.deepEqual(logged.map(entry => [entry.action, entry.level, entry.details.container]), [['docker.start', 'error', 'web'], ['docker.stop', 'warning', 'web'], ['docker.remove', 'warning', 'web']]);
  await assert.rejects(actions.run({ profileId: 'h1', action: 'exec', container: 'web' }), { kind: 'invalid_request' });
});

test('a cleanup removes only the chosen items that are still unused, one by one', async () => {
  const host = fakeHost();
  const actions = createDockerActions({ open: host.open });
  const plan = await actions.run({ profileId: 'h1', action: 'cleanup', items: { images: ['aaaaaaaaaaaa'], volumes: ['orphan', 'web-data'] } });
  assert.deepEqual(host.state.calls, [['removeImage', 'sha256:aaaaaaaaaaaaaaaa'], ['removeVolume', 'orphan']]);
  assert.equal(plan.outcome.status, 'applied');
  assert.equal(plan.outcome.freedBytes, 300e6 + 1e6);
  assert.equal(host.state.images.length, 2);
});

test('an agent request waits for the person; what runs is what was requested', async () => {
  const host = fakeHost();
  let clock = Date.parse('2026-12-26T12:00:00Z');
  const logged = [];
  const actions = createDockerActions({ open: host.open, now: () => clock, audit: { log: entry => logged.push(entry.action) } });
  const restart = await actions.propose({ profileId: 'h1', action: 'restart', container: 'web', reason: 'stuck worker' });
  assert.equal(restart.status, 'pending');
  assert.equal(restart.target.id, 'c-web');
  assert.deepEqual(host.state.calls, []);

  const cleanup = await actions.propose({ profileId: 'h1', action: 'cleanup', kinds: ['containers', 'volumes'] });
  assert.deepEqual(cleanup.items.images, []);
  // Meanwhile the old job's container is started again: the cleanup skips it, never forces it.
  host.state.containers.find(container => container.Id === 'c-old').State = 'running';
  const done = await actions.approve(cleanup.id);
  assert.equal(done.status, 'partial');
  assert.deepEqual(done.outcome.skipped.map(item => item.name), ['old-job']);
  assert.deepEqual(host.state.calls, [['removeVolume', 'orphan']]);
  assert.equal((await actions.approve(cleanup.id)).status, 'partial', 'approving again returns the first outcome');

  // A container recreated with the same name is another one: the request fails.
  host.state.containers.find(container => container.Id === 'c-web').Id = 'c-web-2';
  const failed = await actions.approve(restart.id);
  assert.equal(failed.status, 'failed');
  assert.match(failed.outcome.error, /no longer exists|recreated/);

  const stale = await actions.propose({ profileId: 'h1', action: 'stop', container: 'web' });
  clock += 25 * 60 * 60 * 1000;
  assert.equal(actions.get(stale.id).status, 'expired');
  await assert.rejects(async () => actions.reject(stale.id), { kind: 'conflict' });

  const other = await actions.propose({ profileId: 'h1', action: 'stop', container: 'web' });
  assert.equal(actions.reject(other.id).status, 'rejected');
  const orphan = await actions.propose({ profileId: 'h1', action: 'stop', container: 'web' });
  assert.equal(actions.forgetHost('h1'), 1);
  assert.equal(actions.get(orphan.id).status, 'cancelled');
  assert.ok(logged.includes('docker.request') && logged.includes('docker.approve') && logged.includes('docker.reject'));
});
