'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ApmDatabase } = require('../apm/database');
const { ArchitectureDatabase } = require('../architecture/database');
const { ApplicationRegistryService } = require('./applicationRegistryService');
const { resourceSignalStates } = require('./resourceSignalState');
const { resourceHealthStates } = require('./resourceHealth');
const { recordCollection } = require('../apm/resourcePresence');

const NOW = Date.UTC(2026, 10, 30, 12);
const MINUTE = 60 * 1000;

function fixture(type = 'kubernetes') {
  const database = new ApmDatabase({ filePath: ':memory:', now: () => NOW });
  const architectureDatabase = new ArchitectureDatabase({ filePath: ':memory:' });
  const registry = new ApplicationRegistryService({ database, architectureDatabase });
  const application = database.createApplication({ name: 'Checkout', profileId: 'local:prod', region: 'us-east-1', pollingEnabled: true });
  const input = type === 'kubernetes'
    ? { provider: 'kubernetes', type, kind: 'Deployment', key: 'prod/default/Deployment/api', kubeContext: 'prod', namespace: 'default', name: 'api' }
    : type === 'gcp-cloud-run'
      ? { provider: 'gcp', type, key: 'projects/demo/locations/us-central1/services/api', name: 'api', scopeId: 'demo', location: 'us-central1' }
    : type === 'sagemaker-endpoint'
      ? {
        provider: 'aws', type, name: 'chat', key: 'arn:aws:sagemaker:us-east-1:111111111111:endpoint/chat', arn: 'arn:aws:sagemaker:us-east-1:111111111111:endpoint/chat',
        metadata: { endpointName: 'chat', variants: ['main', 'canary'] },
        collectionCostConsent: {
          applicationId: application.id, arn: 'arn:aws:sagemaker:us-east-1:111111111111:endpoint/chat', region: 'us-east-1',
          variants: ['main', 'canary'], metricsPerCollection: 22,
        },
      }
    : { provider: 'aws', type, key: 'arn:aws:elasticloadbalancing:us-east-1:111111111111:loadbalancer/app/api/123', arn: 'arn:aws:elasticloadbalancing:us-east-1:111111111111:loadbalancer/app/api/123', name: 'api' };
  const member = registry.attachResource(application, input).resource;
  return {
    database, member,
    metrics(values, bucketStart = NOW - 5 * MINUTE, overrides = {}) {
      for (const [metricName, sum] of Object.entries(values)) database.upsertMetricBucket({
        resourceId: member.id, metricName, sum, count: 1, bucketStart,
        source: type === 'kubernetes' ? 'metrics.k8s.io' : type === 'gcp-cloud-run' ? 'cloud-monitoring' : 'cloudwatch', ...overrides,
      });
    },
    health() {
      const current = database.getApplication(application.id);
      const resources = database.listRegistryResources(application.id);
      const signals = resourceSignalStates({ database, application: current, resources, now: NOW });
      return { signal: signals.get(resources[0].id), health: resourceHealthStates({ database, application: current, resources, signals, now: NOW }).get(resources[0].id) };
    },
    close() { database.close(); architectureDatabase.close(); },
  };
}

test('fresh workload data is not healthy when readiness or restarts breach thresholds', () => {
  const subject = fixture();
  try {
    subject.metrics({ pods_total: 3, pods_ready: 2, restarts_delta: 1 });
    const { signal, health } = subject.health();
    assert.equal(signal.state, 'current');
    assert.equal(health.status, 'degraded');
    assert.deepEqual(health.signals.map(item => item.metric), ['readyPodsPercent', 'restartDelta']);
    assert.equal(health.observedAt, new Date(NOW - 5 * MINUTE).toISOString());
    subject.metrics({ pods_total: 3, pods_ready: 3, restarts_delta: 0 }, NOW - MINUTE);
    assert.equal(subject.health().health.status, 'healthy', 'latest snapshot, not summed historical pod gauges');
    assert.equal(subject.health().health.metrics.find(item => item.metricName === 'pods_total').sum, 3);
  } finally { subject.close(); }
});

test('a SageMaker endpoint is healthy only when every variant has traffic and all its metrics', () => {
  const variant = (name, invocations, errors, latency) => Object.fromEntries(Object.entries({
    [`sagemaker_invocations:chat/${name}`]: invocations, [`sagemaker_5xx_errors:chat/${name}`]: errors, [`sagemaker_model_latency_ms:chat/${name}`]: latency,
  }).filter(([, value]) => value !== undefined));
  const healthOf = (main, canary) => {
    const subject = fixture('sagemaker-endpoint');
    try {
      subject.metrics({ ...variant('main', ...main), ...variant('canary', ...canary) });
      return subject.health().health;
    } finally { subject.close(); }
  };
  assert.equal(healthOf([100, 0, 200], [10, 0, 200]).status, 'healthy');
  // Every metric is there, but nothing was asked of the canary.
  const idle = healthOf([100, 0, 200], [0, 0, 0]);
  assert.deepEqual([idle.status, idle.reason], ['unknown', 'no_requests']);
  const absent = healthOf([100, 0, 200], []);
  assert.deepEqual([absent.status, absent.reason], ['unknown', 'incomplete_metrics']);
  // A breach is evidence on its own.
  const failing = healthOf([100, 50, 200], [0, 0, 0]);
  assert.equal(failing.status, 'degraded');
  assert.deepEqual(failing.signals.map(signal => [signal.metric, signal.variant]), [['errorRatePercent', 'chat/main']]);
});

test('ELB health separates target error rate, generated errors and one-bucket p95', () => {
  const subject = fixture('elb');
  try {
    subject.metrics({ elb_request_count: 100, elb_target_5xx_count: 6, elb_5xx_count: 3, elb_target_response_time_p95_ms: 1200 });
    assert.deepEqual(subject.health().health.signals.map(item => item.metric), ['elb5xxRatePercent', 'elbGenerated5xxCount', 'elbLatencyP95Ms']);
    subject.metrics({ elb_request_count: 100, elb_target_5xx_count: 0, elb_5xx_count: 0, elb_target_response_time_p95_ms: 100 }, NOW - MINUTE);
    assert.equal(subject.health().health.status, 'healthy');
    assert.equal(subject.health().health.metrics.find(item => item.metricName === 'elb_target_response_time_p95_ms').average, 100);
  } finally { subject.close(); }
});

test('missing, cross-bucket or partial metrics never manufacture healthy results or zero target errors', () => {
  const subject = fixture('elb');
  try {
    subject.metrics({ elb_request_count: 100 });
    assert.equal(subject.health().health.status, 'unknown');
    assert.equal(subject.health().health.evaluated, 0);
    subject.metrics({ elb_target_5xx_count: 0, elb_5xx_count: 0, elb_target_response_time_p95_ms: 100 }, NOW - MINUTE);
    assert.equal(subject.health().health.reason, 'incomplete_metrics', 'do not combine a previous denominator with latest errors');
    subject.metrics({ elb_request_count: 100 }, NOW - MINUTE, { quality: 'partial' });
    assert.equal(subject.health().health.reason, 'partial_or_ambiguous_metrics');
  } finally { subject.close(); }
});

test('historical backfill, failed/partial collection and disabled collection remain unknown', () => {
  const subject = fixture();
  try {
    subject.metrics({ pods_total: 3, pods_ready: 3, restarts_delta: 0 }, NOW - 3 * 60 * MINUTE);
    assert.equal(subject.health().signal.state, 'current', 'recent write time alone cannot establish metric freshness');
    assert.equal(subject.health().health.reason, 'no_recent_health_metrics');
    subject.metrics({ pods_total: 3, pods_ready: 3, restarts_delta: 0 });
    for (const status of ['failed', 'partial']) {
      recordCollection(subject.database, subject.member.id, { status, now: NOW });
      assert.equal(subject.health().health.status, 'unknown');
      assert.equal(subject.health().health.reason, `collection_${status}`);
    }
    recordCollection(subject.database, subject.member.id, { status: 'completed', now: NOW });
    subject.database.updateResource(subject.member.id, { enabled: false });
    assert.equal(subject.health().health.reason, 'disabled');
  } finally { subject.close(); }
});

test('zero pods, idle traffic and conflicting sources are not evidence of health', () => {
  for (const type of ['kubernetes', 'elb']) {
    const subject = fixture(type);
    try {
      subject.metrics(type === 'kubernetes' ? { pods_total: 0, pods_ready: 0, restarts_delta: 0 }
        : { elb_request_count: 0, elb_target_5xx_count: 0, elb_5xx_count: 0, elb_target_response_time_p95_ms: 0 });
      assert.equal(subject.health().health.status, 'unknown');
      assert.equal(subject.health().health.reason, type === 'kubernetes' ? 'no_pods' : 'no_requests');
      if (type === 'kubernetes') {
        subject.metrics({ pods_total: 3, pods_ready: 3, restarts_delta: 0 });
        subject.metrics({ pods_ready: 2 }, NOW - 5 * MINUTE, { source: 'prometheus' });
        assert.equal(subject.health().health.reason, 'partial_or_ambiguous_metrics');
      }
    } finally { subject.close(); }
  }
});

test('inconsistent pod counts and disabled thresholds cannot report health', () => {
  const subject = fixture();
  try {
    subject.metrics({ pods_total: 1, pods_ready: 2, restarts_delta: 0 });
    assert.equal(subject.health().health.reason, 'inconsistent_pod_counts');
    subject.metrics({ pods_total: 2, pods_ready: 2, restarts_delta: 0 });
    const applicationId = subject.member.applicationId;
    subject.database.updateThresholds(applicationId, { readyPodsPercent: null, restartDelta: null });
    assert.equal(subject.health().health.reason, 'thresholds_disabled');
  } finally { subject.close(); }
});

test('Cloud Run health needs requests, 5xx and latency from the latest bucket', () => {
  const subject = fixture('gcp-cloud-run');
  try {
    subject.metrics({ gcp_run_requests: 100, gcp_run_latency_p95_ms: 300 }, NOW - 8 * MINUTE);
    assert.equal(subject.health().signal.state, 'current');
    assert.equal(subject.health().health.reason, 'incomplete_metrics', 'a missing 5xx count is not zero errors');
    subject.metrics({ gcp_run_requests: 100, gcp_run_5xx: 6, gcp_run_latency_p95_ms: 1200 }, NOW - 6 * MINUTE);
    assert.equal(subject.health().health.status, 'degraded');
    assert.deepEqual(subject.health().health.signals.map(item => item.metric), ['cloudRun5xxRatePercent', 'cloudRunLatencyP95Ms']);
    subject.metrics({ gcp_run_requests: 100, gcp_run_5xx: 0, gcp_run_latency_p95_ms: 300 }, NOW - 4 * MINUTE);
    assert.equal(subject.health().health.status, 'healthy');
    subject.metrics({ gcp_run_requests: 0, gcp_run_5xx: 0 }, NOW - 2 * MINUTE);
    assert.equal(subject.health().health.status, 'unknown');
    assert.equal(subject.health().health.reason, 'no_requests');
  } finally { subject.close(); }
});
