'use strict';
/**
 * lib/architecture/databaseDiscoveryReader.js
 * The connections of the Databases tab in Architecture and KUApps (#197): each connection is a
 * resource of the scope `mysql:local` (the Databases plugin keeps the id "mysql"), with its engine
 * and the address it reaches. Read from KUA's credential store only: no database server is
 * contacted, nothing is billed, and no user, password or key reaches a node.
 *
 * A connection is linked to what serves it when the map already has it: the cloud resource it was
 * imported from (an RDS instance, an Aurora cluster, a Cloud SQL instance: DB_CLOUD_RESOURCE, #551),
 * or, for a direct connection, a node that answers on its address (a Docker container's published
 * port, a VM's IP). From the map the connection opens in the Databases viewer.
 */

const { stableNodeId } = require('./cloudDiscoveryService');
const { GUEST_TYPES, bareHost } = require('./hostMatch');

const ENGINES = new Set(['mysql', 'postgres', 'redis', 'mongo', 'sqlite', 'dynamodb', 'firestore']);
const DEFAULT_PORT = { mysql: 3306, postgres: 5432, redis: 6379, mongo: 27017 };
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const SCOPE_ID = 'local';

const engineOf = keys => (ENGINES.has(String(keys.DB_ENGINE || '').toLowerCase()) ? String(keys.DB_ENGINE).toLowerCase() : 'mysql');
const transportOf = keys => String(keys.DB_TRANSPORT || 'direct').toLowerCase();

/** The address a connection reaches, as host:port (only engines with a server address). */
function endpointOf(keys, engine) {
  const host = String(keys.MYSQL_HOST || '').trim();
  if (!host || !DEFAULT_PORT[engine]) return null;
  const port = Number.parseInt(keys.MYSQL_PORT, 10) || DEFAULT_PORT[engine];
  return `${host.includes(':') && !host.startsWith('[') ? `[${host}]` : host}:${port}`;
}

/** The forms an address takes: a loopback address answers as any loopback name. */
function addressForms(endpoint) {
  const text = String(endpoint || '').toLowerCase();
  // A bare IPv6 address (fe80::1) has colons but no port.
  if (!text.startsWith('[') && (text.match(/:/g) || []).length > 1) return [];
  const match = /^(.*):(\d+)$/.exec(text);
  if (!match) return [];
  const [, host, port] = match;
  return LOOPBACK.has(host) ? [...LOOPBACK].map(name => `${name}:${port}`) : [`${host}:${port}`];
}

/**
 * Where to look a node up: its addresses (`host:port`), its bare hosts (a VM's or a Docker host's
 * address, with no port) and its cloud identities (ARN, native id).
 */
function indexOf(nodes = []) {
  const byAddress = new Map();
  const byHost = new Map();
  const byIdentity = new Map();
  for (const node of nodes) {
    if (node.resourceType === 'database-connection') continue;
    for (const endpoint of [...new Set([...(node.endpoints || []), node.privateAddress].filter(Boolean))]) {
      const forms = addressForms(endpoint);
      for (const form of forms) if (!byAddress.has(form)) byAddress.set(form, node);
      const host = forms.length ? null : bareHost(endpoint);
      if (host && !LOOPBACK.has(host)) byHost.set(host, [...(byHost.get(host) || []), node].filter((item, index, list) => list.indexOf(item) === index));
    }
    for (const value of [node.arn, node.nativeId, node.discoveryKey].filter(Boolean)) byIdentity.set(String(value).toLowerCase(), node);
  }
  return { byAddress, byHost, byIdentity };
}

/**
 * The machine at a connection's host when no node answers on its port: a Proxmox guest first (a
 * database installed on the VM; one in a container would have matched its published port), then
 * any other single node. Several equal candidates are ambiguous: none.
 */
function hostTarget(byHost, endpoint) {
  const match = /^(.*):(\d+)$/.exec(String(endpoint || '').toLowerCase());
  const candidates = match ? byHost.get(bareHost(match[1])) || [] : [];
  const guests = candidates.filter(node => GUEST_TYPES.has(node.resourceType));
  const pool = guests.length ? guests : candidates;
  return pool.length === 1 ? pool[0] : null;
}

function relationship(source, target, evidenceType, values, sourceId) {
  return {
    id: `database:${source.id}:routes_to:${target.id}`,
    sourceNodeId: source.id,
    targetNodeId: target.id,
    relationType: 'routes_to',
    status: 'suggested',
    confidence: evidenceType === 'database_cloud_resource' ? 0.99 : 0.9,
    evidence: [{ type: evidenceType, sourceId, values }],
  };
}

/**
 * The preview of the stored connections: { scope, sources, nodes, relationships, failures, estimate }.
 * `connections` are [{ id, name, keys }]; `existingNodes` the nodes the map already has.
 */
function discoveryFromConnections(connections, { profileId, existingNodes = [] }) {
  const sourceId = 'mysql:connections:local';
  const source = { id: sourceId, type: 'database_connections', provider: 'mysql', name: 'Databases', readOnly: true };
  const scope = { id: `mysql:${SCOPE_ID}`, provider: 'mysql', profileId, scopeId: SCOPE_ID, region: '' };
  const { byAddress, byHost, byIdentity } = indexOf(existingNodes);
  const nodes = [];
  const relationships = [];
  for (const { id, name, keys = {} } of connections) {
    const engine = engineOf(keys);
    const transport = transportOf(keys);
    const endpoint = endpointOf(keys, engine);
    const cloudResources = String(keys.DB_CLOUD_RESOURCE || '').split(/\s+/).filter(Boolean).slice(0, 32);
    const key = `connection/${id}`;
    const node = {
      id: stableNodeId({ provider: 'mysql', scopeId: SCOPE_ID, location: 'local', resourceType: 'database-connection', nativeId: key }),
      name,
      provider: 'mysql',
      accountId: SCOPE_ID,
      region: String(keys.DB_AWS_REGION || '').trim(),
      resourceType: 'database-connection',
      kind: 'database-connection',
      nativeId: key,
      discoveryKey: key,
      sourceId,
      manual: false,
      connectionId: id,
      engine,
      transport,
      ...(endpoint ? { endpoint } : {}),
      ...(keys.MYSQL_DATABASE && engine !== 'redis' ? { database: String(keys.MYSQL_DATABASE).slice(0, 128) } : {}),
      ...(engine === 'sqlite' && keys.DB_SQLITE_PATH ? { file: String(keys.DB_SQLITE_PATH).slice(0, 512) } : {}),
      ...(cloudResources.length ? { cloudResources } : {}),
      evidence: [{ type: 'database_connections', sourceId, values: [key, name] }],
    };
    nodes.push(node);
    const linked = new Set();
    for (const resource of cloudResources) {
      const target = byIdentity.get(resource.toLowerCase());
      if (target && !linked.has(target.id)) { linked.add(target.id); relationships.push(relationship(node, target, 'database_cloud_resource', [key, resource], sourceId)); }
    }
    // Through a tunnel or a proxy the address is the far side's, not one the map can match.
    if (endpoint && transport === 'direct') {
      const target = addressForms(endpoint).map(form => byAddress.get(form)).find(Boolean) || hostTarget(byHost, endpoint);
      if (target && !linked.has(target.id)) relationships.push(relationship(node, target, 'database_endpoint', [key, endpoint], sourceId));
    }
  }
  return {
    scope,
    sources: [source],
    nodes,
    relationships,
    failures: [],
    estimate: { requests: 0, cost: 'none', connections: nodes.length },
  };
}

function createDatabaseDiscoveryReader({ store = () => require('../credentialStore').getStore() } = {}) {
  return {
    async preview({ profileId, existingNodes }) {
      const vault = store();
      const profiles = (await vault.listProfiles()).filter(profile => profile.provider === 'mysql');
      const connections = await Promise.all(profiles.map(async profile => ({ id: profile.id, name: profile.name, keys: (await vault.getRawKeys(profile.id)) || {} })));
      return discoveryFromConnections(connections, { profileId, existingNodes });
    },
  };
}

module.exports = { addressForms, createDatabaseDiscoveryReader, discoveryFromConnections, endpointOf };
