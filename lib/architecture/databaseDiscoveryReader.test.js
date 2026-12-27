'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createDatabaseDiscoveryReader, discoveryFromConnections, endpointOf } = require('./databaseDiscoveryReader');

const RDS = 'arn:aws:rds:us-east-1:123456789012:db:orders';
const existing = [
  { id: 'container', resourceType: 'docker-container', endpoints: ['127.0.0.1:3307', 'localhost:3307'] },
  { id: 'rds', resourceType: 'rds', arn: RDS, endpoints: ['orders.abc.rds.amazonaws.com:5432'] },
]

test('each connection is a node without secrets, linked to the container or cloud resource that serves it', () => {
  const preview = discoveryFromConnections([
    { id: 'p1', name: 'shop', keys: { DB_ENGINE: 'mysql', MYSQL_HOST: 'localhost', MYSQL_PORT: '3307', MYSQL_USER: 'root', MYSQL_PASSWORD: 'hunter2', MYSQL_DATABASE: 'shop' } },
    { id: 'p2', name: 'orders', keys: { DB_ENGINE: 'postgres', MYSQL_HOST: '127.0.0.1', MYSQL_PORT: '15432', DB_TRANSPORT: 'ssm', DB_CLOUD_RESOURCE: RDS } },
    { id: 'p3', name: 'tunnel', keys: { DB_ENGINE: 'mysql', MYSQL_HOST: '127.0.0.1', MYSQL_PORT: '3307', DB_TRANSPORT: 'ssh' } },
    { id: 'p4', name: 'notes', keys: { DB_ENGINE: 'sqlite', DB_SQLITE_PATH: '/home/me/notes.db' } },
  ], { profileId: 'x', existingNodes: existing });
  assert.deepEqual(preview.scope, { id: 'mysql:local', provider: 'mysql', profileId: 'x', scopeId: 'local', region: '' });
  const [shop, orders, tunnel, notes] = preview.nodes;
  assert.equal(shop.endpoint, 'localhost:3307');
  assert.equal(shop.connectionId, 'p1');
  assert.equal(shop.database, 'shop');
  assert.equal(JSON.stringify(preview).includes('hunter2') || JSON.stringify(preview).includes('root'), false);
  assert.equal(notes.file, '/home/me/notes.db');
  const links = preview.relationships.map(edge => [edge.sourceNodeId, edge.targetNodeId, edge.evidence[0].type]);
  assert.deepEqual(links, [[shop.id, 'container', 'database_endpoint'], [orders.id, 'rds', 'database_cloud_resource']]);
  assert.equal(links.some(([source]) => source === tunnel.id), false, 'a tunnel address is the far side\'s');
  assert.equal(preview.estimate.requests, 0);
});

test('endpoints use the engine\'s default port; the reader reads Databases profiles only', async () => {
  assert.equal(endpointOf({ MYSQL_HOST: 'db.lan' }, 'postgres'), 'db.lan:5432');
  assert.equal(endpointOf({ MYSQL_HOST: '::1' }, 'redis'), '[::1]:6379');
  assert.equal(endpointOf({}, 'mysql'), null);
  const reader = createDatabaseDiscoveryReader({ store: () => ({
    listProfiles: async () => [{ id: 'p1', name: 'shop', provider: 'mysql' }, { id: 'a', name: 'aws', provider: 'aws' }],
    getRawKeys: async () => ({ MYSQL_HOST: 'localhost' }),
  }) });
  assert.deepEqual((await reader.preview({ profileId: 'x' })).nodes.map(node => node.name), ['shop']);
});

test('a direct connection to a VM\'s address links to the VM when no container answers on its port', () => {
  const vm = { id: 'vm', resourceType: 'proxmox-qemu', endpoints: ['10.0.0.50', 'fe80::1'] };
  const dockerHost = { id: 'engine', resourceType: 'docker-host', endpoints: ['10.0.0.50'] };
  const container = { id: 'pg', resourceType: 'docker-container', endpoints: ['10.0.0.50:35432'] };
  const preview = discoveryFromConnections([
    { id: 'a', name: 'native', keys: { DB_ENGINE: 'postgres', MYSQL_HOST: '10.0.0.50' } },
    { id: 'b', name: 'in docker', keys: { DB_ENGINE: 'postgres', MYSQL_HOST: '10.0.0.50', MYSQL_PORT: '35432' } },
    { id: 'c', name: 'elsewhere', keys: { DB_ENGINE: 'mysql', MYSQL_HOST: '10.0.0.99' } },
  ], { profileId: 'x', existingNodes: [vm, dockerHost, container] });
  const target = name => preview.relationships.find(edge => edge.sourceNodeId === preview.nodes.find(node => node.name === name).id)?.targetNodeId;
  assert.equal(target('native'), 'vm', 'the VM wins over the Docker host at the same address');
  assert.equal(target('in docker'), 'pg', 'a published port wins over the machine');
  assert.equal(target('elsewhere'), undefined);
  // Two machines with the same address and no Proxmox guest: ambiguous, no link.
  const twice = discoveryFromConnections([{ id: 'a', name: 'native', keys: { DB_ENGINE: 'postgres', MYSQL_HOST: '10.0.0.50' } }], { profileId: 'x', existingNodes: [dockerHost, { ...dockerHost, id: 'other' }] });
  assert.equal(twice.relationships.length, 0);
});
