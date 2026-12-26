'use strict';
/**
 * lib/kubeLogs/routes.js
 * /api/kube-logs: the CloudWatch Logs experience for Kubernetes workloads,
 * on the same shared log cache (lib/awsLogCache.js). Paths mirror the AWS
 * ones under /api/cloud/aws/cloudwatch so the same UI panels work with a
 * different base URL.
 *
 *   profile  "k8s:<context>"  (X-Profile-Id, default: the current context)
 *   region   the namespace
 *   group    "<namespace>/<kind>/<name>"  (lib/kubeLogs/kubeLogClient.js)
 *
 * Everything is read through the Kubernetes API with the user's kubeconfig;
 * there are no cloud charges.
 */

const express = require('express');
const { createKubeLogClient, parseWorkloadGroup, workloadGroup } = require('./kubeLogClient');
const { registerLogSource, getLogScanRunner } = require('../logScanRunner');
const { createCachedLogRouter, FilterCommand } = require('../logSources/cachedLogRouter');
const { getLogCache } = require('../awsLogCache');

const PROFILE_PREFIX = 'k8s:';
// One sync reads every container of the workload (one page each).
const SYNC_PAGES = 200;
const LIVE_QUERY_PAGES = 200;

/**
 * @param options.k8s            @kubernetes/client-node
 * @param options.getKubeConfig  () => the loaded KubeConfig
 * @param options.getContext     () => the current context name
 */
function createKubeLogsRouter({ k8s, getKubeConfig, getContext, cache = getLogCache, runner = getLogScanRunner }) {
  const router = express.Router();

  /** API clients of a context (the current one, or a copy of the kubeconfig switched to it). */
  function clientsFor(context) {
    let kc = getKubeConfig();
    if (context && context !== getContext()) {
      const copy = new k8s.KubeConfig();
      copy.loadFromString(kc.exportConfig());
      copy.setCurrentContext(context);
      kc = copy;
    }
    return { core: kc.makeApiClient(k8s.CoreV1Api), apps: kc.makeApiClient(k8s.AppsV1Api) };
  }

  const clientFor = profileId => createKubeLogClient(clientsFor(String(profileId).slice(PROFILE_PREFIX.length)));
  // Background scans of Kubernetes workloads run on the shared runner with this client.
  registerLogSource(PROFILE_PREFIX, async profileId => clientFor(profileId));

  function profileOf(req) {
    const header = req.get('X-Profile-Id');
    return header && header.startsWith(PROFILE_PREFIX) ? header : `${PROFILE_PREFIX}${getContext()}`;
  }

  function fail(res, err) {
    const status = err.statusCode || err.response?.statusCode || (err.name === 'ResourceNotFoundException' ? 404 : 500);
    res.status(status).json({ error: err.body?.message || err.message || 'Internal error' });
  }

  // ── Workloads ──

  router.get('/workloads', async (req, res) => {
    const namespace = String(req.query.namespace || '');
    const all = !namespace || namespace === 'all';
    try {
      const { core, apps } = clientsFor(getContext());
      const items = result => (result?.body ?? result)?.items || [];
      const [deployments, statefulsets, daemonsets, pods] = await Promise.all([
        all ? apps.listDeploymentForAllNamespaces() : apps.listNamespacedDeployment(namespace),
        all ? apps.listStatefulSetForAllNamespaces() : apps.listNamespacedStatefulSet(namespace),
        all ? apps.listDaemonSetForAllNamespaces() : apps.listNamespacedDaemonSet(namespace),
        all ? core.listPodForAllNamespaces() : core.listNamespacedPod(namespace),
      ]);
      const profileId = profileOf(req);
      await cache().ready();
      const cached = new Set(cache().summary({ profileId }).groups.map(group => group.logGroup));
      const row = (kind, object, extra) => {
        const group = workloadGroup({ namespace: object.metadata.namespace, kind, name: object.metadata.name });
        return { group, kind, name: object.metadata.name, namespace: object.metadata.namespace, cached: cached.has(group), ...extra };
      };
      const workloads = [
        ...items(deployments).map(d => row('deployments', d, { pods: d.status?.replicas ?? 0, ready: d.status?.readyReplicas ?? 0 })),
        ...items(statefulsets).map(s => row('statefulsets', s, { pods: s.status?.replicas ?? 0, ready: s.status?.readyReplicas ?? 0 })),
        ...items(daemonsets).map(d => row('daemonsets', d, { pods: d.status?.desiredNumberScheduled ?? 0, ready: d.status?.numberReady ?? 0 })),
        // Pods without an owner (not managed by a workload above).
        ...items(pods).filter(p => !(p.metadata.ownerReferences || []).length)
          .map(p => row('pods', p, { pods: 1, ready: (p.status?.containerStatuses || []).every(c => c.ready) ? 1 : 0 })),
      ].sort((a, b) => a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name));
      res.json({ context: getContext(), profileId, namespace: all ? 'all' : namespace, workloads });
    } catch (err) { fail(res, err); }
  });

  // Cache, scans, intelligence and queries: the routes every log source offers.
  router.use(createCachedLogRouter({
    label: 'Workload',
    profileOf,
    parseGroup: value => {
      const workload = parseWorkloadGroup(value);
      return workload ? { region: workload.namespace, logGroup: workloadGroup(workload) } : null;
    },
    groupHint: 'group must be <namespace>/<deployments|statefulsets|daemonsets|pods>/<name>',
    clientFor,
    extra: () => ({ context: getContext() }),
    syncPages: SYNC_PAGES,
    livePages: LIVE_QUERY_PAGES,
    tag: 'kube-logs',
    cache,
    runner,
  }));

  return router;
}

module.exports = { createKubeLogsRouter, PROFILE_PREFIX, FilterCommand };
