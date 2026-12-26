'use strict';

const crypto = require('crypto');
const { discoveryIdentityKeys } = require('./graphService');

const PREVIEW_TTL_MS = 5 * 60 * 1000;

function requiredString(value, field) {
  const normalized = String(value || '').trim();
  if (!normalized) throw Object.assign(new Error(`${field} is required`), { statusCode: 400 });
  return normalized;
}

function cacheKey({ projectId, profileId }) {
  return `${projectId}:${profileId}`;
}

function stableNodeId({ provider, scopeId, location, resourceType, nativeId }) {
  const identity = [provider, scopeId, location, resourceType, nativeId].map(value => requiredString(value, 'resource identity').toLowerCase()).join('/');
  return `${provider}:${crypto.createHash('sha256').update(identity).digest('hex').slice(0, 20)}`;
}

function buildExistingIdentityIndex(nodes = []) {
  const index = new Map();
  for (const node of nodes) {
    for (const key of discoveryIdentityKeys(node)) index.set(key, node);
  }
  return index;
}

function markExistingNodes(preview, graph) {
  const existing = buildExistingIdentityIndex(graph?.document?.nodes || []);
  for (const node of preview.nodes) {
    const match = discoveryIdentityKeys(node).map(key => existing.get(key)).find(Boolean);
    node.alreadyInGraph = !!match;
    node.existingNodeId = match?.id || null;
  }
}

class ArchitectureCloudDiscoveryService {
  constructor({ provider, reader, graphService, now = Date.now } = {}) {
    this.provider = requiredString(provider, 'provider');
    if (!reader || typeof reader.preview !== 'function') throw new Error('reader.preview is required');
    if (!graphService) throw new Error('graphService is required');
    this.reader = reader;
    this.graphService = graphService;
    this.now = now;
    this.previewCache = new Map();
  }

  /** The groups a preview can be limited to (GCP: Infrastructure Manager deployments and labels). */
  async groups({ profileId }) {
    if (typeof this.reader.groups !== 'function') throw Object.assign(new Error(`${this.provider} discovery has no groups`), { statusCode: 404 });
    return this.reader.groups({ profileId: requiredString(profileId, 'profileId') });
  }

  async preview({ profileId, projectId, filters = {} }) {
    profileId = requiredString(profileId, 'profileId');
    const projectScoped = projectId !== undefined && projectId !== null;
    if (projectScoped) projectId = requiredString(projectId, 'projectId');
    // Filters (deployments, labels) narrow what the reader returns; the import uses this preview.
    // The map's nodes let a reader link what it finds to them (a database connection to its server).
    const graph = projectScoped ? this.graphService.database.getGraph(projectId) : null;
    const preview = await this.reader.preview({ profileId, ...filters, ...(graph ? { existingNodes: graph.document?.nodes || [] } : {}) });
    if (!preview || !Array.isArray(preview.nodes) || !Array.isArray(preview.sources)) {
      throw Object.assign(new Error(`${this.provider} discovery returned an invalid preview`), { statusCode: 502 });
    }
    const result = {
      ...preview,
      provider: this.provider,
      ...(projectScoped ? { projectId } : {}),
      profileId,
      nodes: preview.nodes.slice(0, 500),
      relationships: Array.isArray(preview.relationships) ? preview.relationships.slice(0, 500) : [],
      failures: Array.isArray(preview.failures) ? preview.failures : [],
      estimate: preview.estimate || { requests: 0 },
    };
    if (projectScoped) {
      markExistingNodes(result, graph);
      this.previewCache.set(cacheKey({ projectId, profileId }), { createdAt: this.now(), preview: result });
    }
    return result;
  }

  async importSelection(projectId, { profileId, selectedNodeIds, expectedRevision, author, reason }) {
    projectId = requiredString(projectId, 'projectId');
    profileId = requiredString(profileId, 'profileId');
    const cached = this.previewCache.get(cacheKey({ projectId, profileId }));
    if (!cached || this.now() - cached.createdAt > PREVIEW_TTL_MS) {
      throw Object.assign(new Error(`${this.provider} discovery preview expired; run preview again`), { statusCode: 409 });
    }
    const selected = new Set((selectedNodeIds || []).map(String));
    const preview = cached.preview;
    if (!preview.nodes.some(node => selected.has(node.id))) {
      throw Object.assign(new Error('At least one discovered resource must be selected'), { statusCode: 400 });
    }
    const nodes = preview.nodes.filter(node => selected.has(node.id) || node.alreadyInGraph);
    const nodeIds = new Set(nodes.map(node => node.id));
    // A relationship may end at a node the map already has (from another provider).
    const mapIds = new Set((this.graphService.database.getGraph(projectId)?.document?.nodes || []).map(node => node.id));
    const known = id => nodeIds.has(id) || mapIds.has(id);
    const edges = preview.relationships.filter(edge => known(edge.sourceNodeId) && known(edge.targetNodeId) && (nodeIds.has(edge.sourceNodeId) || nodeIds.has(edge.targetNodeId)));
    const importedCount = nodes.filter(node => selected.has(node.id)).length;
    return this.graphService.applyOperation(projectId, {
      type: 'discovery.import',
      value: {
        scopes: [preview.scope],
        sources: preview.sources,
        nodes,
        edges,
        retiredNodeKinds: [],
      },
    }, {
      expectedRevision,
      author,
      reason: reason || `Import ${importedCount} ${this.provider} resources`,
    });
  }
}

module.exports = { ArchitectureCloudDiscoveryService, stableNodeId, PREVIEW_TTL_MS };
