'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDockerDiscoveryReader, discoveryFromInventory } = require('./dockerDiscoveryReader');

const list = items => ({ available: true, reason: null, items });
const INVENTORY = {
  server: { name: 'build-01', engine: 'podman', version: '6.2.1', os: 'linux', rootless: true },
  containers: list([
    { id: 'a1', name: 'shop-db-1', image: 'mysql:8.4', state: 'running', status: 'Up', ports: [{ ip: '0.0.0.0', private: 3306, public: 3307, type: 'tcp' }, { ip: null, private: 33060, public: null, type: 'tcp' }], networks: ['shop_default', 'bridge'], mounts: [{ type: 'volume', source: 'shop_data', destination: '/var/lib/mysql' }], compose: { project: 'shop', service: 'db' } },
    { id: 'a2', name: 'cache', image: 'redis:7', state: 'exited', status: 'Exited', ports: [{ ip: '127.0.0.1', private: 6379, public: 6380, type: 'tcp' }], networks: ['bridge'], mounts: [], compose: null },
  ]),
  volumes: list([{ name: 'shop_data', driver: 'local', inUse: true, compose: 'shop' }, { name: 'orphan', driver: 'local', inUse: false }]),
  networks: list([{ name: 'shop_default', driver: 'bridge', internal: false }, { name: 'bridge', driver: 'bridge' }]),
  compose: [{ name: 'shop', services: ['db'], running: 1, total: 1 }],
}

test('a host becomes its engine, containers with their addresses, Compose projects, used volumes and user networks', () => {
  const preview = discoveryFromInventory(INVENTORY, { profileId: 'h1', host: { transport: 'local' } });
  assert.deepEqual(preview.scope, { id: 'docker:build-01', provider: 'docker', profileId: 'h1', scopeId: 'build-01', region: '' });
  const byKey = Object.fromEntries(preview.nodes.map(node => [node.discoveryKey, node]));
  assert.deepEqual(Object.keys(byKey).sort(), ['build-01', 'build-01/compose/shop', 'build-01/container/cache', 'build-01/container/shop-db-1', 'build-01/network/shop_default', 'build-01/volume/shop_data']);
  assert.deepEqual(byKey['build-01/container/shop-db-1'].endpoints, ['127.0.0.1:3307', 'localhost:3307'])
  assert.deepEqual(byKey['build-01/container/cache'].endpoints, ['127.0.0.1:6380'])
  assert.equal(byKey['build-01/container/shop-db-1'].composeService, 'db');
  const rel = preview.relationships.map(edge => `${preview.nodes.find(n => n.id === edge.sourceNodeId).name} ${edge.relationType} ${preview.nodes.find(n => n.id === edge.targetNodeId).name}`).sort();
  assert.deepEqual(rel, ['cache runs_on build-01', 'shop owns shop-db-1', 'shop-db-1 attached_to shop_default', 'shop-db-1 runs_on build-01', 'shop-db-1 uses shop_data']);
  assert.equal(preview.nodes.some(node => '_mounts' in node), false);
  assert.equal(preview.estimate.cost, 'none');
  const anonymous = 'a'.repeat(64);
  const named = discoveryFromInventory({ ...INVENTORY, containers: list([{ ...INVENTORY.containers.items[0], mounts: [{ type: 'volume', source: anonymous, destination: '/data' }] }]), volumes: list([{ name: anonymous, inUse: true }]) }, { profileId: 'h1', host: { transport: 'local' } });
  const volume = named.nodes.find(node => node.resourceType === 'docker-volume');
  assert.equal(volume.name, 'shop-db-1:/data');
  assert.equal(volume.nativeId, `build-01/volume/${anonymous}`);
  assert.equal(named.relationships.some(edge => edge.relationType === 'uses' && edge.targetNodeId === volume.id), true);
});

test('a remote host\'s containers answer on its SSH address; an unreadable host says why', async () => {
  const preview = discoveryFromInventory(INVENTORY, { profileId: 'h2', host: { transport: 'ssh', ssh: { host: '10.0.0.5', password: 'secret' } } });
  const db = preview.nodes.find(node => node.name === 'shop-db-1');
  assert.deepEqual(db.endpoints, ['10.0.0.5:3307']);
  assert.equal(JSON.stringify(preview).includes('secret'), false);
  assert.throws(() => discoveryFromInventory({ server: null, containers: { available: false, reason: 'forbidden' } }, { profileId: 'h' }), /forbidden/);
  const reader = createDockerDiscoveryReader({
    readKeys: async id => ({ id }), resolveHost: async () => ({ transport: 'local' }),
    createClient: () => ({ session: fn => fn(async () => null) }), readInventory: async () => INVENTORY,
  });
  assert.equal((await reader.preview({ profileId: 'h1' })).nodes.length, 6);
});
