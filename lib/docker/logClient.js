'use strict';
/**
 * lib/docker/logClient.js
 * Docker container logs behind the FilterLogEvents interface (#197), so the shared log cache, its
 * sync and backfill, background scans, intelligence, anomalies, local ML, recommendations, agent
 * briefs and MCP work for Docker as they do for CloudWatch and Kubernetes.
 *
 *   profile  "docker:<host profile id>"
 *   region   "containers"
 *   group    the container's name: Compose recreates a service's container with the same name, so
 *            its history continues across deploys
 *
 * send(FilterLogEvents) reads the container's stdout and stderr with timestamps between startTime
 * and endTime, one window of WINDOW_MS per page (nextToken), oldest first. A window the client's
 * body limit cannot hold is split in halves. Docker's framing and terminal colours are taken out
 * (lib/docker/client.js parseLogs), so signatures group the message, not the runtime's wrapping.
 * Each line gets a stable event id, so a line read again in a later sync or scan is stored once.
 *
 * What the engine keeps is the limit: logs of removed containers, and lines rotated out by the
 * json-file or local driver's size options, are gone; a driver that keeps nothing locally (syslog,
 * fluentd without dual logging) answers an error, reported as such.
 */

const crypto = require('node:crypto');
const { parseLogs } = require('./client');

const PROFILE_PREFIX = 'docker:';
const REGION = 'containers';
const WINDOW_MS = 6 * 60 * 60 * 1000;
const MIN_WINDOW_MS = 60 * 1000;
const NAME = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;

const isContainerGroup = group => NAME.test(String(group || ''));
const notFound = message => Object.assign(new Error(message), { name: 'ResourceNotFoundException' });
const tooBig = error => /more than KUA reads/.test(String(error?.message || ''));

/** Lines of one window → events in [from, to), ids stable across reads. */
function eventsOf(lines, container, { from = -Infinity, to = Infinity } = {}) {
  const events = [];
  const seen = new Map();
  for (const line of lines) {
    const timestamp = line.at ? Date.parse(line.at) : NaN;
    if (!Number.isFinite(timestamp) || timestamp < from || timestamp >= to) continue;
    const key = `${line.at}\u0000${line.stream}\u0000${line.text}`;
    const occurrence = (seen.get(key) || 0) + 1;
    seen.set(key, occurrence);
    const eventId = crypto.createHash('sha1').update(`${container}\u0000${key}\u0000${occurrence}`).digest('hex').slice(0, 32);
    events.push({ eventId, timestamp, message: line.text, logStreamName: `${container}/${line.stream}` });
  }
  return events;
}

/**
 * FilterLogEvents-compatible client for one Docker host.
 * @param open  async () => a Docker client of the host (lib/docker/client.js createDockerClient)
 */
function createDockerLogClient(open, { now = () => Date.now(), windowMs = WINDOW_MS } = {}) {
  async function readWindow(read, container, from, to) {
    try {
      const raw = await read('logsRange', { id: container.id, since: Math.floor(from / 1000), until: Math.ceil(to / 1000) });
      return eventsOf(parseLogs(raw.body, { tty: container.tty, maxLines: Infinity }), container.name, { from, to });
    } catch (error) {
      if (!tooBig(error) || to - from <= MIN_WINDOW_MS) throw error;
      const middle = from + Math.floor((to - from) / 2);
      return [...await readWindow(read, container, from, middle), ...await readWindow(read, container, middle, to)];
    }
  }

  async function send(command) {
    const input = command?.input || command || {};
    const name = String(input.logGroupName || '');
    if (!isContainerGroup(name)) throw notFound(`Not a Docker container: ${name}`);
    const startTime = Number(input.startTime) || now() - 3600000;
    const endTime = Number(input.endTime) || now() + 1;
    const from = Number(input.nextToken) || startTime;
    if (from >= endTime) return { events: [] };
    const to = Math.min(endTime, from + windowMs);
    const client = await open();
    const events = await client.session(async read => {
      let detail;
      try { detail = await read('container', { id: name }); } catch (error) {
        if (error.kind === 'not_found') throw notFound(`Container ${name} is not on this host any more`);
        throw error;
      }
      return readWindow(read, { id: detail.Id, name, tty: Boolean(detail.Config?.Tty) }, from, to);
    });
    return { events, nextToken: to < endTime ? String(to) : undefined };
  }

  return { send };
}

module.exports = { PROFILE_PREFIX, REGION, WINDOW_MS, createDockerLogClient, eventsOf, isContainerGroup };
