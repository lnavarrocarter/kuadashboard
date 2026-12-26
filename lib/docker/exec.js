'use strict';
/**
 * lib/docker/exec.js
 * A shell in a running container at KUA's terminal (#197), over /ws/docker-exec. The console
 * ticket (lib/consoleSessions.js) names the host and the container; the person opened it from the
 * KUA window. AI agents have no way to it: there is no MCP tool, and agents never get a ticket.
 *
 * Protocol (the same JSON envelope as the Kubernetes exec):
 *   client → server  { action: 'start' } | { action: 'stdin', data } | { action: 'stop' }
 *   server → client  { type: 'connected', container } | { type: 'out'|'err', data }
 *                    | { type: 'done', code } | { type: 'error', data }
 */

const MAX_STDIN = 64 * 1024;

/**
 * Splits Docker's multiplexed stream (no TTY): frames of an 8-byte header (stream type, 3 zero
 * bytes, big-endian length) and their payload. Returns a feed(chunk) that calls emit(stream, text).
 */
function createDemuxer(emit) {
  let pending = Buffer.alloc(0);
  return function feed(chunk) {
    pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
    while (pending.length >= 8) {
      const size = pending.readUInt32BE(4);
      if (pending.length < 8 + size) break;
      const type = pending[0];
      const payload = pending.subarray(8, 8 + size);
      pending = pending.subarray(8 + size);
      emit(type === 2 ? 'err' : 'out', payload.toString('utf8'));
    }
  };
}

/**
 * Serves one terminal: `open()` gives a Docker client of the ticket's host, `container` is the
 * container's id. `send(message)` writes to the browser. Returns the message and close handlers.
 */
function createDockerShell({ open, container, send }) {
  let client = null;
  let socket = null;
  let ended = false;

  function stop() {
    if (socket) { try { socket.end(); socket.destroy(); } catch { /* gone */ } socket = null; }
    if (client) { try { client.close(); } catch { /* gone */ } client = null; }
  }

  async function start() {
    stop();
    ended = false;
    try {
      client = await open();
      const inspected = await client.read('container', { id: container });
      if (!inspected?.State?.Running) throw new Error('The container is not running: start it first');
      const shell = await client.shell(inspected.Id || container);
      socket = shell.socket;
      const feed = createDemuxer((type, data) => send({ type, data }));
      if (shell.head?.length) feed(shell.head);
      socket.on('data', feed);
      socket.on('error', error => send({ type: 'error', data: error.message }));
      socket.on('close', async () => {
        if (ended) return;
        ended = true;
        let code = null;
        try { code = await shell.exitCode(); } catch { /* the host went away */ }
        send({ type: 'done', code });
        stop();
      });
      send({ type: 'connected', container: String(inspected.Name || container).replace(/^\//, '') });
    } catch (error) {
      send({ type: 'error', data: error.message });
      stop();
    }
  }

  function message(raw) {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    if (msg?.action === 'start') return start();
    if (msg?.action === 'stop') return stop();
    if (msg?.action === 'stdin' && typeof msg.data === 'string' && socket && !socket.destroyed) {
      socket.write(msg.data.slice(0, MAX_STDIN));
    }
  }

  return { message, close: stop };
}

module.exports = { createDemuxer, createDockerShell };
