'use strict';

// Observed dependency map (#379). Pure functions: the routes read traces and
// graphs, store rows and decisions; this module turns projected traces into
// relationships between Architecture nodes and explains each one.
//
// Evidence is never rewritten by a decision: a row counts what traces showed,
// a decision (confirmed, dismissed, corrected) lives apart and only changes how
// the row is presented. An inference is never shown as an observed span.

const crypto = require('node:crypto');

const DAY_MS = 24 * 60 * 60 * 1000;
const STALE_AFTER_MS = 7 * DAY_MS;    // no trace for a week: stale
const EXPIRE_AFTER_MS = 30 * DAY_MS;  // no trace for a month: removed
const MAX_SAMPLES = 5;
const OBSERVED_CONFIDENCE = 0.7;
const RELATION_TYPES = ['calls', 'queries', 'sends_async'];
const CONFIRMED_EDGE_STATES = new Set(['automatic', 'manual', 'confirmed']);

function dependencyKey(projectId, sourceNodeId, targetNodeId, relationType) {
  return crypto.createHash('sha256').update([projectId, sourceNodeId, targetNodeId, relationType].join('\u0000')).digest('hex').slice(0, 32);
}

const isError = span => Number(span?.statusCode) === 2;
const time = value => (typeof value === 'number' ? value : Date.parse(value));

/**
 * Relationships one projected trace proves. Only hops whose two ends map to
 * one Architecture node each count; partial and ambiguous hops stay gaps.
 *   - parent CLIENT/PRODUCER span -> child SERVER/CONSUMER span on another
 *     node: `calls`, or `sends_async` across a producer/consumer pair, also
 *     when Architecture does not declare a path between them (a discovery);
 *   - a database client span whose server.address matches one node: `queries`
 *     (only the client side is observed).
 */
function observationsFromProjection(projection, projectId) {
  const spans = new Map(projection.spans.map(span => [span.spanId, span]));
  const nodeOf = span => (span?.architecture?.status === 'matched' ? span.architecture.node : null);
  const out = [];
  for (const segment of projection.segments) {
    const from = spans.get(segment.fromSpanId);
    const to = spans.get(segment.toSpanId);
    const source = nodeOf(from);
    const target = nodeOf(to);
    if (!source || !target || source.id === target.id) continue;
    // Both ends are known: the spans prove the relationship even when Architecture
    // has no (or several) declared paths between them. That is a discovery, not a gap.
    if (segment.status === 'unknown' && !['architecture_path_missing', 'architecture_path_ambiguous'].includes(segment.reason)) continue;
    const async = Number(from.kind) === 4 || Number(to.kind) === 5 || segment.observedRelationship === 'span_link';
    const relationType = async ? 'sends_async' : 'calls';
    out.push({
      key: dependencyKey(projectId, source.id, target.id, relationType), projectId,
      sourceNodeId: source.id, targetNodeId: target.id, relationType,
      evidence: segment.observedRelationship === 'span_link' ? 'span_link' : 'span_pair',
      viaNodeIds: (segment.inventoryNodes || []).map(node => node.id),
      firstSeen: time(from.startTime), lastSeen: time(to.endTime || from.endTime),
      error: isError(from) || isError(to),
      sample: { traceId: projection.traceId, sourceSpanId: from.spanId, targetSpanId: to.spanId },
    });
  }
  for (const span of projection.spans) {
    const source = nodeOf(span);
    const target = span.databaseTarget?.status === 'matched' ? span.databaseTarget.node : null;
    if (!source || !target || source.id === target.id) continue;
    // A database its host agent names on a VM (#463): two databases on one VM are two relationships.
    const hosted = span.databaseTarget.hostedDatabase || null;
    out.push({
      key: dependencyKey(projectId, source.id, target.id, hosted ? `queries:${hosted.engine}:${hosted.port}:${hosted.instance}` : 'queries'), projectId,
      sourceNodeId: source.id, targetNodeId: target.id, relationType: 'queries',
      evidence: 'client_span', viaNodeIds: [],
      ...(hosted ? { hostedDatabase: { engine: hosted.engine, port: hosted.port, instance: hosted.instance } }
        // A VM without a database integration: the call reached that VM, the database is not named.
        : span.databaseTarget.databaseOnVm === 'unidentified' ? { hostedDatabase: { engine: span.databaseTarget.system || '', unidentified: true } } : {}),
      firstSeen: time(span.startTime), lastSeen: time(span.endTime), error: isError(span),
      sample: { traceId: projection.traceId, sourceSpanId: span.spanId, targetSpanId: null },
    });
  }
  // One trace counts once per relationship, however many spans repeat it.
  const byKey = new Map();
  for (const item of out) {
    const current = byKey.get(item.key);
    if (!current) { byKey.set(item.key, item); continue; }
    current.firstSeen = Math.min(current.firstSeen, item.firstSeen);
    current.lastSeen = Math.max(current.lastSeen, item.lastSeen);
    current.error ||= item.error;
  }
  return [...byKey.values()];
}

/**
 * Adds one trace's observation to a stored row (or starts one). A trace that
 * was already counted for this relationship (spans arriving late, a refresh
 * repeated) only moves the observation window: duplicates never add up.
 */
function mergeObservation(row, observation, { repeat = false } = {}) {
  if (!row) {
    return {
      key: observation.key, projectId: observation.projectId, sourceNodeId: observation.sourceNodeId,
      targetNodeId: observation.targetNodeId, relationType: observation.relationType,
      evidence: observation.evidence, viaNodeIds: observation.viaNodeIds,
      firstSeen: observation.firstSeen, lastSeen: observation.lastSeen,
      observations: 1, errors: observation.error ? 1 : 0, samples: [observation.sample],
      hostedDatabase: observation.hostedDatabase || null,
    };
  }
  if (repeat) {
    return { ...row, firstSeen: Math.min(row.firstSeen, observation.firstSeen), lastSeen: Math.max(row.lastSeen, observation.lastSeen) };
  }
  const samples = [observation.sample, ...row.samples.filter(s => s.traceId !== observation.sample.traceId)].slice(0, MAX_SAMPLES);
  return {
    ...row,
    // A direct span pair is stronger evidence than a client-only call.
    evidence: row.evidence === 'span_pair' || observation.evidence === 'span_pair' ? 'span_pair' : observation.evidence,
    viaNodeIds: [...new Set([...row.viaNodeIds, ...observation.viaNodeIds])],
    firstSeen: Math.min(row.firstSeen, observation.firstSeen),
    lastSeen: Math.max(row.lastSeen, observation.lastSeen),
    observations: row.observations + 1,
    errors: row.errors + (observation.error ? 1 : 0),
    samples,
  };
}

// Architecture edges between two nodes, in either direction.
function edgesBetween(graph, a, b) {
  return (graph?.document?.edges || []).filter(edge => (edge.sourceNodeId === a && edge.targetNodeId === b)
    || (edge.sourceNodeId === b && edge.targetNodeId === a));
}

/**
 * State, confidence and its factors for one observed row. Every factor is
 * reported with its contribution so the number can be explained.
 */
function assess(row, { decision = null, graph = null, now = Date.now() } = {}) {
  const age = now - row.lastSeen;
  if (age > EXPIRE_AFTER_MS) return { state: 'expired' };
  const factors = [];
  const base = { span_pair: 0.85, span_link: 0.8, client_span: 0.7 }[row.evidence] ?? 0.5;
  factors.push({ factor: `evidence_${row.evidence}`, effect: base });
  const volume = Math.min(0.1, 0.025 * Math.log2(row.observations));
  if (volume > 0) factors.push({ factor: 'repeated_observations', effect: +volume.toFixed(3), count: row.observations });
  const edges = row.projectId ? edgesBetween(graph, row.sourceNodeId, row.targetNodeId) : [];
  const declared = edges.some(edge => CONFIRMED_EDGE_STATES.has(edge.status));
  const rejected = edges.some(edge => edge.status === 'rejected');
  factors.push(declared ? { factor: 'declared_in_architecture', effect: 0.05 } : { factor: 'not_declared_in_architecture', effect: 0 });
  if (row.viaNodeIds.length) factors.push({ factor: 'unobserved_intermediate_hops', effect: -0.05, nodeIds: row.viaNodeIds });
  const conflicts = [];
  if (rejected) conflicts.push('architecture_edge_rejected');
  if (decision?.decision === 'dismissed' && row.lastSeen > Date.parse(decision.decidedAt)) conflicts.push('observed_after_dismissal');
  if (conflicts.length) factors.push({ factor: 'conflicting_evidence', effect: -0.3, conflicts });
  let confidence = factors.reduce((sum, f) => sum + f.effect, 0);
  const stale = age > STALE_AFTER_MS;
  if (stale) {
    factors.push({ factor: 'stale', effect: 'halved', days: Math.floor(age / DAY_MS) });
    confidence /= 2;
  }
  confidence = Math.max(0, Math.min(1, Number(confidence.toFixed(3))));
  let state;
  if (decision?.decision === 'dismissed') state = 'dismissed';
  else if (decision?.decision === 'confirmed' || decision?.decision === 'corrected') state = 'confirmed';
  else if (stale) state = 'stale';
  else if (confidence >= OBSERVED_CONFIDENCE && !conflicts.length) state = 'observed';
  else state = 'candidate';
  return {
    state, confidence, factors, conflicts, declared,
    freshness: { lastSeenAgoMs: age, stale },
    relationType: decision?.decision === 'corrected' && decision.relationType ? decision.relationType : row.relationType,
  };
}

/**
 * Architecture edges no trace observed, as context: declared ones are
 * inventory evidence, suggested ones are inferences. Never marked observed.
 */
function inventoryRelationships(projectId, graph, observedPairs) {
  const out = [];
  for (const edge of graph?.document?.edges || []) {
    if (edge.status === 'rejected' || edge.status === 'stale') continue;
    const pair = `${edge.sourceNodeId}\u0000${edge.targetNodeId}`;
    if (observedPairs.has(pair)) continue;
    out.push({
      key: dependencyKey(projectId, edge.sourceNodeId, edge.targetNodeId, `inventory:${edge.relationType || 'depends_on'}`),
      projectId, sourceNodeId: edge.sourceNodeId, targetNodeId: edge.targetNodeId, relationType: edge.relationType || 'depends_on',
      state: edge.status === 'suggested' ? 'inferred' : 'declared',
      origin: edge.status === 'suggested' ? 'inference' : 'inventory',
      confidence: Number(edge.confidence) || (edge.status === 'suggested' ? 0 : 1),
      evidence: (edge.evidence || []).map(item => item.type || '').filter(Boolean),
      observed: false,
    });
  }
  return out;
}

module.exports = {
  DAY_MS, EXPIRE_AFTER_MS, MAX_SAMPLES, OBSERVED_CONFIDENCE, RELATION_TYPES, STALE_AFTER_MS,
  assess, dependencyKey, inventoryRelationships, mergeObservation, observationsFromProjection,
};
