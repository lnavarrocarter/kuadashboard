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

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
const oneLine = text => String(text || '').replace(UNSAFE_TEXT_ALL, '').replace(/\s+/g, ' ').trim();

function approvalDialog(plan) {
  const rows = plan.kind === 'ddl' ? 'not counted (DDL)' : String(plan.expectedRows ?? 'unknown');
  const requester = plan.requestedBy === 'mcp' ? 'an AI agent (MCP)' : 'a program using the KUA API';
  const reason = oneLine(plan.reason).slice(0, 200);
  const extra = [
    ...(plan.cascades?.length ? [`Foreign keys also change: ${plan.cascades.map(cascade => cascade.table).join(', ')} (not counted).`] : []),
    ...(plan.triggers?.length ? [`Triggers run: ${plan.triggers.map(trigger => trigger.name).join(', ')} (not rehearsed).`] : []),
    ...(plan.kind === 'ddl' ? ['DDL commits at once and cannot be rolled back. Back up the table first.'] : []),
  ];
  const detail = [
    `Environment: ${plan.environment === 'production' ? 'PRODUCTION' : 'not production'}`,
    `Rows it may change: ${rows}${plan.kind === 'ddl' ? '' : ' (KUA rolls it back if the rows differ from the rehearsal)'}`,
    `Risk: ${plan.risk?.level || 'unknown'}`,
    ...extra,
    '',
    'Statement, exactly as it runs:',
    plan.sql,
    '',
    `Requested by ${requester}.${reason ? ` Its reason, not checked by KUA: "${reason}"` : ''}`,
  ];
  return {
    type: 'warning',
    title: 'Apply a MySQL change',
    message: `Apply this ${(plan.ddl || plan.kind).toUpperCase()} to ${oneLine(plan.table.schema)}.${oneLine(plan.table.name)}?`,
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
  if (typeof plan.sql !== 'string' || plan.sql.length > MAX_SHOWN_SQL || UNSAFE_TEXT.test(plan.sql.replace(/[\t\n\r]/g, ' '))) {
    return { error: 'This change cannot be shown whole: reject it', code: 'invalid' };
  }
  const { response } = await showMessageBox(window, approvalDialog(plan));
  if (response !== 1) return { cancelled: true };
  return askBackend('mysql:apply-change', planId, { sqlHash: sha256(plan.sql) });
}

module.exports = { approveMysqlChange, approvalDialog };
