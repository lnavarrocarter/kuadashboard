'use strict';
/**
 * lib/kua/applicationLogCache.js
 * The logs of a KUA Application's resources start caching when they are attached (#356).
 *
 * - Each resource with a log source (logGroupsForResource) and a reachable scope
 *   (logScopeForResource) has its groups enabled in the shared log cache, with a first load of
 *   the last FIRST_LOAD_HOURS in the background: one task per application in the task manager,
 *   with the cost of its calls (#353).
 * - Pro and Team also turn on the automatic refresh at the plan's minimum interval; Free only
 *   gets the first load.
 * - The cache remembers which application asked for each group. Detaching a resource or deleting
 *   the application releases it; a group no application uses stops refreshing, and its cached
 *   blocks stay until the cache budget evicts them.
 * - Nothing starts when the cache budget is full.
 *
 * Costs: CloudWatch FilterLogEvents has no request charge (data transfer out: USD 0.09/GB after
 * 100 GB free each month). Kubernetes, GCP Cloud Logging and Vercel reads have no per-call charge.
 */

const { logGroupsForResource } = require('../logIntelligenceEvidence');
const { parseProviderLogGroup, estimateLogSyncRequests } = require('../logProviderSync');
const { getPlan } = require('../plans');
const { resolveLogSources, awsSender, RESOLVABLE_TYPES } = require('./logSourceResolver');

const HOUR_MS = 60 * 60 * 1000;
const FIRST_LOAD_HOURS = 24;
// FilterLogEvents pages of the first load of a CloudWatch group (lib/awsLogCache.js MAX_SYNC_PAGES).
const AWS_FIRST_LOAD_PAGES = 10;
const TRANSFER_USD_PER_GB = 0.09;

function providerOfGroup(scope, logGroup) {
  if (String(scope.profileId).startsWith('k8s:')) return 'kubernetes';
  return parseProviderLogGroup(logGroup)?.provider || 'aws';
}

async function defaultSync({ cache, profileId, region, logGroup, provider }) {
  const { runWithUsageContext } = require('../usage/awsMeter');
  return runWithUsageContext({ profileId, feature: 'log-cache-app' }, async () => {
    if (provider === 'gcp' || provider === 'vercel') {
      return require('../logProviderSync').createLogProviderSync({ cache })({ profileId, region, logGroup, latestOnly: false });
    }
    const client = await require('../logScanRunner').logClientFor(profileId, region);
    const { FilterLogEventsCommand } = require('@aws-sdk/client-cloudwatch-logs');
    return cache.syncGroup({ profileId, region, logGroup, client, FilterLogEventsCommand, maxPages: AWS_FIRST_LOAD_PAGES });
  });
}

function createApplicationLogCache({
  apmDatabase,
  cache = () => require('../awsLogCache').getLogCache(),
  sync = defaultSync,
  // Where an AWS resource logs, read from its configuration (#357): free control-plane reads.
  resolve = (resource, scope) => resolveLogSources(resource, { send: awsSender(scope) }),
  plan = getPlan,
  taskRegistry = null,
  providerActive = () => true,
  log = console,
}) {
  if (!apmDatabase) throw new Error('apmDatabase is required');
  const loads = new Map(); // applicationId → { queue, handle, running }

  /** The groups of each resource, and why a resource has none. */
  function targets(application, resources) {
    const { logScopeForResource } = require('./relationshipSignals');
    return resources.map(resource => {
      const base = { resourceId: resource.id, name: resource.name, type: resource.type, groups: [] };
      if (resource.enabled === false) return { ...base, status: 'disabled' };
      const sources = resource.metadata?.logSources;
      const resolvable = (resource.provider || 'aws') === 'aws' && RESOLVABLE_TYPES.has(resource.type);
      // Read once from its configuration; what it said (logging not enabled, not evaluated) is kept.
      if (resolvable && !resource.logGroup && sources && sources.status !== 'resolved') return { ...base, status: sources.status, reason: sources.reason || null };
      const scope = logScopeForResource(apmDatabase, application, resource);
      if (resolvable && !sources && !resource.logGroup) return scope ? { ...base, status: 'resolve', scope } : { ...base, status: 'no_scope' };
      const groups = logGroupsForResource(resource);
      if (!groups.length) return { ...base, status: 'no_source' };
      if (!scope) return { ...base, status: 'no_scope' };
      const items = groups.map(logGroup => ({ logGroup, provider: providerOfGroup(scope, logGroup) }));
      const off = items.find(item => !providerActive(item.provider));
      if (off) return { ...base, status: 'plugin_off', provider: off.provider };
      return { ...base, status: 'ready', scope, groups: items };
    });
  }

  /** estimate() for resources not attached yet: attach inputs (provider, type, key, name, ...). */
  function estimateInputs(application, inputs) {
    return estimate(application, inputs.map((input, index) => {
      const arn = String(input.arn || input.key || '');
      const region = input.location || (arn.startsWith('arn:') ? arn.split(':')[3] : '') || undefined;
      return { ...input, id: input.id || `input-${index}`, enabled: true, location: input.location || region, region };
    }));
  }

  function refreshMinutesOf(active = plan()) {
    return active.features.logAutoRefresh ? active.limits.logRefreshMinMinutes : null;
  }

  /** What caching the logs of these resources would read, and what it costs. Local only. */
  function estimate(application, resources) {
    const items = targets(application, resources);
    const groups = items.flatMap(item => item.groups);
    const byProvider = {};
    for (const group of groups) {
      const requests = group.provider === 'aws' ? AWS_FIRST_LOAD_PAGES : estimateLogSyncRequests(group.provider) || 1;
      const row = byProvider[group.provider] || { groups: 0, requests: 0 };
      row.groups += 1;
      row.requests += requests;
      byProvider[group.provider] = row;
    }
    const { bytes, budgetBytes } = cache().usage();
    // Resources still to resolve are AWS: their groups are CloudWatch.
    const aws = !!byProvider.aws || items.some(item => item.status === 'resolve');
    return {
      groups: groups.length,
      // Resources whose log groups are read from their configuration when caching starts (#357).
      toResolve: items.filter(item => item.status === 'resolve').length,
      firstLoadHours: FIRST_LOAD_HOURS,
      refreshMinutes: refreshMinutesOf(),
      resources: items.map(({ scope, ...item }) => ({ ...item, groups: item.groups.map(group => group.logGroup) })),
      requests: { total: Object.values(byProvider).reduce((sum, row) => sum + row.requests, 0), byProvider },
      cost: {
        usd: 0,
        transferUsdPerGb: aws ? TRANSFER_USD_PER_GB : 0,
        note: aws
          ? 'CloudWatch FilterLogEvents has no request charge; data transfer out costs USD 0.09/GB after the first 100 GB each month. Kubernetes, GCP and Vercel reads have no per-call charge.'
          : 'Kubernetes, GCP Cloud Logging and Vercel reads have no per-call charge.',
      },
      budget: { bytes, budgetBytes, full: bytes >= budgetBytes },
    };
  }

  function taskFor(application) {
    if (!taskRegistry) return null;
    const id = `logs.app.${String(application.id).toLowerCase().replace(/[^a-z0-9._-]/g, '').slice(0, 60)}`;
    try {
      return taskRegistry.register({ id, name: `Log cache: ${application.name}`.slice(0, 100), type: 'background', provider: 'mixed', enabled: false });
    } catch {
      return taskRegistry.handle?.(id) || null;
    }
  }

  // The first load runs in the background, one group at a time; groups added meanwhile join the queue.
  function startFirstLoad(application, groups) {
    let load = loads.get(application.id);
    if (!load) {
      load = { queue: [], handle: taskFor(application), running: null };
      loads.set(application.id, load);
    }
    load.queue.push(...groups);
    if (load.running) return load.running;
    const drain = async () => {
      const store = cache();
      await store.ready();
      while (load.queue.length) {
        const target = load.queue.shift();
        if (target.resolve) {
          load.handle?.update?.({ detail: `${target.resolve.name} · log source` });
          load.queue.unshift(...await resolveAndEnable(application, target.resolve, target.scope));
          continue;
        }
        load.handle?.update?.({ detail: `${target.logGroup} · ${target.region}` });
        try {
          await sync({ cache: store, ...target });
        } catch (error) {
          log.warn?.(`[kuapps] first log load of ${target.logGroup} failed: ${error.message}`);
        }
      }
    };
    load.running = (load.handle ? load.handle.run(drain) : drain())
      .catch(error => log.warn?.('[kuapps] first log load failed:', error.message))
      .finally(() => { load.running = null; if (load.queue.length) startFirstLoad(application, []); });
    return load.running;
  }

  // Enables one group for the application; returns the first-load target.
  function enableGroup(application, resourceId, scope, logGroup, provider, refreshMinutes) {
    const store = cache();
    const target = { ...scope, logGroup };
    const existing = store.describeGroup(target.profileId, target.region, logGroup);
    store.enable({ ...target, historyMs: provider === 'vercel' ? 0 : FIRST_LOAD_HOURS * HOUR_MS });
    store.addOwner({ applicationId: application.id, resourceId, ...target });
    // An interval the user chose for the group is kept.
    if (refreshMinutes && existing?.refreshMinutes == null) store.setRefresh({ ...target, minutes: refreshMinutes });
    return { ...target, provider };
  }

  /** Reads where a resource logs, stores it on the resource and enables what it found. */
  async function resolveAndEnable(application, resource, scope) {
    let sources;
    try {
      sources = await resolve(resource, scope);
    } catch (error) {
      sources = { status: 'not_evaluated', groups: [], reason: error.message, resolvedAt: new Date().toISOString() };
    }
    try { apmDatabase.setResourceLogSources(resource.id, sources); } catch { /* the resource left meanwhile */ }
    if (sources.status !== 'resolved' || cache().usage().bytes >= cache().usage().budgetBytes) return [];
    const refreshMinutes = refreshMinutesOf();
    return sources.groups.map(logGroup => enableGroup(application, resource.id, scope, logGroup, 'aws', refreshMinutes));
  }

  /** Reads the log sources of resources again (their configuration may have changed). */
  async function resolveSources(application, resources) {
    const { logScopeForResource } = require('./relationshipSignals');
    const results = [];
    for (const resource of resources) {
      const scope = logScopeForResource(apmDatabase, application, resource);
      if (!scope || !RESOLVABLE_TYPES.has(resource.type)) continue;
      const sources = await resolve(resource, scope);
      apmDatabase.setResourceLogSources(resource.id, sources);
      results.push({ resourceId: resource.id, ...sources });
    }
    return results;
  }

  /**
   * Enables the groups of these resources for the application and starts their first load.
   * Returns what was done: status started, nothing (no log source) or budget (cache full).
   */
  function activate(application, resources, { actor = 'ui' } = {}) {
    const summary = estimate(application, resources);
    if (!summary.groups && !summary.toResolve) return { ...summary, status: 'nothing', actor };
    if (summary.budget.full) return { ...summary, status: 'budget', actor };
    const refreshMinutes = summary.refreshMinutes;
    const queued = [];
    const byId = new Map(resources.map(resource => [resource.id, resource]));
    for (const item of targets(application, resources)) {
      if (item.status === 'resolve') queued.push({ resolve: byId.get(item.resourceId), scope: item.scope });
      if (item.status !== 'ready') continue;
      for (const { logGroup, provider } of item.groups) queued.push(enableGroup(application, item.resourceId, item.scope, logGroup, provider, refreshMinutes));
    }
    if (queued.length) startFirstLoad(application, queued);
    return { ...summary, status: 'started', actor };
  }

  function stopRefresh(groups) {
    const store = cache();
    for (const group of groups) {
      if (store.describeGroup(group.profileId, group.region, group.logGroup)) store.setRefresh({ ...group, minutes: null });
    }
    return groups.length;
  }

  /** Releases the groups of detached resources; groups another application uses keep refreshing. */
  function release(application, resources) {
    const store = cache();
    const unused = resources.flatMap(resource => store.removeOwners({ applicationId: application.id, resourceId: resource.id }));
    return { released: stopRefresh(unused) };
  }

  function releaseApplication(applicationId) {
    const store = cache();
    const released = stopRefresh(store.removeOwners({ applicationId }));
    store.forgetApplication(applicationId);
    return { released };
  }

  return {
    targets, estimate, estimateInputs, activate, resolveSources, release, releaseApplication,
    cachesLogs: applicationId => cache().applicationCachesLogs(applicationId),
    setCachesLogs: (applicationId, enabled) => cache().setApplicationCachesLogs(applicationId, enabled),
    idle: () => Promise.all([...loads.values()].map(load => load.running).filter(Boolean)),
  };
}

// The instance of this process (server.js); null in tests and tools that do not cache logs.
let shared = null;
function setApplicationLogCache(instance) { shared = instance; }
function getApplicationLogCache() { return shared; }

module.exports = {
  createApplicationLogCache, syncLogGroup: defaultSync, providerOfGroup, setApplicationLogCache, getApplicationLogCache,
  FIRST_LOAD_HOURS, AWS_FIRST_LOAD_PAGES, TRANSFER_USD_PER_GB,
};
