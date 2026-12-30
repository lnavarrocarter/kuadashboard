'use strict';
/**
 * lib/mysql/serverSettings.js
 * The server settings KUA may change with SET PERSIST after a person approves it (#541, stage 3):
 * those the advisor suggests, each within a range that cannot turn the server's protections off.
 * SET PERSIST exists in MySQL 8.0 and later; MariaDB and older servers keep settings in their
 * configuration file, so there the advisor only shows the value.
 */

const MIB = 1024 * 1024;
const SWITCH = { values: ['ON', 'OFF'] };
const SETTINGS = {
  max_connections: { min: 50, max: 100000 },
  innodb_buffer_pool_size: { min: 128 * MIB, max: 2 ** 44 },
  slow_query_log: SWITCH,
  long_query_time: { min: 0, max: 3600, decimals: true },
  tmp_table_size: { min: MIB, max: 4096 * MIB },
  max_heap_table_size: { min: MIB, max: 4096 * MIB },
  // Durability: a request may only make it stricter; an undo may put back what was there.
  innodb_flush_log_at_trx_commit: { values: ['1'], undoValues: ['0', '1', '2'] },
  sync_binlog: { values: ['1'], undo: { min: 0, max: 2 ** 32 - 1 } },
};
const STATEMENT = /^SET\s+PERSIST\s+([a-z_]+)\s*=\s*(ON|OFF|\d+(?:\.\d+)?)$/i;

const refuse = message => Object.assign(new Error(message), { kind: 'invalid_query' });

/** { variable, value } of a SET PERSIST statement KUA may run; throws invalid_query otherwise. */
function parseSetPersist(sql, { undo = false } = {}) {
  const match = STATEMENT.exec(sql);
  if (!match) throw refuse('Write one server setting as SET PERSIST name = value, with a number, ON or OFF. Other SET statements are for a person to run');
  const variable = match[1].toLowerCase();
  const value = match[2].toUpperCase();
  if (!Object.hasOwn(SETTINGS, variable)) throw refuse(`KUA changes only these server settings: ${Object.keys(SETTINGS).join(', ')}. A person changes any other`);
  const rule = SETTINGS[variable];
  const values = (undo && rule.undoValues) || (undo && rule.undo ? null : rule.values);
  if (values) {
    if (!values.includes(value)) throw refuse(`${variable} takes ${values.join(' or ')} here`);
    return { variable, value };
  }
  const range = (undo && rule.undo) || rule;
  const number = Number(value);
  // An undo puts back the value the server had, whatever it was.
  if (!Number.isFinite(number) || (!range.decimals && !Number.isInteger(number)) || (!undo && (number < range.min || number > range.max))) {
    throw refuse(`${variable} takes a ${range.decimals ? '' : 'whole '}number from ${range.min} to ${range.max}`);
  }
  return { variable, value };
}

/** True when the server has SET PERSIST: MySQL 8.0 and later. */
const canPersist = server => server?.engine === 'mysql' && Number.parseInt(server.version, 10) >= 8;

/** The statement the advisor shows for a setting: SET GLOBAL (lost on restart) without SET PERSIST. */
const settingStatement = (server, variable, value) => `SET ${canPersist(server) ? 'PERSIST' : 'GLOBAL'} ${variable} = ${value}`;

const sameValue = (a, b) => {
  const text = value => String(value ?? '').toUpperCase();
  return text(a) === text(b) || (text(a) !== '' && text(b) !== '' && Number(a) === Number(b));
};

async function readSetting(query, variable) {
  const [row] = await query('SHOW GLOBAL VARIABLES WHERE Variable_name = ?', [variable]);
  return row ? String(row.Value) : null;
}

/** The setting now, or why this server or value does not take the change. */
async function inspectSetting(query, server, { variable, value }, { undo = false } = {}) {
  if (!canPersist(server)) throw refuse('This server has no SET PERSIST (it needs MySQL 8.0 or later): change the setting in its configuration file');
  const before = await readSetting(query, variable);
  if (before === null) throw refuse(`This server has no setting ${variable}`);
  if (sameValue(before, value)) throw refuse(`${variable} is already ${before}`);
  // Too large a buffer pool can take the server's memory: at most double per change, and one 128 MiB chunk of rounding.
  if (!undo && variable === 'innodb_buffer_pool_size' && Number(value) > 2 * Number(before) + 128 * MIB) {
    throw refuse(`innodb_buffer_pool_size is ${before} now: KUA at most doubles it in one change`);
  }
  return { variable, before, value };
}

module.exports = { canPersist, inspectSetting, parseSetPersist, readSetting, sameValue, settingStatement };
