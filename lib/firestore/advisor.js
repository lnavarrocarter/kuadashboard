'use strict';
/**
 * lib/firestore/advisor.js
 * Deterministic findings for a Firestore connection (#550), with the same shape as the other
 * advisors ({ findings, passed, sources }). Level 1: what the database's settings, its composite
 * indexes and TTL policies say. Usage, query costs and unused indexes need Cloud Monitoring or
 * Query Insights, which KUA does not read at level 1: the sources say so.
 */

const { readOverview } = require('./reads');

const MAX_ITEMS = 20;
// Google's limit of composite indexes per database: 1,000 with billing on, 200 without (quotas).
const INDEX_LIMIT = 1000;
const INDEX_LIMIT_FREE = 200;

function finding(id, severity, category, { params = {}, items = [], suggestions = [] } = {}) {
  return { id, severity, category, params, count: items.length, items: items.slice(0, MAX_ITEMS), truncated: items.length > MAX_ITEMS, suggestions: suggestions.slice(0, MAX_ITEMS) };
}

const quote = value => `'${String(value).replace(/'/g, "'\\''")}'`;

async function readFirestoreAdvisorFacts(session) {
  return { overview: await readOverview(session) };
}

function evaluateFirestoreAdvisor({ facts, production = false }) {
  const findings = [];
  const passed = [];
  const sources = [{ id: 'usage', reason: 'not_read_monitoring' }];
  const check = (id, result) => (result ? findings.push(result) : passed.push(id));
  const { overview } = facts;
  const { database, indexes, ttl } = overview;
  const project = overview.server?.project || '';
  const dbFlag = `--database=${quote(overview.server?.database || '(default)')} --project=${quote(project)}`;

  // ── Protection ──────────────────────────────────────────────────────────────
  if (database?.available) {
    // Without point-in-time recovery a bad write can only be undone from a scheduled backup.
    check('firestore_no_pitr', !database.pitr ? finding('firestore_no_pitr', production ? 'medium' : 'low', 'availability', {
      params: { database: database.id },
      suggestions: [`gcloud firestore databases update ${dbFlag} --enable-pitr`],
    }) : null);
    check('firestore_no_delete_protection', production && !database.deleteProtection ? finding('firestore_no_delete_protection', 'medium', 'availability', {
      params: { database: database.id },
      suggestions: [`gcloud firestore databases update ${dbFlag} --delete-protection`],
    }) : null);
  } else sources.push({ id: 'database', reason: database?.reason || 'failed' });

  // ── Indexes ─────────────────────────────────────────────────────────────────
  if (indexes?.available) {
    const broken = indexes.items.filter(index => index.state === 'needs_repair');
    check('firestore_index_needs_repair', broken.length ? finding('firestore_index_needs_repair', 'high', 'indexes', {
      items: broken.map(index => ({ collection: index.group, index: index.id, fields: index.fields.map(field => `${field.field} ${field.kind}`) })),
    }) : null);
    const building = indexes.items.filter(index => index.state === 'creating');
    check('firestore_index_building', building.length ? finding('firestore_index_building', 'low', 'indexes', {
      items: building.map(index => ({ collection: index.group, index: index.id, fields: index.fields.map(field => `${field.field} ${field.kind}`) })),
    }) : null);
    // An index whose fields are the first fields of another one of the same group and scope.
    const redundant = [];
    for (const index of indexes.items) {
      const wider = indexes.items.find(other => other !== index && other.group === index.group && other.scope === index.scope && other.fields.length > index.fields.length
        && index.fields.every((field, i) => other.fields[i]?.field === field.field && other.fields[i]?.kind === field.kind));
      if (wider) redundant.push({ collection: index.group, index: index.id, coveredBy: wider.id });
    }
    check('firestore_redundant_index', redundant.length ? finding('firestore_redundant_index', 'low', 'indexes', {
      items: redundant,
      suggestions: redundant.map(item => `gcloud firestore indexes composite delete ${quote(item.index)} ${dbFlag}`),
    }) : null);
    // KUA cannot see whether billing is on: past 80% of the free limit it says both limits.
    const count = indexes.items.length;
    const limit = count >= INDEX_LIMIT_FREE ? INDEX_LIMIT : INDEX_LIMIT_FREE;
    check('firestore_index_limit', count >= limit * 0.8 ? finding('firestore_index_limit', count >= INDEX_LIMIT * 0.95 ? 'high' : count >= INDEX_LIMIT * 0.8 ? 'medium' : 'low', 'indexes', {
      params: { count, limit, freeLimit: INDEX_LIMIT_FREE, billedLimit: INDEX_LIMIT },
    }) : null);
  } else sources.push({ id: 'indexes', reason: indexes?.reason || 'failed' });

  if (ttl?.available) {
    const broken = ttl.items.filter(item => item.state === 'needs_repair');
    check('firestore_ttl_needs_repair', broken.length ? finding('firestore_ttl_needs_repair', 'medium', 'configuration', {
      items: broken.map(item => ({ collection: item.group, field: item.field })),
    }) : null);
  } else sources.push({ id: 'ttl', reason: ttl?.reason || 'failed' });

  const rank = { high: 0, medium: 1, low: 2 };
  findings.sort((a, b) => rank[a.severity] - rank[b.severity] || a.id.localeCompare(b.id));
  return { findings, passed, sources, server: overview.server, cost: overview.cost || null };
}

module.exports = { INDEX_LIMIT, INDEX_LIMIT_FREE, evaluateFirestoreAdvisor, readFirestoreAdvisorFacts };
