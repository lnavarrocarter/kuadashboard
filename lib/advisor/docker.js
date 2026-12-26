'use strict';
/**
 * lib/advisor/docker.js
 * Good-practice checks for a Docker or Podman host (#198), from what the Engine API answers to
 * GETs: the host's version, the container list, one inspect per container (up to 200), and the
 * image and volume lists. collectDocker() does the reads; adviseDocker() is pure.
 *
 * Environment values are only tested against SECRET_NAME_RE by name; a value is never kept in a
 * finding. Texts are i18n keys advisor.rule.<id>.title / .body (frontend locales).
 */

const { check, buildReport, isFloatingImage, SECRET_NAME_RE } = require('./core');
const { maskArgs } = require('../docker/inventory');

const MAX_INSPECTED = 200;
const CONCURRENCY = 6;
const RESTART_LOOP = 5;

const DOCS = {
  privileged: 'https://docs.docker.com/engine/containers/run/#runtime-privilege-and-linux-capabilities',
  socket: 'https://docs.docker.com/engine/security/protect-access/',
  ports: 'https://docs.docker.com/engine/network/packet-filtering-firewalls/',
  secrets: 'https://docs.docker.com/compose/how-tos/use-secrets/',
  user: 'https://docs.docker.com/engine/security/userns-remap/',
  rootless: 'https://docs.docker.com/engine/security/rootless/',
  restart: 'https://docs.docker.com/engine/containers/start-containers-automatically/',
  resources: 'https://docs.docker.com/engine/containers/resource_constraints/',
  healthcheck: 'https://docs.docker.com/reference/dockerfile/#healthcheck',
  tags: 'https://docs.docker.com/build/building/best-practices/#pin-base-image-versions',
  prune: 'https://docs.docker.com/engine/manage-resources/pruning/',
  network: 'https://docs.docker.com/engine/network/drivers/bridge/#differences-between-user-defined-bridges-and-the-default-bridge',
  releases: 'https://docs.docker.com/engine/release-notes/',
};

const RULES = {
  privileged: { id: 'docker.privileged', category: 'security', severity: 'high', docs: DOCS.privileged },
  dangerousCaps: { id: 'docker.dangerous_capabilities', category: 'security', severity: 'high', docs: DOCS.privileged },
  socketMounted: { id: 'docker.socket_mounted', category: 'security', severity: 'high', docs: DOCS.socket },
  hostPathMounted: { id: 'docker.host_path_mounted', category: 'security', severity: 'medium', docs: DOCS.socket },
  hostNamespace: { id: 'docker.host_namespace', category: 'security', severity: 'medium', docs: DOCS.privileged },
  publicPorts: { id: 'docker.ports_all_interfaces', category: 'security', severity: 'medium', docs: DOCS.ports },
  secretEnv: { id: 'docker.secret_env', category: 'security', severity: 'medium', docs: DOCS.secrets },
  secretInCommand: { id: 'docker.secret_in_command', category: 'security', severity: 'high', docs: DOCS.secrets },
  runsAsRoot: { id: 'docker.runs_as_root', category: 'security', severity: 'low', docs: DOCS.user },
  unhealthy: { id: 'docker.unhealthy', category: 'infrastructure', severity: 'high', docs: DOCS.healthcheck },
  restartLoop: { id: 'docker.restart_loop', category: 'infrastructure', severity: 'high', docs: DOCS.restart },
  oomKilled: { id: 'docker.oom_killed', category: 'infrastructure', severity: 'medium', docs: DOCS.resources },
  exitedWithError: { id: 'docker.exited_with_error', category: 'infrastructure', severity: 'medium', docs: DOCS.restart },
  noRestartPolicy: { id: 'docker.no_restart_policy', category: 'infrastructure', severity: 'low', docs: DOCS.restart },
  noMemoryLimit: { id: 'docker.no_memory_limit', category: 'infrastructure', severity: 'low', docs: DOCS.resources },
  danglingImages: { id: 'docker.dangling_images', category: 'infrastructure', severity: 'low', docs: DOCS.prune },
  unusedVolumes: { id: 'docker.unused_volumes', category: 'infrastructure', severity: 'low', docs: DOCS.prune },
  defaultBridge: { id: 'docker.default_bridge', category: 'architecture', severity: 'low', docs: DOCS.network },
  floatingImage: { id: 'docker.floating_image', category: 'development', severity: 'medium', docs: DOCS.tags },
  noHealthcheck: { id: 'docker.no_healthcheck', category: 'development', severity: 'low', docs: DOCS.healthcheck },
  engineOld: { id: 'docker.engine_outdated', category: 'development', severity: 'medium', docs: DOCS.releases },
};

// Capabilities that open the host to the container (beyond Docker's default set).
const DANGEROUS_CAPS = new Set(['ALL', 'SYS_ADMIN', 'SYS_MODULE', 'SYS_PTRACE', 'SYS_RAWIO', 'NET_ADMIN', 'DAC_READ_SEARCH', 'SYS_BOOT', 'BPF', 'PERFMON']);
const SOCKET_PATH = /(^|\/)(docker|podman|containerd)\.sock$|\/run\/containerd\b/;
// Host paths whose bind mount reaches the whole host or its credentials.
const HOST_PATHS = new Set(['/', '/etc', '/root', '/home', '/var/lib/docker', '/var/run', '/run', '/proc', '/sys', '/dev', '/boot', '/usr']);
// Engines older than these majors no longer receive fixes (Docker supports the two latest majors; Podman 4 is the oldest still shipped by distributions).
const OLDEST_SUPPORTED = { docker: 26, podman: 4 };

const nameOf = container => String(container.Name || container.Names?.[0] || container.Id || '').replace(/^\//, '');
const resource = (container, detail = null) => ({ name: nameOf(container), kind: 'container', ...(detail ? { detail } : {}) });
const isRunning = container => container.State?.Running === true || container.State?.Status === 'running';
const capName = cap => String(cap || '').toUpperCase().replace(/^CAP_/, '');
const allInterfaces = ip => !ip || ip === '0.0.0.0' || ip === '::';

/** Maps over items with at most `limit` in flight; a failure is kept, never thrown. */
async function settleLimited(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const index = next++;
      try { results[index] = { ok: true, value: await fn(items[index]) }; } catch (error) { results[index] = { ok: false, error }; }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

/** The reads: `read` is a Docker client session read (lib/docker/client.js). */
async function collectDocker(read) {
  const unavailable = [];
  const guarded = async (source, fn) => {
    try { return await fn(); } catch (error) { unavailable.push({ source, error: error.message, reason: error.kind || 'failed' }); return null; }
  };
  const [version, list, images, volumes] = await Promise.all([
    guarded('version', () => read('version')),
    guarded('containers', () => read('containers')),
    guarded('images', () => read('images')),
    guarded('volumes', () => read('volumes')),
  ]);
  if (!version && !list) {
    const first = unavailable[0] || {};
    throw Object.assign(new Error(first.error || 'The Docker host did not answer'), { kind: first.reason || 'failed' });
  }
  const summaries = Array.isArray(list) ? list : [];
  const inspected = await settleLimited(summaries.slice(0, MAX_INSPECTED), CONCURRENCY, item => read('container', { id: item.Id }));
  const containers = inspected.filter(result => result.ok).map(result => result.value);
  const failed = inspected.filter(result => !result.ok).length;
  if (failed) unavailable.push({ source: 'inspect', error: `${failed} container(s) could not be inspected`, reason: 'failed' });
  return { version, summaries, containers, images: Array.isArray(images) ? images : null, volumes: volumes?.Volumes || (volumes ? [] : null), truncated: summaries.length > MAX_INSPECTED, unavailable };
}

function engineOf(version) {
  if (!version) return null;
  const podman = (version.Components || []).some(component => /podman/i.test(component.Name || ''));
  const engine = podman ? 'podman' : 'docker';
  const major = Number.parseInt(String(version.Version || '').split('.')[0], 10);
  return { engine, version: version.Version || null, major: Number.isFinite(major) ? major : null };
}

/** The report from collectDocker()'s data; `scope` is { profileId, name }. */
function adviseDocker({ version, containers = [], images = null, volumes = null, truncated = false, unavailable = [] }, { scope = null, now = Date.now() } = {}) {
  const findings = Object.fromEntries(Object.keys(RULES).map(key => [key, []]));
  const add = (key, container, detail) => findings[key].push(resource(container, detail));
  const mountedVolumes = new Set();

  for (const container of containers) {
    const host = container.HostConfig || {};
    const config = container.Config || {};
    const running = isRunning(container);
    const mounts = container.Mounts || [];
    for (const mount of mounts) if (mount.Type === 'volume' && mount.Name) mountedVolumes.add(mount.Name);

    if (host.Privileged) add('privileged', container);
    const caps = (host.CapAdd || []).map(capName).filter(cap => DANGEROUS_CAPS.has(cap));
    if (caps.length) add('dangerousCaps', container, caps.join(', '));
    const binds = mounts.filter(mount => mount.Type === 'bind');
    const socket = binds.find(mount => SOCKET_PATH.test(String(mount.Source || '')));
    if (socket) add('socketMounted', container, `${socket.Source} → ${socket.Destination}`);
    const hostPath = binds.find(mount => mount !== socket && HOST_PATHS.has(String(mount.Source || '').replace(/\/+$/, '') || '/'));
    if (hostPath) add('hostPathMounted', container, `${hostPath.Source} → ${hostPath.Destination}${hostPath.RW === false ? ' (ro)' : ''}`);
    const namespaces = [['network', host.NetworkMode], ['pid', host.PidMode], ['ipc', host.IpcMode], ['uts', host.UTSMode], ['userns', host.UsernsMode]].filter(([, mode]) => mode === 'host').map(([kind]) => kind);
    if (namespaces.length) add('hostNamespace', container, namespaces.join(', '));
    const published = Object.entries(host.PortBindings || {}).flatMap(([port, bindings]) => (bindings || []).filter(binding => binding?.HostPort && allInterfaces(binding.HostIp)).map(binding => `${binding.HostPort}→${port}`));
    if (published.length) add('publicPorts', container, published.join(', '));
    const secrets = (config.Env || []).map(entry => entry.split('=')).filter(([name, ...value]) => SECRET_NAME_RE.test(name) && value.join('=').length > 0).map(([name]) => name);
    if (secrets.length) add('secretEnv', container, secrets.slice(0, 5).join(', '));
    const flags = [];
    maskArgs([...(config.Entrypoint || []), ...(config.Cmd || [])], flags);
    if (flags.length) add('secretInCommand', container, [...new Set(flags)].slice(0, 5).join(', '));
    const user = String(config.User || '').split(':')[0];
    if (!user || user === '0' || user === 'root') add('runsAsRoot', container);

    if (container.State?.Health?.Status === 'unhealthy') add('unhealthy', container);
    if (container.State?.Restarting || (container.RestartCount || 0) >= RESTART_LOOP) add('restartLoop', container, `${container.RestartCount || 0} restarts`);
    if (container.State?.OOMKilled) add('oomKilled', container);
    if (!running && container.State?.Status === 'exited' && container.State.ExitCode) add('exitedWithError', container, `exit ${container.State.ExitCode}`);
    if (running && ['', 'no'].includes(host.RestartPolicy?.Name || '') && !host.AutoRemove) add('noRestartPolicy', container);
    if (running && !host.Memory) add('noMemoryLimit', container);
    if (running && (host.NetworkMode === 'default' || host.NetworkMode === 'bridge')) add('defaultBridge', container);
    if (isFloatingImage(config.Image)) add('floatingImage', container, config.Image);
    if (running && (!config.Healthcheck?.Test?.length || config.Healthcheck.Test[0] === 'NONE')) add('noHealthcheck', container);
  }

  const results = [];
  const evaluated = new Set(['danglingImages', 'unusedVolumes', 'engineOld']);
  if (containers.length || !unavailable.some(item => item.source === 'containers')) {
    for (const key of Object.keys(RULES)) if (!evaluated.has(key)) results.push(check(RULES[key], findings[key]));
  }
  if (images) {
    const dangling = images.filter(image => !(image.RepoTags || []).some(tag => tag !== '<none>:<none>'));
    const bytes = dangling.reduce((sum, image) => sum + (image.Size || 0), 0);
    results.push(check(RULES.danglingImages, dangling.map(image => ({ name: String(image.Id || '').replace(/^sha256:/, '').slice(0, 12), kind: 'image', detail: `${Math.round((image.Size || 0) / 1048576)} MiB` })), { size: `${Math.round(bytes / 1048576)} MiB` }));
  }
  if (volumes && !unavailable.some(item => item.source === 'inspect') && !truncated) {
    results.push(check(RULES.unusedVolumes, volumes.filter(volume => !mountedVolumes.has(volume.Name)).map(volume => ({ name: volume.Name, kind: 'volume' }))));
  }
  const engine = engineOf(version);
  if (engine?.major !== null && engine?.major !== undefined) {
    const oldest = OLDEST_SUPPORTED[engine.engine];
    results.push(check(RULES.engineOld, engine.major < oldest ? [{ name: `${engine.engine} ${engine.version}`, kind: 'engine' }] : [], { oldest: `${engine.engine === 'podman' ? 'Podman' : 'Docker'} ${oldest}` }));
  }
  const report = buildReport(results, { scope, unavailable, now });
  return { ...report, engine, containersChecked: containers.length, truncated };
}

module.exports = { DANGEROUS_CAPS, MAX_INSPECTED, RULES, adviseDocker, collectDocker };
