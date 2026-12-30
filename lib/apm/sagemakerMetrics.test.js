'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { AwsMetricCollector, metricPlan } = require('./awsMetricCollector');
const { ApmDatabase } = require('./database');
const { estimateCollectionCost } = require('./collectionCost');
const { evaluateThresholds } = require('./thresholds');
const { signalCapabilities } = require('./signalCapabilities');
const { MAX_VARIANTS, METRICS_PER_VARIANT } = require('./sagemakerMetrics');

const NOW = Date.UTC(2026, 11, 30, 12, 2);
const AT = new Date(Date.UTC(2026, 11, 30, 11, 30));
const ARN = 'arn:aws:sagemaker:us-east-1:123456789012:endpoint/chat';
const endpoint = (variants = ['main', 'canary'], extra = {}) => ({
  id: 'ep-1', type: 'sagemaker-endpoint', name: 'Chat', key: ARN, arn: ARN, metadata: { endpointName: 'Chat', variants }, ...extra,
});
const application = { profileId: 'local:dev', region: 'us-east-1' };
const result = (Id, value, StatusCode = 'Complete') => ({ Id, StatusCode, Timestamps: [AT], Values: [value] });

function fixture({ response = {}, allowed = true, cursor = null } = {}) {
  const calls = { commits: [], reservations: [], commands: [] };
  const collector = new AwsMetricCollector({
    database: {
      getCursor: () => cursor,
      reserveAwsRequests(input) { calls.reservations.push(input); return { allowed }; },
      commitMetricBatch(...args) { calls.commits.push(args); },
    },
    now: () => NOW,
    configResolver: async () => ({}),
    clientFactory: () => ({ async send(command) { calls.commands.push(command); return response; } }),
  });
  return { calls, collect: resource => collector.collect({ application, resource }) };
}

test('asks for every variant in one call, with the namespace and dimensions of each metric', async () => {
  const subject = fixture({ response: { MetricDataResults: [] } });
  assert.equal((await subject.collect(endpoint())).status, 'completed');
  assert.equal(subject.calls.commands.length, 1);
  const { MetricDataQueries: queries, EndTime, StartTime } = subject.calls.commands[0].input;
  assert.equal(queries.length, 2 * METRICS_PER_VARIANT);
  assert.equal(new Set(queries.map(query => query.Id)).size, queries.length);
  assert.ok(queries.every(query => /^[a-z][a-zA-Z0-9_]*$/.test(query.Id)));
  const byId = Object.fromEntries(queries.map(query => [query.Id, query.MetricStat]));
  assert.deepEqual(byId.v1_invocations, {
    Metric: {
      Namespace: 'AWS/SageMaker', MetricName: 'Invocations',
      Dimensions: [{ Name: 'EndpointName', Value: 'Chat' }, { Name: 'VariantName', Value: 'canary' }],
    },
    Period: 300, Stat: 'Sum',
  });
  assert.equal(byId.v0_errors5xx.Stat, 'Sum');
  assert.equal(byId.v0_modelLatency.Metric.Namespace, 'AWS/SageMaker');
  for (const id of ['cpu', 'memory', 'gpu', 'gpuMemory']) assert.equal(byId[`v0_${id}`].Metric.Namespace, '/aws/sagemaker/Endpoints');
  // Only finished periods, one late.
  assert.equal(EndTime.toISOString(), '2026-12-30T11:55:00.000Z');
  assert.equal(StartTime.toISOString(), '2026-12-30T10:55:00.000Z');
});

test('stores latency in milliseconds weighted by its samples, and utilization over 100 % as published', async () => {
  const subject = fixture({ response: { MetricDataResults: [
    result('v0_invocations', 4), result('v0_modelLatency', 2000000), result('v0_modelLatencySamples', 4),
    result('v0_overheadLatency', 5000), result('v0_cpu', 340),
    { Id: 'v0_gpu', StatusCode: 'Complete', Timestamps: [], Values: [] },
  ] } });
  await subject.collect(endpoint());
  const buckets = subject.calls.commits[0][2];
  const latency = buckets.find(bucket => bucket.metricName === 'sagemaker_model_latency_ms:Chat/main');
  assert.equal(latency.sum, 2000);
  assert.equal(latency.count, 4);
  assert.equal(latency.last, 500);
  assert.equal(buckets.find(bucket => bucket.metricName === 'sagemaker_cpu_percent:Chat/main').sum, 340);
  // No GPU data and no samples for the overhead: absent, not zero.
  assert.deepEqual(buckets.map(bucket => bucket.metricName.split(':')[0]).sort(), ['sagemaker_cpu_percent', 'sagemaker_invocations', 'sagemaker_model_latency_ms']);
});

test('keeps a value that is not a number absent instead of zero', async () => {
  for (const value of [null, undefined, '']) {
    const subject = fixture({ response: { MetricDataResults: [
      result('v0_invocations', 4), result('v0_errors5xx', value), result('v0_cpu', value),
      result('v0_modelLatency', value), result('v0_modelLatencySamples', 4),
      result('v0_overheadLatency', 5000), result('v0_overheadLatencySamples', value),
    ] } });
    await subject.collect(endpoint());
    assert.deepEqual(subject.calls.commits[0][2].map(bucket => bucket.metricName), ['sagemaker_invocations:Chat/main']);
  }
  const zero = fixture({ response: { MetricDataResults: [result('v0_errors5xx', 0)] } });
  await zero.collect(endpoint());
  assert.equal(zero.calls.commits[0][2][0].sum, 0, 'a measured zero stays');
});

test('accepts names of up to 63 characters, hyphens included', () => {
  const named = name => endpoint(['main'], { name, arn: ARN.replace('chat', name), metadata: { endpointName: name, variants: ['main'] } });
  assert.ok(metricPlan(endpoint(['a'.repeat(63)])));
  assert.equal(metricPlan(endpoint(['a'.repeat(64)])), null);
  assert.equal(metricPlan(endpoint([`a${'-'.repeat(62)}b`])), null);
  assert.ok(metricPlan(named(`a${'-'.repeat(61)}b`)));
  assert.equal(metricPlan(named(`a${'-'.repeat(62)}b`)), null);
});

test('never asks another region for the metrics of an endpoint', async () => {
  const subject = fixture();
  await assert.rejects(
    subject.collect(endpoint(['main'], { arn: ARN.replace('us-east-1', 'eu-west-1') })),
    error => error.name === 'RegionMismatch' && !error.apmRequestCount,
  );
  assert.equal(subject.calls.reservations.length + subject.calls.commands.length, 0);
});

test('a variant without traffic leaves the rest unknown, unless one breaches a threshold', () => {
  const rows = (variant, invocations, errors, latency) => [
    { metricName: `sagemaker_invocations:Chat/${variant}`, sum: invocations },
    { metricName: `sagemaker_5xx_errors:Chat/${variant}`, sum: errors },
    ...(latency == null ? [] : [{ metricName: `sagemaker_model_latency_ms:Chat/${variant}`, average: latency }]),
  ];
  const limits = { errorRatePercent: 5, durationMs: 1000 };
  assert.equal(evaluateThresholds([...rows('main', 100, 0, 100), ...rows('canary', 0, 0)], limits).status, 'unknown');
  assert.equal(evaluateThresholds([...rows('main', 100, 50, 100), ...rows('canary', 0, 0)], limits).status, 'degraded');
  assert.equal(evaluateThresholds([...rows('main', 100, 0, 100), ...rows('canary', 5, 0, 100)], limits).status, 'healthy');
});

test('makes no plan, no call and no cost while the variants are not known', async () => {
  const many = Array.from({ length: MAX_VARIANTS + 1 }, (_, index) => `v${index}`);
  const unknown = [
    endpoint(undefined, { metadata: {} }), endpoint([]), endpoint(['main', 'main']), endpoint(['main', '']), endpoint(['a/b']), endpoint(many),
    endpoint(['main'], { metadata: { endpointName: 'other', variants: ['main'] } }),
    endpoint(['main'], { arn: 'arn:aws:sagemaker:us-east-1:123456789012:model/chat' }),
  ];
  for (const resource of unknown) {
    assert.equal(metricPlan(resource), null);
    assert.equal(signalCapabilities(resource).metrics, false);
  }
  const subject = fixture();
  assert.equal((await subject.collect(unknown[0])).status, 'topology_only');
  assert.equal(subject.calls.reservations.length + subject.calls.commands.length, 0);
  assert.equal(estimateCollectionCost(unknown).perRun.usd, 0);
  assert.ok(metricPlan(endpoint(many.slice(1))).metrics.length <= 500);
});

test('names that only differ in punctuation or case, and equal variants of two endpoints, stay apart', () => {
  const names = metricPlan(endpoint(['a-b', 'ab', 'AB'])).metrics.map(metric => metric.metric).filter(Boolean);
  const other = { arn: `${ARN}-2`, key: `${ARN}-2`, metadata: { endpointName: 'Chat-2', variants: ['ab'] } };
  const all = [...names, ...metricPlan(endpoint([], other)).metrics.map(metric => metric.metric).filter(Boolean)];
  assert.equal(new Set(all).size, 4 * 9);
});

test('estimates the metrics of the plan, and nothing for a disabled endpoint', () => {
  const cost = estimateCollectionCost([endpoint(), endpoint(['main'], { enabled: false })], { intervalMinutes: 30 });
  assert.equal(cost.perRun.metrics, 2 * METRICS_PER_VARIANT);
  assert.equal(cost.perMonth.usd, 0.3168);
});

test('stores nothing from an incomplete answer, so the window is read again', async () => {
  for (const response of [
    { MetricDataResults: [result('v0_invocations', 4), result('v0_errors5xx', 1, 'PartialData')] },
    { NextToken: 'more', MetricDataResults: [result('v0_invocations', 4)] },
  ]) {
    const subject = fixture({ response });
    const outcome = await subject.collect(endpoint());
    assert.equal(outcome.status, 'partial');
    assert.equal(outcome.errorCode, 'partial_data');
    assert.equal(outcome.requests, 1);
    assert.equal(subject.calls.commits.length, 0);
  }
});

test('calls nothing without budget or without a new finished period', async () => {
  const exhausted = fixture({ allowed: false });
  assert.equal((await exhausted.collect(endpoint())).status, 'budget_exhausted');
  assert.equal(exhausted.calls.commands.length, 0);
  const current = fixture({ cursor: { timestamp: Date.UTC(2026, 11, 30, 11, 55) } });
  assert.deepEqual(await current.collect(endpoint()), { status: 'completed', requests: 0, backlog: false, metrics: 0 });
  assert.equal(current.calls.reservations.length + current.calls.commands.length, 0);
});

test('evaluates each variant on its own and reports the worst', () => {
  const rows = (variant, invocations, errors, latency) => [
    { metricName: `sagemaker_invocations:Chat/${variant}`, sum: invocations },
    ...(errors == null ? [] : [{ metricName: `sagemaker_5xx_errors:Chat/${variant}`, sum: errors }]),
    { metricName: `sagemaker_model_latency_ms:Chat/${variant}`, average: latency },
  ];
  const limits = { errorRatePercent: 5, durationMs: 1000 };
  // Together they would be under 1 %.
  const health = evaluateThresholds([...rows('main', 990, 0, 100), ...rows('canary', 10, 5, 1500)], limits);
  assert.equal(health.status, 'degraded');
  assert.deepEqual(health.signals.map(({ metric, variant, value }) => ({ metric, variant, value })), [
    { metric: 'errorRatePercent', variant: 'Chat/canary', value: 50 },
    { metric: 'durationMs', variant: 'Chat/canary', value: 1500 },
  ]);
  assert.equal(evaluateThresholds(rows('main', 10, null, null), limits).status, 'unknown', 'errors not measured are not zero');
});

const attachInput = variants => ({
  type: 'sagemaker-endpoint', provider: 'aws', key: ARN, arn: ARN, name: 'Chat', metadata: { endpointName: 'Chat', variants, secret: 'discard' },
});
const consentFor = (app, variants, extra = {}) => ({
  applicationId: app.id, arn: ARN, region: 'us-east-1', variants, metricsPerCollection: variants.length * METRICS_PER_VARIANT, ...extra,
});
const withDatabase = run => {
  const database = new ApmDatabase({ filePath: ':memory:', now: () => NOW });
  try { return run(database, database.createApplication({ profileId: 'local:dev', region: 'us-east-1', name: 'Assistant', pollingEnabled: true })); } finally { database.close(); }
};
const rejection = (code, statusCode = 400) => error => error.code === code && error.statusCode === statusCode;

test('stores no variants without a consent to exactly their cost', () => withDatabase((database, app) => {
  const required = rejection('COLLECTION_COST_CONSENT_REQUIRED');
  const consents = [
    undefined, true, {}, consentFor(app, ['main'], { applicationId: 'other' }), consentFor(app, ['main'], { arn: `${ARN}-2` }),
    consentFor(app, ['main'], { region: 'eu-west-1' }), consentFor(app, ['canary']), consentFor(app, ['main'], { metricsPerCollection: 1 }),
  ];
  for (const collectionCostConsent of consents) {
    assert.throws(() => database.attachResource(app.id, { ...attachInput(['main']), collectionCostConsent }), required);
  }
  assert.throws(() => database.upsertArchitectureResource(app.id, attachInput(['main'])), required);
  assert.equal(database.listResources(app.id).length, 0);
  assert.equal(database.getApplication(app.id).revision, app.revision);
  const { created, resource } = database.attachResource(app.id, { ...attachInput(['main']), collectionCostConsent: consentFor(app, ['main']) });
  assert.equal(created, true);
  assert.equal(metricPlan(resource).metrics.length, METRICS_PER_VARIANT);
}));

test('the same variants need no consent again, and a change does', () => withDatabase((database, app) => {
  const variants = ['main', 'canary'];
  const { resource } = database.attachResource(app.id, { ...attachInput(variants), collectionCostConsent: consentFor(app, variants) });
  const { revision } = database.getApplication(app.id);
  for (const same of [variants, ['canary', 'main']]) {
    assert.deepEqual(database.attachResource(app.id, attachInput(same)), { created: false, resource });
  }
  // The same cost for other variants is another consent.
  const stale = { ...attachInput(['main', 'next']), collectionCostConsent: consentFor(app, variants) };
  assert.throws(() => database.attachResource(app.id, stale), rejection('COLLECTION_COST_CONSENT_REQUIRED'));
  database.upsertArchitectureResource(app.id, attachInput(['main', 'next']));
  assert.deepEqual(database.getResource(resource.id).metadata, resource.metadata);
  assert.equal(database.getApplication(app.id).revision, revision);
}));

test('an endpoint without variants joins as topology only, and later variants need consent', async () => {
  await withDatabase((database, app) => {
    const { metadata, ...bare } = attachInput([]);
    const { created, resource } = database.attachResource(app.id, bare);
    assert.equal(created, true);
    assert.equal(metricPlan(resource), null);
    assert.equal(estimateCollectionCost([resource]).perRun.metrics, 0);
    assert.throws(() => database.attachResource(app.id, attachInput(['main'])), rejection('COLLECTION_COST_CONSENT_REQUIRED'));
    assert.equal(metricPlan(database.getResource(resource.id)), null);
  });
  const subject = fixture();
  assert.deepEqual(await subject.collect(endpoint([])), { status: 'topology_only', requests: 0, backlog: false });
  assert.equal(subject.calls.reservations.length + subject.calls.commands.length, 0);
});

test('rejects variants that cannot be planned and an endpoint of another region, even with consent', () => withDatabase((database, app) => {
  for (const variants of [['main', 'main'], ['a/b'], 'main']) {
    assert.throws(() => database.attachResource(app.id, { ...attachInput(variants), collectionCostConsent: consentFor(app, ['main']) }), rejection('SAGEMAKER_VARIANTS_INVALID'));
  }
  const arn = ARN.replace('us-east-1', 'eu-west-1');
  const elsewhere = { ...attachInput(['main']), key: arn, arn, collectionCostConsent: consentFor(app, ['main'], { arn, region: 'eu-west-1' }) };
  assert.throws(() => database.attachResource(app.id, elsewhere), rejection('REGION_MISMATCH'));
  assert.equal(database.listResources(app.id).length, 0);
}));

test('an application keeps the variants of its endpoint and refreshes them when it is added again', () => {
  const database = new ApmDatabase({ filePath: ':memory:', now: () => NOW });
  try {
    const app = database.createApplication({ profileId: 'local:dev', region: 'us-east-1', name: 'Assistant' });
    assert.equal(app.pollingEnabled, false);
    const input = variants => ({ ...attachInput(variants), collectionCostConsent: consentFor(app, variants) });
    const added = database.attachResource(app.id, input(['main']));
    assert.deepEqual(added.resource.metadata, { endpointName: 'Chat', variants: ['main'] });
    const again = database.attachResource(app.id, input(['main', 'canary']));
    assert.equal(again.created, false);
    assert.deepEqual(again.resource.metadata.variants, ['main', 'canary']);
    // A read without variants does not erase the known ones.
    assert.deepEqual(database.attachResource(app.id, input([])).resource.metadata.variants, ['main', 'canary']);
    assert.equal(metricPlan(again.resource).metrics.length, 2 * METRICS_PER_VARIANT);
  } finally { database.close(); }
});
