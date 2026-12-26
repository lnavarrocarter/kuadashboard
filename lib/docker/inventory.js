'use strict';
/**
 * lib/docker/inventory.js
 * What a Docker host holds (#197), read-only: the host, its containers, images, volumes, networks
 * and Compose projects (from the com.docker.compose.* labels). A container's detail shows its
 * configuration with environment values masked when their name looks sensitive; its logs and one
 * stats sample are read on demand.
 */

const { isSensitiveColumn } = require('../mysql/readQuery');
const { parseLogs } = require('./client');

const MASKED = '[masked]';
// Flag names that carry a secret in a command line: --requirepass x, --password=x, --api-key x…
const SECRET_FLAG = /^-{1,2}([a-z0-9_.-]*(pass(word|wd)?|secret|token|api[_-]?key|private[_-]?key|credential|auth))$/i;

/**
 * The words of a command with the values of secret-looking flags masked: "--requirepass x",
 * "--password=x" and "PASSWORD=x". `secrets` collects the flag names that were masked.
 */
function maskArgs(args = [], secrets = []) {
  const out = [];
  for (let index = 0; index < args.length; index += 1) {
    const word = String(args[index]);
    const eq = word.indexOf('=');
    const name = eq > 0 ? word.slice(0, eq) : word;
    if (eq > 0 && (SECRET_FLAG.test(name) || (!name.startsWith('-') && isSensitiveColumn(name)))) {
      secrets.push(name.replace(/^-+/, ''));
      out.push(`${name}=${MASKED}`);
    } else if (eq < 0 && SECRET_FLAG.test(word) && index + 1 < args.length && !String(args[index + 1]).startsWith('-')) {
      secrets.push(word.replace(/^-+/, ''));
      out.push(word, MASKED);
      index += 1;
    } else {
      out.push(word);
    }
  }
  return out;
}
const COMPOSE_PROJECT = 'com.docker.compose.project';
const COMPOSE_SERVICE = 'com.docker.compose.service';

/** Each read on its own: one that fails says so without hiding the rest. */
async function guarded(fn) {
  try { return { available: true, value: await fn() }; } catch (error) { return { available: false, reason: error.kind || 'failed', message: error.message }; }
}

function serverOf(version, info) {
  const podman = (version?.Components || []).some(component => /podman/i.test(component.Name || ''));
  return {
    engine: podman ? 'podman' : 'docker',
    version: version?.Version || null,
    apiVersion: version?.ApiVersion || null,
    os: info?.OperatingSystem || version?.Os || null,
    arch: info?.Architecture || version?.Arch || null,
    kernel: info?.KernelVersion || version?.KernelVersion || null,
    name: info?.Name || null,
    cpus: info?.NCPU ?? null,
    memoryBytes: info?.MemTotal ?? null,
    storageDriver: info?.Driver || null,
    rootless: Boolean((info?.SecurityOptions || []).some(option => /rootless/.test(option))) || Boolean(info?.Host?.Security?.Rootless),
    swarm: info?.Swarm?.LocalNodeState === 'active',
  };
}

const nameOf = container => String(container.Names?.[0] || container.Id || '').replace(/^\//, '');

function containerOf(container) {
  const labels = container.Labels || {};
  return {
    id: container.Id,
    shortId: String(container.Id || '').slice(0, 12),
    name: nameOf(container),
    image: container.Image,
    imageId: container.ImageID || null,
    command: maskArgs(String(container.Command || '').split(/\s+/).filter(Boolean)).join(' ').slice(0, 300),
    created: container.Created ? new Date(container.Created * 1000).toISOString() : null,
    state: container.State || null,
    status: container.Status || null,
    ports: (container.Ports || []).map(item => ({ ip: item.IP || null, private: item.PrivatePort, public: item.PublicPort || null, type: item.Type })),
    networks: Object.keys(container.NetworkSettings?.Networks || {}),
    mounts: (container.Mounts || []).map(mount => ({ type: mount.Type, source: mount.Name || mount.Source || null, destination: mount.Destination, rw: mount.RW !== false })),
    compose: labels[COMPOSE_PROJECT] ? { project: labels[COMPOSE_PROJECT], service: labels[COMPOSE_SERVICE] || null } : null,
  };
}

function imageOf(image, used) {
  const tags = (image.RepoTags || []).filter(tag => tag !== '<none>:<none>');
  return {
    id: image.Id,
    shortId: String(image.Id || '').replace(/^sha256:/, '').slice(0, 12),
    tags,
    digests: (image.RepoDigests || []).slice(0, 5),
    created: image.Created ? new Date(image.Created * 1000).toISOString() : null,
    sizeBytes: image.Size ?? null,
    containers: used.get(image.Id) || 0,
    dangling: !tags.length,
  };
}

/** The whole host in one read: every list is guarded on its own. */
async function readDockerInventory(read) {
  const [version, info, containers, images, volumes, networks] = await Promise.all([
    guarded(() => read('version')), guarded(() => read('info')), guarded(() => read('containers')),
    guarded(() => read('images')), guarded(() => read('volumes')), guarded(() => read('networks')),
  ]);
  if (!version.available && !containers.available) {
    throw Object.assign(new Error(version.message || 'The Docker host did not answer'), { kind: version.reason || 'failed' });
  }
  const containerItems = containers.available ? containers.value.map(containerOf).sort((a, b) => a.name.localeCompare(b.name)) : [];
  const used = new Map();
  for (const container of containers.available ? containers.value : []) used.set(container.ImageID, (used.get(container.ImageID) || 0) + 1);
  const imageItems = images.available ? images.value.map(image => imageOf(image, used)).sort((a, b) => (b.sizeBytes || 0) - (a.sizeBytes || 0)) : [];
  const mounted = new Set(containerItems.flatMap(container => container.mounts.filter(mount => mount.type === 'volume').map(mount => mount.source)));
  const volumeItems = volumes.available ? (volumes.value.Volumes || []).map(volume => ({
    name: volume.Name, driver: volume.Driver, mountpoint: volume.Mountpoint || null, created: volume.CreatedAt || null,
    compose: volume.Labels?.[COMPOSE_PROJECT] || null, inUse: mounted.has(volume.Name),
  })).sort((a, b) => a.name.localeCompare(b.name)) : [];
  const networkItems = networks.available ? networks.value.map(network => ({
    id: network.Id, name: network.Name, driver: network.Driver, scope: network.Scope || null, internal: Boolean(network.Internal),
    subnets: (network.IPAM?.Config || []).map(config => config.Subnet).filter(Boolean),
    containers: containerItems.filter(container => container.networks.includes(network.Name)).length,
    compose: network.Labels?.[COMPOSE_PROJECT] || null,
  })).sort((a, b) => a.name.localeCompare(b.name)) : [];
  const projects = new Map();
  for (const container of containerItems.filter(item => item.compose)) {
    const project = projects.get(container.compose.project) || { name: container.compose.project, services: new Set(), running: 0, total: 0 };
    if (container.compose.service) project.services.add(container.compose.service);
    project.total += 1;
    if (container.state === 'running') project.running += 1;
    projects.set(container.compose.project, project);
  }
  const counted = state => containerItems.filter(container => container.state === state).length;
  return {
    server: serverOf(version.value, info.value),
    containers: { available: containers.available, reason: containers.reason || null, items: containerItems },
    images: { available: images.available, reason: images.reason || null, items: imageItems },
    volumes: { available: volumes.available, reason: volumes.reason || null, items: volumeItems },
    networks: { available: networks.available, reason: networks.reason || null, items: networkItems },
    compose: [...projects.values()].map(project => ({ ...project, services: [...project.services].sort() })).sort((a, b) => a.name.localeCompare(b.name)),
    totals: {
      containers: containerItems.length, running: counted('running'), stopped: containerItems.length - counted('running') - counted('paused'), paused: counted('paused'),
      images: imageItems.length, imageBytes: imageItems.reduce((sum, image) => sum + (image.sizeBytes || 0), 0), danglingImages: imageItems.filter(image => image.dangling).length,
      volumes: volumeItems.length, unusedVolumes: volumeItems.filter(volume => !volume.inUse).length, networks: networkItems.length,
    },
  };
}

/** One container's configuration: environment values masked by name, never its secrets. */
async function readContainer(read, id, { mask = [] } = {}) {
  const raw = await read('container', { id });
  const env = (raw.Config?.Env || []).map(entry => {
    const at = entry.indexOf('=');
    const name = at < 0 ? entry : entry.slice(0, at);
    const value = at < 0 ? '' : entry.slice(at + 1);
    return { name, value: isSensitiveColumn(name, mask) ? MASKED : value.slice(0, 500) };
  });
  const host = raw.HostConfig || {};
  return {
    id: raw.Id,
    name: String(raw.Name || '').replace(/^\//, ''),
    image: raw.Config?.Image || null,
    created: raw.Created || null,
    state: { status: raw.State?.Status || null, running: Boolean(raw.State?.Running), startedAt: raw.State?.StartedAt || null, finishedAt: raw.State?.FinishedAt || null, exitCode: raw.State?.ExitCode ?? null, restarts: raw.RestartCount ?? 0, health: raw.State?.Health?.Status || null, oomKilled: Boolean(raw.State?.OOMKilled) },
    tty: Boolean(raw.Config?.Tty),
    command: maskArgs([...(raw.Config?.Entrypoint || []), ...(raw.Config?.Cmd || [])]).join(' ').slice(0, 500),
    workingDir: raw.Config?.WorkingDir || null,
    user: raw.Config?.User || null,
    env,
    labels: raw.Config?.Labels || {},
    ports: Object.entries(host.PortBindings || {}).map(([containerPort, bindings]) => ({ containerPort, bindings: (bindings || []).map(binding => `${binding.HostIp || '0.0.0.0'}:${binding.HostPort}`) })),
    mounts: (raw.Mounts || []).map(mount => ({ type: mount.Type, source: mount.Name || mount.Source || null, destination: mount.Destination, rw: mount.RW !== false })),
    networks: Object.entries(raw.NetworkSettings?.Networks || {}).map(([name, network]) => ({ name, ip: network.IPAddress || null, gateway: network.Gateway || null })),
    restartPolicy: host.RestartPolicy?.Name || null,
    privileged: Boolean(host.Privileged),
    capAdd: host.CapAdd || [],
    memoryLimitBytes: host.Memory || null,
    cpuLimit: host.NanoCpus ? host.NanoCpus / 1e9 : null,
    healthcheck: raw.Config?.Healthcheck?.Test || null,
  };
}

/** The last lines of a container's logs, without colours or the runtime's framing. */
async function readLogs(read, id, { tail = 200, since = 0 } = {}) {
  const detail = await read('container', { id });
  const { body } = await read('logs', { id, tail, since });
  const lines = parseLogs(body, { tty: Boolean(detail.Config?.Tty) });
  return { id: detail.Id, name: String(detail.Name || '').replace(/^\//, ''), lines, tail: Number(tail) || 200 };
}

/** One stats sample: CPU % from the sample's two readings, memory, network and block I/O. */
async function readStats(read, id) {
  const stats = await read('stats', { id });
  const cpu = stats.cpu_stats || {};
  const pre = stats.precpu_stats || {};
  const cpuDelta = (cpu.cpu_usage?.total_usage || 0) - (pre.cpu_usage?.total_usage || 0);
  const systemDelta = (cpu.system_cpu_usage || 0) - (pre.system_cpu_usage || 0);
  const cpus = cpu.online_cpus || cpu.cpu_usage?.percpu_usage?.length || 1;
  const memory = stats.memory_stats || {};
  const cache = memory.stats?.inactive_file ?? memory.stats?.cache ?? 0;
  const networks = Object.values(stats.networks || {});
  const block = stats.blkio_stats?.io_service_bytes_recursive || [];
  return {
    read: stats.read || null,
    cpuPercent: systemDelta > 0 && cpuDelta >= 0 ? Math.round((cpuDelta / systemDelta) * cpus * 10000) / 100 : null,
    memoryBytes: memory.usage != null ? Math.max(0, memory.usage - cache) : null,
    memoryLimitBytes: memory.limit ?? null,
    pids: stats.pids_stats?.current ?? null,
    network: { rxBytes: networks.reduce((sum, item) => sum + (item.rx_bytes || 0), 0), txBytes: networks.reduce((sum, item) => sum + (item.tx_bytes || 0), 0) },
    blockIo: { readBytes: block.filter(item => /read/i.test(item.op)).reduce((sum, item) => sum + (item.value || 0), 0), writeBytes: block.filter(item => /write/i.test(item.op)).reduce((sum, item) => sum + (item.value || 0), 0) },
  };
}

module.exports = { MASKED, maskArgs, readContainer, readDockerInventory, readLogs, readStats };
