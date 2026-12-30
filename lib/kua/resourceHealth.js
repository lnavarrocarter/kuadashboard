'use strict';

const { canonicalFromApm } = require('./applicationRegistryService');
const { evaluateThresholds } = require('../apm/thresholds');
const { readCollection } = require('../apm/resourcePresence');
const { sagemakerHealthMetrics } = require('../apm/sagemakerMetrics');

const WORKLOAD_KINDS = new Set(['deployment', 'statefulset', 'daemonset', 'service', 'pod']);
const WORKLOAD_METRICS = ['pods_ready', 'pods_total', 'restarts_delta'];
const ELB_METRICS = ['elb_request_count', 'elb_target_5xx_count', 'elb_5xx_count', 'elb_target_response_time_p95_ms'];
const CLOUD_RUN_METRICS = ['gcp_run_requests', 'gcp_run_5xx', 'gcp_run_latency_p95_ms'];

function resourceHealthStates({ database, application, resources, signals, now = Date.now() }) {
  const members = new Map();
  for (const member of database.listResources(application.id)) {
    const id = canonicalFromApm(application, member).id;
    const matches = members.get(id) || [];
    matches.push(member);
    members.set(id, matches);
  }
  const maxAgeMs = Math.max(2 * 60 * 60 * 1000, 3 * (Number(application.pollIntervalMinutes) || 30) * 60 * 1000);
  const states = new Map();
  for (const resource of resources) {
    const health = { status: 'unknown', observedAt: null, evaluated: 0, signals: [], metrics: [] };
    const unknown = reason => states.set(resource.id, { ...health, reason });
    const candidates = members.get(resource.id) || [];
    if (candidates.length !== 1) { unknown(candidates.length ? 'ambiguous_membership' : 'unsupported'); continue; }
    const member = candidates[0];
    const names = member.type === 'elb' ? ELB_METRICS
      : member.type === 'gcp-cloud-run' ? CLOUD_RUN_METRICS
      : member.type === 'sagemaker-endpoint' ? sagemakerHealthMetrics(member)
      : member.type === 'kubernetes' && WORKLOAD_KINDS.has(String(member.kind || '').toLowerCase()) ? WORKLOAD_METRICS : null;
    if (!names) { unknown('unsupported'); continue; }
    const signalState = signals.get(resource.id)?.state || 'unknown';
    if (signalState !== 'current') { unknown(signalState); continue; }
    const collection = readCollection(database, member.id);
    if (collection && collection.status !== 'completed') { unknown(`collection_${collection.status}`); continue; }
    const rows = database.listResourceMetrics(member.id, { from: now - maxAgeMs, to: now })
      .filter(row => names.includes(row.metricName));
    if (!rows.length) { unknown('no_recent_health_metrics'); continue; }
    // Use one observation bucket, not sums of pod gauges or averages of historical p95 values.
    const latest = Math.max(...rows.map(row => row.bucketStart));
    health.observedAt = new Date(latest).toISOString();
    const snapshot = rows.filter(row => row.bucketStart === latest);
    const byName = new Map();
    let invalid = false;
    for (const row of snapshot) {
      const existing = byName.get(row.metricName);
      if (row.quality !== 'full' || !Number.isFinite(row.sum) || row.sum < 0 || !Number.isFinite(row.count) || !(row.count > 0) ||
          (existing && (existing.source !== row.source || existing.sum !== row.sum || existing.count !== row.count))) {
        invalid = true;
      }
      byName.set(row.metricName, row);
    }
    health.metrics = [...byName.values()].map(({ metricName, sum, count, source, quality }) => ({
      metricName, sum, average: count > 0 ? sum / count : null, source, quality,
    }));
    if (invalid) { unknown('partial_or_ambiguous_metrics'); continue; }
    const complete = names.every(name => byName.has(name));
    if (member.type === 'kubernetes' && byName.has('pods_ready') && byName.has('pods_total') &&
        byName.get('pods_ready').sum / byName.get('pods_ready').count > byName.get('pods_total').sum / byName.get('pods_total').count) {
      unknown('inconsistent_pod_counts'); continue;
    }
    const usable = health.metrics.filter(row => {
      if (row.metricName === 'pods_ready' || row.metricName === 'pods_total') return byName.has('pods_ready') && byName.has('pods_total');
      if (row.metricName === 'elb_request_count') return byName.has('elb_target_5xx_count');
      return true;
    }).map(row => WORKLOAD_METRICS.includes(row.metricName) && row.metricName !== 'restarts_delta'
      ? { ...row, sum: row.average } : row);
    const result = evaluateThresholds(usable, application.thresholds || {});
    health.evaluated = result.evaluated;
    health.signals = result.signals;
    if (result.status === 'degraded') { states.set(resource.id, { ...health, status: 'degraded' }); continue; }
    // An idle service reports no latency: that is no traffic, not missing data.
    if (member.type === 'gcp-cloud-run' && byName.get('gcp_run_requests')?.sum === 0) { unknown('no_requests'); continue; }
    // A SageMaker variant without traffic says nothing, whatever the other variants show (#217).
    if (member.type === 'sagemaker-endpoint' && names.some(name => name.startsWith('sagemaker_invocations:') && byName.get(name)?.sum === 0)) {
      unknown('no_requests'); continue;
    }
    if (!complete) { unknown('incomplete_metrics'); continue; }
    if (member.type === 'elb' && byName.get('elb_request_count').sum === 0) { unknown('no_requests'); continue; }
    if (member.type === 'kubernetes' && byName.get('pods_total').sum === 0) { unknown('no_pods'); continue; }
    if (result.evaluated === 0) { unknown('thresholds_disabled'); continue; }
    states.set(resource.id, { ...health, status: 'healthy' });
  }
  return states;
}

module.exports = { resourceHealthStates };
