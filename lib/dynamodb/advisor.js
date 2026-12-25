'use strict';
/**
 * lib/dynamodb/advisor.js
 * Deterministic findings for a DynamoDB connection (#550), with the same shape as the other
 * advisors ({ findings, passed, sources }). Level 1: only what the free control-plane calls say
 * (tables, indexes, capacity, backups, limits). Unused indexes and idle capacity need CloudWatch
 * metrics, which are billed: the advisor does not read them and says so in its sources.
 */

const { readHealth, readOverview } = require('./reads');

const MAX_ITEMS = 20;
const LIMIT_SHARE = 0.8;

function finding(id, severity, category, { params = {}, items = [], suggestions = [] } = {}) {
  return { id, severity, category, params, count: items.length, items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS, suggestions: suggestions.slice(0, MAX_ITEMS) };
}

const quote = value => `'${String(value).replace(/'/g, "'\\''")}'`;

async function readDynamoAdvisorFacts(session) {
  const overview = await readOverview(session);
  const health = await readHealth(session);
  return { overview, health };
}

function evaluateDynamoAdvisor({ facts, production = false }) {
  const findings = [];
  const passed = [];
  const sources = [{ id: 'metrics', reason: 'not_read' }];
  const check = (id, result) => (result ? findings.push(result) : passed.push(id));
  const { overview, health } = facts;
  const region = overview.server?.region || '';
  const tables = (overview.tables?.items || []).filter(table => table.available !== false);
  const hidden = (overview.tables?.items || []).filter(table => table.available === false);
  if (hidden.length) sources.push({ id: 'tables', reason: hidden.some(table => table.reason === 'forbidden') ? 'forbidden' : 'failed', count: hidden.length });

  // ── Protection ──────────────────────────────────────────────────────────────
  // Without point-in-time recovery a bad write or delete can only be undone from an on-demand backup.
  // Checked only when DynamoDB answered for some table: DynamoDB Local and a profile without
  // DescribeContinuousBackups leave it unknown, which is not a pass.
  const noPitr = tables.filter(table => table.pitr?.available && !table.pitr.enabled);
  if (tables.some(table => table.pitr?.available)) check('dynamo_pitr_off', noPitr.length ? finding('dynamo_pitr_off', production ? 'high' : 'medium', 'availability', {
    items: noPitr.map(table => ({ table: table.name, items: table.items, sizeBytes: table.sizeBytes })),
    suggestions: noPitr.map(table => `aws dynamodb update-continuous-backups --region ${region} --table-name ${quote(table.name)} --point-in-time-recovery-specification PointInTimeRecoveryEnabled=true`),
  }) : null);
  if (tables.some(table => table.pitr && !table.pitr.available)) sources.push({ id: 'backups', reason: tables.find(table => table.pitr && !table.pitr.available).pitr.reason });

  // In production a table can be deleted by one call unless deletion protection is on.
  if (production) {
    const unprotected = tables.filter(table => !table.deletionProtection);
    check('dynamo_deletion_protection_off', unprotected.length ? finding('dynamo_deletion_protection_off', 'medium', 'availability', {
      items: unprotected.map(table => ({ table: table.name })),
      suggestions: unprotected.map(table => `aws dynamodb update-table --region ${region} --table-name ${quote(table.name)} --deletion-protection-enabled`),
    }) : null);
  }

  // ── State ───────────────────────────────────────────────────────────────────
  const notActive = [
    ...tables.filter(table => table.status && table.status !== 'ACTIVE').map(table => ({ table: table.name, index: null, status: table.status })),
    ...tables.flatMap(table => table.globalIndexes.filter(index => index.status && index.status !== 'ACTIVE').map(index => ({ table: table.name, index: index.name, status: index.status }))),
  ];
  check('dynamo_not_active', notActive.length ? finding('dynamo_not_active', 'medium', 'availability', { items: notActive }) : null);

  // ── Capacity ────────────────────────────────────────────────────────────────
  // Provisioned capacity near the account's limit in the region: the next table or scale-up fails.
  const limits = health.limits || {};
  if (limits.available && limits.accountRead && limits.accountWrite) {
    const provisioned = tables.filter(table => table.capacity.mode === 'provisioned');
    const sum = kind => provisioned.reduce((total, table) => total + (table.capacity[kind] || 0) + table.globalIndexes.reduce((more, index) => more + (index.capacity?.[kind] || 0), 0), 0);
    const near = [
      { kind: 'read', provisioned: sum('read'), limit: limits.accountRead },
      { kind: 'write', provisioned: sum('write'), limit: limits.accountWrite },
    ].filter(item => item.provisioned / item.limit >= LIMIT_SHARE);
    check('dynamo_capacity_near_limit', near.length ? finding('dynamo_capacity_near_limit', 'medium', 'configuration', {
      params: { share: Math.round(Math.max(...near.map(item => item.provisioned / item.limit)) * 100) },
      items: near,
    }) : null);
  } else if (!limits.available) sources.push({ id: 'limits', reason: limits.reason || 'failed' });

  // A global index that copies every attribute (projection ALL) doubles the table's storage and
  // the cost of each write to it; a narrower projection often serves the same queries.
  const projectAll = tables.flatMap(table => table.globalIndexes.filter(index => index.projection === 'ALL' && (table.sizeBytes || 0) >= 1024 ** 3)
    .map(index => ({ table: table.name, index: index.name, sizeBytes: index.sizeBytes })));
  check('dynamo_gsi_projection_all', projectAll.length ? finding('dynamo_gsi_projection_all', 'low', 'indexes', { items: projectAll }) : null);

  const rank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
  return { findings, passed, sources, server: overview.server, uptimeSeconds: 0 };
}

module.exports = { evaluateDynamoAdvisor, readDynamoAdvisorFacts };
