'use strict';

// Observed dependency map of one KUA Application (#379): reads the traces of the
// host agents bound to it, projects them on the application's Architecture
// views, stores what they prove and presents it with decisions and inventory.

const { projectTraceToArchitecture } = require('./traceProjection');
const {
  EXPIRE_AFTER_MS, RELATION_TYPES, assess, inventoryRelationships, mergeObservation, observationsFromProjection,
} = require('./dependencyMap');

const BATCH = 200;
const MAX_BATCHES = 5;
const DECISIONS = new Set(['confirmed', 'dismissed', 'corrected']);

function httpError(statusCode, code, message = code) {
  return Object.assign(new Error(message), { statusCode, code });
}

function createDependencyMapService({ apmDatabase, architectureDatabase, otlpStore, now = () => Date.now() }) {
  function projectsOf(application) {
    return (application.architectureProjectIds || [])
      .map(id => ({ project: architectureDatabase.getProject(id), graph: architectureDatabase.getGraph(id) }))
      .filter(entry => entry.project && entry.graph);
  }

  /** Reads traces received since the last refresh, at most MAX_BATCHES × BATCH. */
  function refresh(application) {
    const agentIds = apmDatabase.listTraceAgents(application.id);
    const projects = projectsOf(application);
    if (!agentIds.length || !projects.length || !otlpStore) return { traces: 0, pending: false };
    let cursor = apmDatabase.getDependencyCursor(application.id);
    let traces = 0;
    for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
      const items = otlpStore.listTracesReceivedSince(agentIds, cursor, BATCH);
      if (!items.length) return { traces, pending: false };
      const observations = [];
      // The bound agents' addresses and databases name a database inside a VM (#463).
      const agents = (otlpStore.listAgents?.() || []).filter(agent => agentIds.includes(agent.id));
      for (const { traceId } of items) {
        const trace = otlpStore.getTraceForAgents(traceId, agentIds);
        if (!trace.spans.length) continue;
        for (const { project, graph } of projects) {
          observations.push(...observationsFromProjection(projectTraceToArchitecture(trace, project, graph, { agents }), project.id));
        }
      }
      // A full batch may stop inside a millisecond: read that millisecond again
      // next time (already counted traces only repeat), unless it is the whole batch.
      const last = items[items.length - 1].receivedAt;
      const full = items.length === BATCH;
      cursor = full && items[0].receivedAt !== last ? last - 1 : last;
      apmDatabase.recordDependencyObservations(application.id, observations, {
        cursor, merge: mergeObservation, expireBefore: now() - EXPIRE_AFTER_MS,
      });
      traces += items.length;
      if (!full) return { traces, pending: false };
    }
    return { traces, pending: true };
  }

  function view(application) {
    const refreshed = refresh(application);
    const projects = projectsOf(application);
    const graphs = new Map(projects.map(entry => [entry.project.id, entry.graph]));
    const nodeName = new Map();
    for (const { project, graph } of projects) {
      for (const node of graph.document.nodes || []) nodeName.set(`${project.id}\u0000${node.id}`, node.name || node.label || node.id);
    }
    const decisions = apmDatabase.listDependencyDecisions(application.id);
    const present = (projectId, item) => ({
      ...item,
      sourceName: nodeName.get(`${projectId}\u0000${item.sourceNodeId}`) || item.sourceNodeId,
      targetName: nodeName.get(`${projectId}\u0000${item.targetNodeId}`) || item.targetNodeId,
      viaNames: (item.viaNodeIds || []).map(id => nodeName.get(`${projectId}\u0000${id}`) || id),
    });
    const observedPairs = new Map();
    const relationships = [];
    for (const row of apmDatabase.listObservedDependencies(application.id)) {
      if (!graphs.has(row.projectId)) continue;
      const decision = decisions.get(row.key) || null;
      const assessment = assess(row, { decision, graph: graphs.get(row.projectId), now: now() });
      if (assessment.state === 'expired') continue;
      if (!observedPairs.has(row.projectId)) observedPairs.set(row.projectId, new Set());
      observedPairs.get(row.projectId).add(`${row.sourceNodeId}\u0000${row.targetNodeId}`);
      relationships.push(present(row.projectId, {
        key: row.key, projectId: row.projectId, sourceNodeId: row.sourceNodeId, targetNodeId: row.targetNodeId,
        observedRelationType: row.relationType, relationType: assessment.relationType, origin: 'trace', observed: true,
        state: assessment.state, confidence: assessment.confidence, factors: assessment.factors, conflicts: assessment.conflicts,
        evidence: row.evidence, viaNodeIds: row.viaNodeIds,
        firstSeen: new Date(row.firstSeen).toISOString(), lastSeen: new Date(row.lastSeen).toISOString(),
        freshness: assessment.freshness, observations: row.observations, errors: row.errors, samples: row.samples,
        hostedDatabase: row.hostedDatabase || null,
        decision,
      }));
    }
    for (const { project, graph } of projects) {
      for (const item of inventoryRelationships(project.id, graph, observedPairs.get(project.id) || new Set())) {
        const decision = decisions.get(item.key) || null;
        // A decision on inventory or an inference changes its state here only: the
        // Architecture edge stays as discovery left it.
        const state = decision?.decision === 'dismissed' ? 'dismissed' : decision?.decision === 'confirmed' ? 'confirmed' : item.state;
        relationships.push(present(project.id, { ...item, state, decision }));
      }
    }
    const order = { confirmed: 0, observed: 1, candidate: 2, stale: 3, declared: 4, inferred: 5, dismissed: 6 };
    relationships.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || (b.confidence || 0) - (a.confidence || 0));
    return {
      applicationId: application.id,
      agentIds: apmDatabase.listTraceAgents(application.id),
      projectIds: projects.map(entry => entry.project.id),
      refreshed,
      relationships,
    };
  }

  function bindAgents(application, agentIds) {
    if (!Array.isArray(agentIds) || agentIds.length > 50) throw httpError(400, 'INVALID_AGENTS', 'agentIds must be a list of at most 50 agents');
    const known = new Map((otlpStore?.listAgents() || []).map(agent => [agent.id, agent]));
    const unique = [...new Set(agentIds.map(String))];
    for (const id of unique) {
      if (known.get(id)?.status !== 'active') throw httpError(400, 'AGENT_NOT_FOUND', `Unknown or revoked agent: ${id}`);
    }
    return apmDatabase.setTraceAgents(application.id, unique);
  }

  function decide(application, key, { decision, relationType } = {}) {
    if (!/^[a-f0-9]{32}$/.test(String(key))) throw httpError(400, 'INVALID_KEY');
    if (decision !== null && !DECISIONS.has(decision)) throw httpError(400, 'INVALID_DECISION', 'decision must be confirmed, dismissed, corrected or null');
    if (decision === 'corrected' && !RELATION_TYPES.includes(relationType)) {
      throw httpError(400, 'INVALID_RELATION_TYPE', `relationType must be one of ${RELATION_TYPES.join(', ')}`);
    }
    const current = view(application).relationships.find(item => item.key === key);
    if (!current) throw httpError(404, 'DEPENDENCY_NOT_FOUND');
    if (decision === 'corrected' && !current.observed) throw httpError(400, 'NOT_OBSERVED', 'Only observed relationships can be corrected; edit the Architecture edge instead');
    apmDatabase.setDependencyDecision(application.id, key, decision, decision === 'corrected' ? relationType : null);
    return { key, decision, relationType: decision === 'corrected' ? relationType : null };
  }

  return { bindAgents, decide, refresh, view };
}

module.exports = { createDependencyMapService };
