'use strict';

// SageMaker checks of the AWS Advisor on synthetic inventories and a fake SDK. No AWS call is made.
const test = require('node:test');
const assert = require('node:assert/strict');
const { adviseAws, collectAws, RULES, SOURCE_ACTIONS } = require('./aws');
const { SAGEMAKER_RULE_IDS, collectSagemaker, sagemakerRules } =require('./awsSagemaker');
const { postureChanges } = require('./posture');

const NOW = Date.parse('2026-12-30T12:00:00.000Z');
const daysAgo = days => new Date(NOW - days * 86400000).toISOString();

const EMPTY = { endpoints: [], autoscaling: [], notebooks: [], apps: [], domains: [], trainingJobs: [] };
const NOTEBOOK = { name: 'lab', status: 'InService', detail: 'loaded', rootAccess: false, directInternetAccess: false, kmsKeyId: 'key' };
const DOMAIN = { id: 'd-1', name: 'studio', status: 'InService', detail: 'loaded', networkAccess: 'VpcOnly', kmsKeyId: 'key' };
const VARIANT = { name: 'main', modelName: 'llm', instanceType: 'ml.g5.xlarge', currentCount: 1, serverless: null, managedScaling: null };
const ENDPOINT = { name: 'chat', status: 'InService', detail: 'loaded', asyncInference: false, dataCapture: true, dataCaptureConfigured: true, variants: [VARIANT] };
const APP = {
  name: 'default', type: 'JupyterLab', domainId: 'd-1', space: 'research', status: 'InService', detail: 'loaded',
  instances: [{ type: 'ml.g5.xlarge', count: 1 }], lastUserActivityAt: daysAgo(12), lastHealthCheckAt: daysAgo(0),
};
const jobs = (failed, completed, age = 1) => [
  ...Array.from({ length: failed }, (_, i) => ({ name: `f${i}`, status: 'Failed', createdAt: daysAgo(age) })),
  ...Array.from({ length: completed }, (_, i) => ({ name: `c${i}`, status: 'Completed', createdAt: daysAgo(age) })),
];

function advise(resources = {}, extra = {}) {
  return adviseAws({ data: { sagemaker: { inventory: { resources: { ...EMPTY, ...resources }, truncated: [], unavailable: [], ...extra } } }, now: NOW });
}
const finding = (report, id) => report.findings.find(item => item.id === `aws.sagemaker_${id}`);
const checks = report => Object.values(report.summary).reduce((sum, bucket) => sum + bucket.checks, 0);
const incomplete = (report, id) => report.unavailable.some(source => source.rules?.includes(`aws.sagemaker_${id}`));

/** 'finding', 'passed', 'unknown' (said to be incomplete) or 'none' (does not apply). */
function outcome(source, row, id, extra = {}) {
  const inventory = { resources: { ...EMPTY, ...extra, [source]: [row] }, truncated: [], unavailable: [] };
  const { results, unavailable } = sagemakerRules({ inventory }, NOW);
  const result = results.find(item => item.id === `aws.sagemaker_${id}`);
  if (result) return result.count ? 'finding' : 'passed';
  return incomplete({ unavailable }, id) ? 'unknown' : 'none';
}

test('without SageMaker resources there is nothing passed, found or pending', () => {
  const report = advise();
  assert.deepEqual([checks(report), report.findings, report.unavailable], [0, [], []]);
});

test('notebooks: root and internet access, on, off and not reported', () => {
  for (const [field, id] of [['rootAccess', 'notebook_root'], ['directInternetAccess', 'notebook_internet']]) {
    assert.equal(outcome('notebooks', { ...NOTEBOOK, [field]: true }, id), 'finding');
    assert.equal(outcome('notebooks', { ...NOTEBOOK, status: 'Stopped', [field]: true }, id), 'finding');
    assert.equal(outcome('notebooks', NOTEBOOK, id), 'passed');
    assert.equal(outcome('notebooks', { ...NOTEBOOK, [field]: null }, id), 'unknown');
    assert.equal(outcome('notebooks', { name: 'late', status: 'InService', detail: 'not_read' }, id), 'unknown');
    assert.equal(incomplete(advise({ notebooks: [{ ...NOTEBOOK, status: 'Deleting', [field]: true }] }), id), false);
  }
});

test('domains: network mode, and the KMS key only when the details were read', () => {
  assert.equal(outcome('domains', { ...DOMAIN, networkAccess: 'PublicInternetOnly' }, 'domain_internet'), 'finding');
  assert.equal(outcome('domains', DOMAIN, 'domain_internet'), 'passed');
  assert.equal(outcome('domains', { ...DOMAIN, networkAccess: null }, 'domain_internet'), 'unknown');

  const report = advise({ notebooks: [{ ...NOTEBOOK, kmsKeyId: null }], domains: [{ ...DOMAIN, kmsKeyId: null }] });
  assert.deepEqual(finding(report, 'no_customer_key').resources, [
    { kind: 'SageMaker notebook', name: 'lab' }, { kind: 'SageMaker domain', name: 'studio (d-1)' },
  ]);
  assert.equal(outcome('domains', { ...DOMAIN, detail: 'unavailable', kmsKeyId: undefined }, 'no_customer_key'), 'unknown');
});

test('apps: only an old activity date is a sign of an idle app', () => {
  const report = advise({ apps: [APP] });
  assert.deepEqual(finding(report, 'idle_app').resources, [{ kind: 'SageMaker app', name: 'd-1/research/JupyterLab/default', detail: 'ml.g5.xlarge · 12 days' }]);
  assert.equal(finding(report, 'idle_app').params.days, 7);

  const recent = daysAgo(1);
  assert.equal(outcome('apps', { ...APP, lastUserActivityAt: recent }, 'idle_app'), 'passed');
  // The health check moves both dates: nothing is known about the user.
  assert.equal(outcome('apps', { ...APP, lastUserActivityAt: recent, lastHealthCheckAt: recent }, 'idle_app'), 'unknown');
  assert.equal(outcome('apps', { ...APP, lastUserActivityAt: null, createdAt: daysAgo(90) }, 'idle_app'), 'unknown');
  assert.equal(outcome('apps', { ...APP, status: 'Deleted' }, 'idle_app'), 'none');
  assert.equal(outcome('apps', { ...APP, instances: [{ type: 'system', count: 1 }] }, 'idle_app'), 'none');
});

test('endpoints: one instance without auto scaling, only when both are known', () => {
  const id = 'single_instance_endpoint';
  const withVariant = extra => ({ ...ENDPOINT, variants: [{ ...VARIANT, ...extra }] });
  assert.equal(outcome('endpoints', ENDPOINT, id), 'finding');
  assert.equal(outcome('endpoints', withVariant({ currentCount: 2 }), id), 'passed');
  assert.equal(outcome('endpoints', withVariant({ currentCount: null, initialCount: 1 }), id), 'unknown');
  assert.equal(outcome('endpoints', withVariant({ serverless: { memoryMb: 2048 } }), id), 'passed');
  assert.equal(outcome('endpoints', withVariant({ managedScaling: { status: 'ENABLED' } }), id), 'passed');
  assert.equal(outcome('endpoints', withVariant({ modelName: null }), id), 'unknown');
  assert.equal(outcome('endpoints', { ...ENDPOINT, detail: 'partial' }, id), 'unknown');
  assert.equal(outcome('endpoints', { ...ENDPOINT, status: 'Updating' }, id), 'none');
  assert.equal(outcome('endpoints', { ...ENDPOINT, asyncInference: true }, id), 'none');

  assert.equal(outcome('endpoints', ENDPOINT, id, { autoscaling: [{ endpointName: 'chat' }] }), 'passed');
  assert.equal(outcome('endpoints', ENDPOINT, id, { autoscaling: [{ endpointName: 'other' }] }), 'finding');
  assert.equal(outcome('endpoints', ENDPOINT, id, { autoscaling: null }), 'unknown');
  const cut = advise({ endpoints: [ENDPOINT] }, { truncated: ['autoscaling'] });
  assert.deepEqual([finding(cut, id), incomplete(cut, id)], [undefined, true]);
});

test('endpoints: data capture turned off is not the same as never set up', () => {
  assert.equal(outcome('endpoints', { ...ENDPOINT, dataCapture: false }, 'data_capture_off'), 'finding');
  assert.equal(finding(advise({ endpoints: [{ ...ENDPOINT, dataCapture: false, dataCaptureConfigured: false }] }), 'data_capture_off'), undefined);
  assert.equal(outcome('endpoints', { ...ENDPOINT, detail: 'not_read' }, 'data_capture_off'), 'unknown');
});

test('training jobs: repeated failures need a large enough sample of recent jobs', () => {
  const report = advise({ trainingJobs: jobs(3, 3) });
  assert.deepEqual([finding(report, 'training_failures').count, finding(report, 'training_failures').params], [1, { failed: 3, finished: 6, days: 30 }]);
  for (const list of [jobs(2, 3), jobs(3, 9)]) {
    const passed = advise({ trainingJobs: list });
    assert.deepEqual([finding(passed, 'training_failures'), checks(passed)], [undefined, 1]);
  }
  for (const list of [jobs(4, 0), jobs(10, 0, 60)]) {
    const few = advise({ trainingJobs: list });
    assert.deepEqual([checks(few), few.unavailable[0].source, few.unavailable[0].kind], [0, 'sagemaker.training_failures', 'not_evaluated']);
  }
});

test('a cut or failed list of training jobs can show failures, but never passes nor fixes them', () => {
  const failure = { source: 'trainingJobs', stage: 'list', error: { kind: 'error', message: 'Rate exceeded' }, access: null };
  const previous = advise({ trainingJobs: jobs(5, 1) }).findings;
  assert.equal(previous.length, 1);
  for (const extra of [{ truncated: ['trainingJobs'] }, { unavailable: [failure] }, { truncated: ['trainingJobs'], unavailable: [failure] }]) {
    const found = advise({ trainingJobs: jobs(5, 1) }, extra);
    assert.equal(finding(found, 'training_failures').count, 1);
    assert.ok(incomplete(found, 'training_failures'));

    // Without repeated failures, too few jobs, or none: more of them may be missing.
    for (const list of [jobs(0, 100), jobs(1, 0), []]) {
      const report = advise({ trainingJobs: list }, extra);
      assert.equal(checks(report), 0);
      assert.deepEqual(report.unavailable.map(source => [source.source, source.rules]), [['sagemaker.trainingJobs', ['aws.sagemaker_training_failures']]]);
      assert.deepEqual(postureChanges(previous, report), []);
    }
  }
  // Read completely, the same jobs pass and the finding is fixed.
  const complete = advise({ trainingJobs: jobs(0, 100) });
  assert.equal(checks(complete), 1);
  assert.deepEqual(postureChanges(previous, complete).map(change => change.type), ['fixed']);
});

test('what the inventory cannot tell is listed as not evaluated', () => {
  const report = advise({ endpoints: [ENDPOINT], notebooks: [NOTEBOOK] });
  assert.deepEqual(report.unavailable.map(source => [source.source, source.kind]), [
    ['sagemaker.endpoint_invocations', 'not_evaluated'], ['sagemaker.notebook_activity', 'not_evaluated'],
  ]);
  assert.match(report.unavailable[0].error, /billed/);
});

test('a cut list or a missing permission keeps the findings and never passes the check', () => {
  const cut = advise({ notebooks: [{ ...NOTEBOOK, rootAccess: true }] }, { truncated: ['notebooks'] });
  assert.ok(finding(cut, 'notebook_root'));
  assert.equal(checks(cut), 1);
  assert.ok(incomplete(cut, 'notebook_internet'));

  const access = { failedAction: 'sagemaker:ListNotebookInstances', actions: ['sagemaker:ListNotebookInstances'] };
  const denied = advise({ notebooks: null }, { unavailable: [{ source: 'notebooks', stage: 'list', error: { kind: 'denied', message: 'no', action: 'sagemaker:ListNotebookInstances' }, access }] });
  assert.equal(checks(denied), 0);
  assert.equal(denied.unavailable.length, 1);
  const [source] = denied.unavailable;
  assert.deepEqual([source.source, source.kind, source.action, source.access], ['sagemaker.notebooks', 'denied', 'sagemaker:ListNotebookInstances', access]);
  assert.deepEqual(source.rules, ['aws.sagemaker_notebook_root', 'aws.sagemaker_notebook_internet', 'aws.sagemaker_no_customer_key']);
});

test('a finding that could not be evaluated again is not reported as fixed', () => {
  const previous = advise({ notebooks: [{ ...NOTEBOOK, rootAccess: true }] }).findings;
  assert.deepEqual(postureChanges(previous, advise({ notebooks: null })), []);
  assert.deepEqual(postureChanges(previous, advise({ notebooks: [NOTEBOOK] })).map(change => [change.type, change.ruleId]), [['fixed', 'aws.sagemaker_notebook_root']]);
});

/** Any SDK package; `answer(operation, input)` responds. */
function fakeSdk(answer) {
  const calls = [];
  const sdk = pkg => new Proxy({}, {
    get: (_, name) => (String(name).endsWith('Client')
      ? class { async send(command) { calls.push(`${pkg}:${command.operation}`); return (await answer(command.operation, command.input)) || {}; } }
      : class { constructor(input) { this.operation = String(name).replace(/Command$/, ''); this.input = input; } }),
  });
  return { sdk, calls };
}

test('the collector only lists the training jobs and limits the details it reads', async () => {
  const { sdk, calls } = fakeSdk(operation => ({
    ListTrainingJobs: { TrainingJobSummaries: [{ TrainingJobName: 'job', TrainingJobStatus: 'Failed', CreationTime: new Date(NOW) }] },
    ListNotebookInstances: { NotebookInstances: Array.from({ length: 30 }, (_, i) => ({ NotebookInstanceName: `n${i}`, NotebookInstanceStatus: 'InService' })) },
    DescribeNotebookInstance: { RootAccess: 'Disabled', DirectInternetAccess: 'Disabled', KmsKeyId: 'key' },
  }[operation]));
  const data = { sagemaker: await collectSagemaker(sdk, { region: 'us-east-1' }) };
  assert.ok(calls.every(call => /^client-(sagemaker|application-auto-scaling):(List|Describe)/.test(call)));
  assert.equal(calls.filter(call => call.endsWith(':DescribeNotebookInstance')).length, 20);
  assert.ok(!calls.some(call => call.endsWith(':DescribeTrainingJob')));
  // Ten notebooks were not read: no check of them passes.
  const report = adviseAws({ data, now: NOW });
  assert.equal(report.summary.security.passed, 0);
  assert.ok(incomplete(report, 'notebook_root'));
});

test('out of time, the collector sends nothing else and keeps what it read', async () => {
  let time = 0;
  const { sdk, calls } = fakeSdk(operation => {
    if (operation === 'ListNotebookInstances') {
      time = 11000;
      return { NotebookInstances: [{ NotebookInstanceName: 'lab', NotebookInstanceStatus: 'InService' }] };
    }
    return {};
  });
  const { inventory } = await collectSagemaker(sdk, {}, { now: () => time });
  assert.ok(!calls.some(call => call.endsWith(':DescribeNotebookInstance')));
  assert.equal(inventory.resources.notebooks[0].detail, 'unavailable');
  assert.ok(inventory.unavailable.some(item => item.source === 'notebooks' && /out of time/.test(item.error.message)));
});

test('without any SageMaker permission the source is unavailable with its access request', async () => {
  const { sdk } = fakeSdk(operation => {
    if (operation === 'GenerateCredentialReport') return { State: 'COMPLETE' };
    if (/Endpoints|Scalable|NotebookInstances|ListApps|ListDomains|TrainingJobs/.test(operation)) {
      throw Object.assign(new Error('User: arn:aws:iam::111122223333:user/demo is not authorized to perform: sagemaker:ListEndpoints on resource: *'), { name: 'AccessDeniedException' });
    }
    return {};
  });
  const { data, unavailable } = await collectAws({ region: 'us-east-1' }, { sdk });
  assert.equal(data.sagemaker, undefined);
  const source = unavailable.find(item => item.source === 'sagemaker');
  assert.equal(source.kind, 'denied');
  assert.equal(source.access.failedAction, 'sagemaker:ListEndpoints');
  assert.deepEqual(source.rules, SAGEMAKER_RULE_IDS);
});

test('the access request has only read actions, and every rule has its texts', async () => {
  assert.ok(SOURCE_ACTIONS.sagemaker.every(action => /^(sagemaker|application-autoscaling):(List|Describe)/.test(action)));
  assert.ok(!SOURCE_ACTIONS.sagemaker.includes('sagemaker:DescribeTrainingJob'));
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  for (const lang of ['en', 'es']) {
    const texts = readFileSync(join(__dirname, `../../frontend/src/locales/${lang}.js`), 'utf8');
    for (const id of SAGEMAKER_RULE_IDS) {
      assert.ok(Object.values(RULES).some(rule => rule.id === id), id);
      for (const part of ['title', 'body']) assert.ok(texts.includes(`'advisor.rule.${id}.${part}'`), `${lang} ${id}.${part}`);
    }
  }
});
