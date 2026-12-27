'use strict';
/**
 * lib/docker/access.js
 * What to do about a Docker socket this user may not open (#619). On Linux the engine's socket is
 * usually root:docker 660, so a user outside that group is refused; on macOS Docker Desktop's
 * socket belongs to the user. KUA names the socket and its group and says how to get access; it
 * never runs any of these commands itself.
 */

const fs = require('node:fs');
const path = require('node:path');

/** The name of a group id, from /etc/group; null when it is not there. */
function groupName(gid, readGroups = () => fs.readFileSync('/etc/group', 'utf8')) {
  try {
    for (const line of readGroups().split('\n')) {
      const [name, , id] = line.split(':');
      if (name && Number(id) === Number(gid)) return name;
    }
  } catch { /* no /etc/group: the group stays unnamed */ }
  return null;
}

/** Whether a program is on PATH. */
function onPath(program, { env = process.env, exists = file => fs.existsSync(file) } = {}) {
  return String(env.PATH || '').split(path.delimiter).filter(Boolean).some(dir => exists(path.join(dir, program)));
}

/**
 * How to reach a refused socket: { socket, group, fixes: [{ kind, command, note }] }.
 * group: the user joins the socket's group (root-equivalent for Docker's engine).
 * podman: Podman is installed but its rootless socket is not running.
 */
function socketAccess(socket, {
  platform = process.platform,
  env = process.env,
  stat = file => fs.statSync(file),
  exists = file => fs.existsSync(file),
  readGroups,
} = {}) {
  const result = { socket, group: null, fixes: [] };
  if (platform !== 'linux' || !socket) return result;
  try {
    const info = stat(socket);
    result.group = info.gid === 0 ? null : groupName(info.gid, readGroups);
  } catch { /* the socket went away: no group to name */ }
  if (result.group) {
    result.fixes.push({
      kind: 'group',
      command: `sudo usermod -aG ${result.group} $USER`,
      note: 'then sign out and back in, so KUA starts with the new group; the docker group can act as root through the socket',
    });
  }
  const runtime = env.XDG_RUNTIME_DIR || (typeof process.getuid === 'function' ? `/run/user/${process.getuid()}` : null);
  const rootless = runtime ? path.join(runtime, 'podman', 'podman.sock') : null;
  if (rootless && socket !== rootless && !exists(rootless) && onPath('podman', { env, exists })) {
    result.fixes.push({
      kind: 'podman',
      command: 'systemctl --user enable --now podman.socket',
      note: "Podman's own containers, without root; KUA finds the socket by itself",
    });
  }
  return result;
}

/** The refusal of a socket, naming it and its group. */
function deniedMessage(socket, access) {
  const where = access?.group ? `${socket} (group ${access.group})` : socket;
  return `KUA may not open ${where}: this user needs access to it${access?.group ? ` (join the ${access.group} group)` : ''}, or use a rootless or Podman socket`;
}

module.exports = { deniedMessage, groupName, onPath, socketAccess };
