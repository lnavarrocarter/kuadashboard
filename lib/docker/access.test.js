'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { deniedMessage, groupName, socketAccess } = require('./access');
const { dockerError } = require('./client');

const GROUPS = 'root:x:0:\nwheel:x:998:me\ndocker:x:961:\n';
const linux = (over = {}) => ({
  platform: 'linux',
  env: { XDG_RUNTIME_DIR: '/run/user/1000', PATH: '/usr/bin:/bin' },
  stat: () => ({ gid: 961 }),
  exists: file => file === '/usr/bin/podman',
  readGroups: () => GROUPS,
  ...over,
});

test('a refused Linux socket names its group and offers the group and the rootless Podman socket', () => {
  assert.equal(groupName(961, () => GROUPS), 'docker');
  assert.equal(groupName(5, () => GROUPS), null);
  const access = socketAccess('/var/run/docker.sock', linux());
  assert.equal(access.group, 'docker');
  assert.deepEqual(access.fixes.map(fix => [fix.kind, fix.command]), [
    ['group', 'sudo usermod -aG docker $USER'],
    ['podman', 'systemctl --user enable --now podman.socket'],
  ]);
  assert.match(access.fixes[0].note, /sign out.*root/);
  assert.equal(deniedMessage(access.socket, access), 'KUA may not open /var/run/docker.sock (group docker): this user needs access to it (join the docker group), or use a rootless or Podman socket');
});

test('Podman is offered only when it is installed and its rootless socket is not there', () => {
  assert.deepEqual(socketAccess('/var/run/docker.sock', linux({ exists: () => false })).fixes.map(fix => fix.kind), ['group']);
  assert.deepEqual(socketAccess('/var/run/docker.sock', linux({ exists: () => true })).fixes.map(fix => fix.kind), ['group']);
  // The rootless socket itself refused: joining a group is no answer, and Podman is already there.
  assert.deepEqual(socketAccess('/run/user/1000/podman/podman.sock', linux({ stat: () => ({ gid: 0 }) })).fixes, []);
});

test('root-owned or vanished sockets, and other systems, get no group', () => {
  assert.equal(socketAccess('/var/run/docker.sock', linux({ stat: () => ({ gid: 0 }) })).group, null);
  assert.equal(socketAccess('/var/run/docker.sock', linux({ stat: () => { throw new Error('ENOENT'); } })).group, null);
  assert.deepEqual(socketAccess('/var/run/docker.sock', { platform: 'darwin' }), { socket: '/var/run/docker.sock', group: null, fixes: [] });
});

test('the client names a refused local socket and carries the help', () => {
  const help = { socket: '/var/run/docker.sock', group: 'docker', fixes: [] };
  const error = dockerError(Object.assign(new Error('connect EACCES'), { code: 'EACCES' }), { transport: 'local', socket: '/var/run/docker.sock' }, { access: () => help });
  assert.equal(error.kind, 'forbidden');
  assert.match(error.message, /\/var\/run\/docker\.sock \(group docker\)/);
  assert.equal(error.access, help);
  const remote = dockerError(Object.assign(new Error('x'), { code: 'EACCES' }), { transport: 'ssh' });
  assert.equal(remote.access, undefined);
  assert.match(remote.message, /docker group/);
});
