'use strict';
/**
 * lib/redis/workload.js
 * One workload sample of a Redis or Valkey server (#603), in the shape the MySQL workload store
 * keeps (lib/mysql/workload.js): cumulative counters of INFO stats, gauges (clients, memory, keys,
 * uptime) and, as "digests", INFO commandstats per command: its calls and time. summarizeWorkload
 * turns them into deltas over a window; CONFIG RESETSTAT counts as a reset, as a restart does.
 *
 * Only command names and numbers are kept: never a key name or a value. In Redis Cluster every
 * master is read and the numbers are added up; uptime is the youngest master's, so a master that
 * restarted shows as a restart.
 */

const { parseInfo } = require('./reads');

const MAX_COMMANDS = 200;

// Summed between samples. "questions" counts commands, for the rate the advisor view draws.
const REDIS_COUNTERS = [
  'questions', 'keyspace_hits', 'keyspace_misses', 'evicted_keys', 'expired_keys', 'total_connections_received',
  'rejected_connections', 'total_net_input_bytes', 'total_net_output_bytes',
];
const FROM_INFO = {
  questions: 'total_commands_processed', keyspace_hits: 'keyspace_hits', keyspace_misses: 'keyspace_misses', evicted_keys: 'evicted_keys',
  expired_keys: 'expired_keys', total_connections_received: 'total_connections_received', rejected_connections: 'rejected_connections',
  total_net_input_bytes: 'total_net_input_bytes', total_net_output_bytes: 'total_net_output_bytes',
};

const num = value => (value == null || value === '' || Number.isNaN(Number(value)) ? null : Number(value));

/** The numbers of one server's INFO: status (counters and gauges) and commands. */
function sampleOfInfo(info) {
  const stats = info.stats || {};
  const status = {};
  for (const [name, field] of Object.entries(FROM_INFO)) status[name] = num(stats[field]);
  status.uptime = num(info.server?.uptime_in_seconds);
  status.threads_connected = num(info.clients?.connected_clients);
  // Clients waiting on a blocking command (BLPOP, XREAD…): the closest to "running".
  status.threads_running = num(info.clients?.blocked_clients);
  status.used_memory = num(info.memory?.used_memory);
  status.maxmemory = num(info.memory?.maxmemory);
  status.keys = Object.values(info.keyspace || {}).reduce((sum, db) => sum + (num(db?.keys) || 0), 0);
  const commands = Object.entries(info.commandstats || {})
    .filter(([name, value]) => name.startsWith('cmdstat_') && value && typeof value === 'object')
    .map(([name, value]) => ({ command: name.slice('cmdstat_'.length).toUpperCase().replace(/\|/g, ' '), calls: num(value.calls) || 0, usec: num(value.usec) || 0 }));
  return { status, commands, version: info.server?.valkey_version || info.server?.redis_version || null, valkey: Boolean(info.server?.valkey_version) };
}

/** Several masters as one server: counters and gauges added up, uptime the smallest. */
function addUp(samples) {
  const status = {};
  for (const name of [...REDIS_COUNTERS, 'threads_connected', 'threads_running', 'used_memory', 'maxmemory', 'keys']) {
    const values = samples.map(sample => sample.status[name]).filter(value => value != null);
    status[name] = values.length ? values.reduce((sum, value) => sum + value, 0) : null;
  }
  const uptimes = samples.map(sample => sample.status.uptime).filter(value => value != null);
  status.uptime = uptimes.length ? Math.min(...uptimes) : null;
  const commands = new Map();
  for (const sample of samples) {
    for (const item of sample.commands) {
      const total = commands.get(item.command) || { command: item.command, calls: 0, usec: 0 };
      total.calls += item.calls;
      total.usec += item.usec;
      commands.set(item.command, total);
    }
  }
  return { status, commands: [...commands.values()], version: samples[0]?.version || null, valkey: samples[0]?.valkey || false };
}

async function readInfo(session) {
  return session(async call => parseInfo(await call('INFO', 'everything').catch(() => call('INFO'))));
}

/** One sample, read with the connection's level-1 session (only INFO). */
async function readRedisWorkloadSample(session) {
  let sample;
  let masters = null;
  if (session.cluster) {
    const nodes = await session.cluster.topology();
    const infos = [];
    for (const node of nodes.slice(0, 64)) infos.push(await readInfo(fn => session.cluster.nodeSession(node, fn)));
    sample = addUp(infos.map(sampleOfInfo));
    masters = nodes.length;
  } else {
    sample = sampleOfInfo(await readInfo(session));
  }
  const digests = sample.commands
    .filter(item => item.calls > 0)
    .sort((a, b) => b.usec - a.usec)
    .slice(0, MAX_COMMANDS)
    // The command is its own "statement": the same shape as a MySQL digest, no key or value.
    .map(item => ({ digest: item.command, schema: null, text: item.command, calls: item.calls, totalPs: item.usec * 1e6, rowsExamined: 0, rowsSent: 0, noIndex: 0, tmpDisk: 0 }));
  return {
    server: { engine: sample.valkey ? 'valkey' : 'redis', version: sample.version, ...(masters ? { masters } : {}) },
    status: sample.status,
    variables: {},
    digests,
    digestsReason: digests.length ? null : 'not_supported',
    tables: [],
  };
}

module.exports = { MAX_COMMANDS, REDIS_COUNTERS, addUp, readRedisWorkloadSample, sampleOfInfo };
