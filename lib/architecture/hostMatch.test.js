'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bareHost, matchDockerHostsToGuests, shortName } = require('./hostMatch');
const { discoveryFromInventory: dockerPreview } = require('./dockerDiscoveryReader');
const { discoveryFromInventory: proxmoxPreview } = require('./proxmoxDiscoveryReader');

const guest = (id, name, endpoints = [], resourceType = 'proxmox-qemu') => ({ id, name, resourceType, discoveryKey: `pve/qemu/${id}`, endpoints });
const host = (name, endpoints = []) => ({ id: `docker-${name}`, name, resourceType: 'docker-host', discoveryKey: name, endpoints });

test('addresses and names are compared as hosts and first labels', () => {
  assert.equal(bareHost('[fe80::1]:2376'), 'fe80::1');
  assert.equal(bareHost('Docker.LAN:22'), 'docker.lan');
  assert.equal(bareHost('fe80::1'), 'fe80::1');
  assert.equal(shortName('build-01.lan'), 'build-01');
  assert.equal(shortName('10.0.0.5'), '');
});

test('a Docker host runs in the guest that has its address, its name, or both', () => {
  const guests = [guest('101', 'build-01', ['10.0.0.5', '172.17.0.1']), guest('102', 'db-01', ['10.0.0.6', '172.17.0.1']), guest('200', 'web', ['10.0.0.7'], 'proxmox-lxc')];
  const [both] = matchDockerHostsToGuests([host('build-01', ['10.0.0.5'])], guests);
  assert.deepEqual([both.sourceNodeId, both.targetNodeId, both.relationType, both.status, both.confidence], ['docker-build-01', '101', 'runs_on', 'suggested', 0.97]);
  assert.deepEqual(both.evidence.map(item => item.type), ['docker_guest_address', 'docker_guest_hostname']);
  const [byAddress] = matchDockerHostsToGuests([host('ubuntu', ['10.0.0.6'])], guests);
  assert.deepEqual([byAddress.targetNodeId, byAddress.confidence], ['102', 0.9]);
  // An LXC is named by its hostname; a local engine has no address, only its name.
  const [byName] = matchDockerHostsToGuests([host('web')], guests);
  assert.deepEqual([byName.targetNodeId, byName.confidence], ['200', 0.75]);
  // The SSH host's name counts as a name too.
  assert.equal(matchDockerHostsToGuests([host('ubuntu', ['db-01.lan'])], guests)[0].targetNodeId, '102');
});

test('ambiguous or missing matches give no relationship', () => {
  const guests = [guest('101', 'build-01', ['172.17.0.1']), guest('102', 'db-01', ['172.17.0.1']), guest('103', 'app'), guest('104', 'app')];
  assert.deepEqual(matchDockerHostsToGuests([host('laptop', ['172.17.0.1'])], guests), [], 'a Docker bridge address is on many guests');
  assert.equal(matchDockerHostsToGuests([host('build-01', ['172.17.0.1'])], guests)[0].targetNodeId, '101', 'the name settles a shared address');
  assert.deepEqual(matchDockerHostsToGuests([host('app')], guests), [], 'a repeated name');
  assert.deepEqual(matchDockerHostsToGuests([host('laptop', ['127.0.0.1'])], [guest('1', 'x', ['127.0.0.1'])]), [], 'loopback is everyone\'s');
  assert.deepEqual(matchDockerHostsToGuests([{ ...host('build-01'), resourceType: 'docker-container' }], guests), []);
});

test('both readers link a Docker host and its guest, whichever is on the map already', () => {
  const inventory = { server: { name: 'build-01', engine: 'docker', version: '27' }, containers: { available: true, items: [] }, volumes: { available: true, items: [] }, networks: { available: true, items: [] }, compose: [] };
  const docker = dockerPreview(inventory, { profileId: 'h1', host: { transport: 'ssh', ssh: { host: '10.0.0.5' } } });
  const proxmox = proxmoxPreview({ cluster: { name: 'pve' }, sections: { nodes: { items: [{ name: 'pve1', status: 'online' }] }, guests: { items: [{ type: 'qemu', vmid: 101, name: 'build-01', node: 'pve1', status: 'running', addresses: ['10.0.0.5'] }] }, storage: { items: [] } } }, { profileId: 'p1' });
  const engine = docker.nodes.find(node => node.resourceType === 'docker-host');
  const vm = proxmox.nodes.find(node => node.resourceType === 'proxmox-qemu');
  const linked = preview => preview.relationships.find(edge => edge.relationType === 'runs_on' && edge.sourceNodeId === engine.id && edge.targetNodeId === vm.id);
  assert.equal(linked(docker), undefined, 'nothing to link to yet');
  assert.ok(linked(dockerPreview(inventory, { profileId: 'h1', host: { transport: 'ssh', ssh: { host: '10.0.0.5' } }, existingNodes: proxmox.nodes })));
  assert.ok(linked(proxmoxPreview({ cluster: { name: 'pve' }, sections: { nodes: { items: [{ name: 'pve1' }] }, guests: { items: [{ type: 'qemu', vmid: 101, name: 'build-01', node: 'pve1', addresses: ['10.0.0.5'] }] }, storage: { items: [] } } }, { profileId: 'p1', existingNodes: docker.nodes })));
});
