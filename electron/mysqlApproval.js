'use strict';
// Approving a MySQL change (#534): the only path that applies one. The renderer asks through the
// preload; this checks the sender, shows a native confirmation that page content cannot draw or
// click, and only then asks the KUA server (over the fork IPC channel, not HTTP) to apply it,
// with the hash of the SQL the person saw: the server applies that statement or nothing.

const crypto = require('crypto');

const PLAN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// Control, zero-width and direction characters: they hide or reorder what a person reads.
const UNSAFE_CHARS = '[\\u0000-\\u0008\\u000B-\\u001F\\u007F-\\u009F\\u00AD\\u061C\\u115F\\u1160\\u180E\\u200B-\\u200F\\u202A-\\u202E\\u2060-\\u206F\\u3164\\uFE00-\\uFE0F\\uFEFF\\uFFA0\\uFFF9-\\uFFFB]';
const UNSAFE_TEXT = new RegExp(UNSAFE_CHARS);
const UNSAFE_TEXT_ALL = new RegExp(UNSAFE_CHARS, 'g');
// writeStatement.js refuses longer statements, so the dialog always shows all of it.
const MAX_SHOWN_SQL = 4000;
// The undo of a change (#539) is written by KUA from the rows it kept, and may be long: the dialog
// shows its start; KUA → MySQL → Requests shows all of it.
const MAX_SHOWN_UNDO = 1500;

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const oneLine = text => String(text || '').replace(UNSAFE_TEXT_ALL, '').replace(/\s+/g, ' ').trim();

function approvalDialog(plan) {
  const rows = plan.kind === 'ddl' ? 'not counted (DDL)' : String(plan.expectedRows ?? 'unknown');
  const requester = plan.revertOf ? 'you, in KUA' : plan.requestedBy === 'mcp' ? 'an AI agent (MCP)' : 'a program using the KUA API';
  const undo = Boolean(plan.revertOf);
  const shownSql = undo && plan.sql.length > MAX_SHOWN_UNDO
    ? `${plan.sql.slice(0, MAX_SHOWN_UNDO).replace(UNSAFE_TEXT_ALL, '?')}
… (${plan.sql.length - MAX_SHOWN_UNDO} more characters: see all of it in KUA → MySQL → Requests)`
    : undo ? plan.sql.replace(UNSAFE_TEXT_ALL, '?') : plan.sql;
  const reason = oneLine(plan.reason).slice(0, 200);
  // Redis and Valkey (#547): one key, checked unchanged when applied; no rehearsal to roll back.
  const redis = plan.engine === 'redis';
  const extra = [
    ...(plan.cascades?.length ? [`Foreign keys also change: ${plan.cascades.map(cascade => cascade.table).join(', ')} (not counted).`] : []),
    ...(plan.triggers?.length ? [`Triggers run: ${plan.triggers.map(trigger => trigger.name).join(', ')} (not rehearsed).`] : []),
    ...(plan.kind === 'ddl' ? ['DDL commits at once and cannot be rolled back. Back up the table first.'] : []),
    ...(plan.ddlImpact ? [`Online DDL (estimate): ${String(plan.ddlImpact.algorithm).toUpperCase()}, lock ${plan.ddlImpact.lock}${plan.ddlImpact.rebuild ? ', rebuilds the table' : ''}.`] : []),
    ...(undo && !redis ? [`This undoes change ${plan.revertOf}: KUA wrote it from the rows as they were before that change. It writes those values back over anything written to the rows since.`] : []),
    ...(undo && redis ? [`This undoes change ${plan.revertOf}: KUA puts the key back as it was before that change, and aborts if the key was written since.`] : []),
    ...(redis && plan.notes?.includes('redis_set_drops_ttl') ? ['SET without EX removes the TTL the key has now.'] : []),
    ...(undo && plan.warnings?.includes('changed_since') ? ['WARNING: these rows changed after that change. Undoing it overwrites those later edits.'] : []),
    ...(undo && plan.warnings?.includes('changed_since_unknown') ? ['KUA could not check whether these rows changed after that change.'] : []),
  ];
  const detail = [
    `Environment: ${plan.environment === 'production' ? 'PRODUCTION' : 'not production'}`,
    redis
      ? 'Keys it changes: 1 (KUA writes nothing if the key changed since the request)'
      : `Rows it may change: ${rows}${plan.kind === 'ddl' ? '' : ' (KUA rolls it back if the rows differ from the rehearsal)'}`,
    `Risk: ${plan.risk?.level || 'unknown'}`,
    ...extra,
    '',
    undo ? 'Statement KUA wrote:' : 'Statement, exactly as it runs:',
    shownSql,
    '',
    `Requested by ${requester}.${reason && !undo ? ` Its reason, not checked by KUA: "${reason}"` : ''}`,
  ];
  return {
    type: 'warning',
    title: `${undo ? 'Undo' : 'Apply'} a ${redis ? 'Redis' : 'MySQL'} change`,
    message: `${undo ? 'Undo with' : 'Apply'} this ${(plan.ddl || plan.kind).toUpperCase()} ${undo ? 'on' : 'to'} ${oneLine(plan.table.schema)}.${oneLine(plan.table.name)}?`,
    detail: detail.join('\n'),
    buttons: ['Cancel', 'Apply change'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

/**
 * `window` is the KUA window and `backendUrl` the KUA server it shows; `askBackend(type, planId,
 * extra)` talks to the forked server; `showMessageBox(window, options)` is Electron's dialog.
 */
async function approveMysqlChange({ sender, senderUrl, backendUrl, window, planId, askBackend, showMessageBox }) {
  if (!window || sender !== window.webContents) return { error: 'Not allowed', code: 'forbidden' };
  let sameOrigin = false;
  try { sameOrigin = new URL(senderUrl).origin === new URL(backendUrl).origin; } catch { /* not a URL */ }
  if (!sameOrigin) return { error: 'Not allowed', code: 'forbidden' };
  if (typeof planId !== 'string' || !PLAN_ID.test(planId)) return { error: 'Invalid change', code: 'invalid' };
  const found = await askBackend('mysql:get-change', planId);
  if (found.error) return found;
  const plan = found.plan;
  if (plan.status !== 'pending') return { plan };
  // An agent's statement is shown whole and in plain text, or not at all. KUA's own undo may hold
  // any value of the table: its start is shown, with unsafe characters replaced.
  if (typeof plan.sql !== 'string' || (!plan.revertOf && (plan.sql.length > MAX_SHOWN_SQL || UNSAFE_TEXT.test(plan.sql.replace(/[\t\n\r]/g, ' '))))) {
    return { error: 'This change cannot be shown whole: reject it', code: 'invalid' };
  }
  const { response } = await showMessageBox(window, approvalDialog(plan));
  if (response !== 1) return { cancelled: true };
  return askBackend('mysql:apply-change', planId, { sqlHash: sha256(plan.sql) });
}

module.exports = { approveMysqlChange, approvalDialog };
