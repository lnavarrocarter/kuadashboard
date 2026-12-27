'use strict';
/**
 * lib/docker/detect.js
 * The Docker sockets of this computer (#197), for a local host left to detection: Docker Desktop,
 * Docker Engine, rootless Docker, Podman's API service, Colima, OrbStack and Rancher Desktop, plus
 * DOCKER_HOST when it names a unix:// socket or a named pipe. Each is pinged; the first that
 * answers is the one KUA uses.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createDockerClient } = require('./client');

function candidates({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const list = [];
  const fromEnv = String(env.DOCKER_HOST || '');
  if (fromEnv.startsWith('unix://')) list.push(fromEnv.slice('unix://'.length));
  if (fromEnv.startsWith('npipe://')) list.push(fromEnv.slice('npipe://'.length).replace(/\//g, '\\') || '\\\\.\\pipe\\docker_engine');
  if (platform === 'win32') {
    list.push('//./pipe/docker_engine', '//./pipe/podman-machine-default');
  } else {
    const runtime = env.XDG_RUNTIME_DIR || (typeof process.getuid === 'function' ? `/run/user/${process.getuid()}` : null);
    list.push(
      '/var/run/docker.sock',
      ...(runtime ? [path.join(runtime, 'docker.sock'), path.join(runtime, 'podman', 'podman.sock')] : []),
      path.join(home, '.docker', 'run', 'docker.sock'),
      path.join(home, '.docker', 'desktop', 'docker.sock'),
      path.join(home, '.colima', 'default', 'docker.sock'),
      path.join(home, '.orbstack', 'run', 'docker.sock'),
      path.join(home, '.rd', 'docker.sock'),
      '/run/podman/podman.sock',
    );
  }
  return [...new Set(list)];
}

/** Every candidate with whether it exists and answers: { socket, state: ok|denied|missing|failed, engine?, version? }. */
async function detectSockets({ env, platform, home, exists = file => fs.existsSync(file), connect = socket => createDockerClient({ transport: 'local', socket }, { timeoutMs: 3000 }) } = {}) {
  const found = [];
  for (const socket of candidates({ env, platform, home })) {
    const pipe = /pipe/.test(socket);
    if (!pipe && !exists(socket)) { found.push({ socket, state: 'missing' }); continue; }
    try {
      const version = await connect(socket).read('version');
      const podman = (version.Components || []).some(component => /podman/i.test(component.Name || ''));
      found.push({ socket, state: 'ok', engine: podman ? 'podman' : 'docker', version: version.Version || null, apiVersion: version.ApiVersion || null });
    } catch (error) {
      found.push({ socket, state: error.kind === 'forbidden' ? 'denied' : pipe && error.kind === 'unreachable' ? 'missing' : 'failed', ...(error.kind === 'forbidden' ? { detail: error.message, ...(error.access ? { access: error.access } : {}) } : {}) });
    }
  }
  return found;
}

module.exports = { candidates, detectSockets };
