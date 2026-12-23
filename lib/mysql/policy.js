'use strict';
/**
 * lib/mysql/policy.js
 * What an AI agent may do with one MySQL connection (#535). The level is a key of the profile
 * (MYSQL_AI_LEVEL), so it lives with the connection on this computer and nowhere else.
 *
 *   0 off        nothing
 *   1 structure  schemas, tables, columns, indexes, foreign keys, sizes, processes and slow query
 *                digests, never values
 *   2 read       also EXPLAIN, and SELECT with limits and masked columns (#533). EXPLAIN is here and
 *                not at level 1: a plan can be used to infer values one bit at a time.
 *   3 request    also propose writes that a person approves in KUA (#534)
 *
 * People in the KUA interface read the structure whatever the level: the level is only for agents.
 * A connection without a level is off.
 */

const LEVELS = Object.freeze([
  Object.freeze({ level: 0, id: 'off' }),
  Object.freeze({ level: 1, id: 'structure' }),
  Object.freeze({ level: 2, id: 'read' }),
  Object.freeze({ level: 3, id: 'request-writes' }),
]);

const DEFAULT_LEVEL = 0;

function normalizeLevel(value) {
  const level = Number(value);
  return Number.isInteger(level) && level >= 0 && level <= 3 ? level : DEFAULT_LEVEL;
}

/** The policy of a connection from its profile keys; production comes from MYSQL_ENVIRONMENT. */
function connectionPolicy(keys = {}) {
  const level = normalizeLevel(keys.MYSQL_AI_LEVEL);
  return {
    level,
    id: LEVELS[level].id,
    production: String(keys.MYSQL_ENVIRONMENT || '').toLowerCase() === 'production',
    // Writes are approved only in the KUA interface, never by an agent (#535 decisions).
    writeApproval: 'kua-ui',
  };
}

/** Throws a `policy` error naming the level an agent needs, if this connection does not allow it. */
function requireLevel(policy, needed) {
  if (policy.level >= needed) return;
  throw Object.assign(new Error(`This MySQL connection allows agents level ${policy.level} (${policy.id}); this needs level ${needed} (${LEVELS[needed].id})`), {
    kind: 'policy', needed, level: policy.level,
  });
}

module.exports = { DEFAULT_LEVEL, LEVELS, connectionPolicy, normalizeLevel, requireLevel };
