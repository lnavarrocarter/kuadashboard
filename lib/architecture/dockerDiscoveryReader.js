'use strict';
/**
 * lib/architecture/dockerDiscoveryReader.js
 * Docker and Podman hosts in Architecture and KUApps (#197): the engine, its containers, Compose
 * projects, named volumes and user networks as discovered resources of the scope `docker:<host>`,
 * where <host> is the name the engine gives (its hostname). One inventory read
 * (lib/docker/inventory.js) through the host's Docker Engine API: no cloud cost.
 *
 * A container keeps the addresses its published ports answer on (the engine's address and port),
 * so a database connection or a database span that names one finds it (#463). Keys carry the host
 * (`<host>/container/<name>`): names repeat across hosts. No secret is part of a key or evidence.
 */

const { stableNodeId } = require('./cloudDiscoveryService');
const { matchDockerHostsToGuests } = require('./hostMatch');

// Networks every engine has; they say nothing about an application.
const BUILTIN_NETWORKS = new Set(['bridge', 'host', 'none', 'podman', 'default', 'nat', 'ingress', 'docker_gwbridge']);

function relationship(source, target, relationType, sourceId) {
  return {
    id: `docker:${source.id}:${relationType}:${target.id}`,
    sourceNodeId: source.id,
    targetNodeId: target.id,
    relationType,
    status: 'suggested',
    confidence: 0.99,
    evidence: [{ type: 'docker_inventory', sourceId, values: [source.discoveryKey, target.discoveryKey] }],
  };
}

/**
 * The address a published port answers on, as other tools name it: a local engine on this
 * computer, a remote one on its SSH or TCP host. A port bound to one address keeps that address.
 */
function addressesOf(container, engineAddress) {
  const out = new Set();
  for (const port of container.ports || []) {
    if (!port.public) continue;
    const bound = port.ip && !['0.0.0.0', '::', ''].includes(port.ip) ? port.ip : null;
    if (bound) out.add(`${bound.includes(':') ? `[${bound}]` : bound}:${port.public}`);
    else for (const address of engineAddress) out.add(`${address}:${port.public}`);
  }
  return [...out];
}

/** Where the engine's published ports answer, from the host's keys (lib/docker/client.js). */
function engineAddresses(host = {}) {
  if (host.transport === 'ssh' && host.ssh?.host) return [host.ssh.host];
  if (host.transport === 'tcp' && host.url) {
    try { return [new URL(host.url).hostname.replace(/^\[|\]$/g, '')]; } catch { return []; }
  }
  return ['127.0.0.1', 'localhost'];
}

/** The preview of one inventory: { scope, sources, nodes, relationships, failures, estimate }. */
function discoveryFromInventory(inventory, { profileId, host = {}, existingNodes = [] }) {
  const hostName = inventory?.server?.name;
  if (!hostName) {
    const failed = ['containers', 'images', 'volumes', 'networks'].map(name => inventory?.[name]).find(section => section?.available === false) || {};
    throw Object.assign(new Error(failed.reason ? `The Docker host could not be read (${failed.reason})` : 'The Docker host did not give its name; check that KUA reaches its Docker Engine API'), { kind: 'failed' });
  }
  const sourceId = `docker:host:${hostName}`;
  const source = { id: sourceId, type: 'docker_inventory', provider: 'docker', name: hostName, readOnly: true };
  const scope = { id: `docker:${hostName}`, provider: 'docker', profileId, scopeId: hostName, region: '' };
  const node = (resourceType, key, name, details = {}) => ({
    id: stableNodeId({ provider: 'docker', scopeId: hostName, location: 'host', resourceType, nativeId: key }),
    name,
    provider: 'docker',
    accountId: hostName,
    region: '',
    resourceType,
    kind: resourceType,
    nativeId: key,
    discoveryKey: key,
    sourceId,
    manual: false,
    // The host's profile (a local id, like the scope's): the map opens the resource in KUA's Docker view.
    dockerHostId: profileId,
    evidence: [{ type: 'docker_inventory', sourceId, values: [key, name] }],
    ...details,
  });

  const server = inventory.server;
  const address = engineAddresses(host);
  const engine = node('docker-host', `${hostName}`, hostName, {
    engine: server.engine || 'docker', version: server.version || null, os: server.os || null, rootless: !!server.rootless,
    ...(host.transport !== 'local' && address[0] ? { privateAddress: address[0], endpoints: address } : {}),
  });
  const containers = (inventory.containers?.items || []).map(container => {
    const endpoints = addressesOf(container, address);
    return node('docker-container', `${hostName}/container/${container.name}`, container.name, {
      containerId: container.id, image: container.image, state: container.state, status: container.status,
      ports: (container.ports || []).filter(port => port.public).map(port => `${port.public}→${port.private}/${port.type}`),
      ...(container.compose ? { composeProject: container.compose.project, composeService: container.compose.service } : {}),
      ...(endpoints.length ? { privateAddress: endpoints[0], endpoints } : {}),
      _mounts: container.mounts || [], _networks: container.networks || [],
    });
  });
  const projects = (inventory.compose || []).map(project => node('docker-compose', `${hostName}/compose/${project.name}`, project.name, {
    services: project.services, running: project.running, total: project.total,
  }));
  // An anonymous volume (a 64-hex name) is named after where it is mounted, as a person knows it.
  const mountedAt = new Map();
  for (const container of inventory.containers?.items || []) {
    for (const mount of (container.mounts || []).filter(item => item.type === 'volume' && item.source)) {
      if (!mountedAt.has(mount.source)) mountedAt.set(mount.source, `${container.name}:${mount.destination}`);
    }
  }
  const volumes = (inventory.volumes?.items || []).filter(volume => volume.inUse).map(volume => {
    const anonymous = /^[a-f0-9]{64}$/.test(volume.name);
    return node('docker-volume', `${hostName}/volume/${volume.name}`, anonymous && mountedAt.has(volume.name) ? mountedAt.get(volume.name) : volume.name, {
      volumeName: volume.name, anonymous, driver: volume.driver || null, ...(volume.compose ? { composeProject: volume.compose } : {}),
    });
  });
  const networks = (inventory.networks?.items || []).filter(network => !BUILTIN_NETWORKS.has(network.name)).map(network => node('docker-network', `${hostName}/network/${network.name}`, network.name, {
    driver: network.driver || null, internal: !!network.internal,
  }));

  const byName = (list, name) => list.find(item => item.name === name);
  const byVolume = name => volumes.find(item => item.volumeName === name);
  const relationships = [];
  for (const container of containers) {
    relationships.push(relationship(container, engine, 'runs_on', sourceId));
    const project = container.composeProject && byName(projects, container.composeProject);
    if (project) relationships.push(relationship(project, container, 'owns', sourceId));
    for (const mount of container._mounts.filter(item => item.type === 'volume')) {
      const volume = byVolume(mount.source);
      if (volume) relationships.push(relationship(container, volume, 'uses', sourceId));
    }
    for (const name of container._networks) {
      const network = byName(networks, name);
      if (network) relationships.push(relationship(container, network, 'attached_to', sourceId));
    }
    delete container._mounts;
    delete container._networks;
  }
  // The Proxmox VM or LXC this engine runs in, when the map already has it (lib/architecture/hostMatch.js).
  relationships.push(...matchDockerHostsToGuests([engine], existingNodes));
  const failures = ['containers', 'volumes', 'networks']
    .filter(name => inventory[name]?.available === false)
    .map(name => ({ section: name, reason: inventory[name].reason, message: `KUA could not read the host's ${name}` }));

  return {
    scope,
    sources: [source],
    nodes: [engine, ...projects, ...containers, ...volumes, ...networks],
    relationships,
    failures,
    estimate: { requests: 6, cost: 'none', containers: containers.length, volumes: volumes.length, networks: networks.length, compose: projects.length },
  };
}

function createDockerDiscoveryReader({
  readKeys = (...args) => require('../../routes/docker').readDockerKeys(...args),
  resolveHost = (...args) => require('../../routes/docker').resolveHost(...args),
  createClient = (...args) => require('../docker/client').createDockerClient(...args),
  readInventory = (...args) => require('../docker/inventory').readDockerInventory(...args),
} = {}) {
  return {
    async preview({ profileId, existingNodes = [] }) {
      try {
        const host = await resolveHost(await readKeys(profileId));
        const inventory = await createClient(host).session(read => readInventory(read));
        return discoveryFromInventory(inventory, { profileId, host, existingNodes });
      } catch (error) {
        const { STATUS_BY_KIND } = require('../../routes/docker');
        throw Object.assign(error, { statusCode: error.statusCode || STATUS_BY_KIND[error.kind] || 502 });
      }
    },
  };
}

module.exports = { createDockerDiscoveryReader, discoveryFromInventory, engineAddresses };
