'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { ACTIONS, SOURCE_NAMES, listSagemaker } = require('./awsSagemaker');
const { commandToAction } = require('./awsAccess');

const CREATED = new Date('2026-01-02T03:04:05Z');
const SECRET = 'synthetic-secret-value';

/** Fake SDK: `handlers[operation](input)` answers each command; any other operation fails the test. */
function fakeSdk(handlers) {
  const calls = [];
  const client = pkg => class {
    async send(command) {
      calls.push({ pkg, name: command.operation, input: command.input });
      if (!handlers[command.operation]) throw new Error(`unexpected command ${command.operation}`);
      return handlers[command.operation](command.input);
    }
  };
  const module = clients => new Proxy(clients, {
    get: (target, key) => target[key] || class { constructor(input) { this.operation = String(key).replace(/Command$/, ''); this.input = input; } },
  });
  const modules = {
    'client-sagemaker': module({ SageMakerClient: client('client-sagemaker') }),
    'client-application-auto-scaling': module({ ApplicationAutoScalingClient: client('client-application-auto-scaling') }),
  };
  return { calls, sdk: pkg => { assert.ok(modules[pkg], pkg); return modules[pkg]; } };
}

function denied(action) {
  return () => {
    throw Object.assign(
      new Error(`User: arn:aws:iam::111122223333:user/demo is not authorized to perform: ${action} on resource: * because no identity-based policy allows it`),
      { name: 'AccessDeniedException' },
    );
  };
}

function account() {
  return {
    ListEndpoints: () => ({ Endpoints: [{ EndpointName: 'chat', EndpointArn: 'arn:chat', EndpointStatus: 'InService', CreationTime: CREATED }] }),
    DescribeEndpoint: () => ({
      EndpointConfigName: 'chat-config',
      EndpointStatus: 'InService',
      ProductionVariants: [
        { VariantName: 'main', CurrentInstanceCount: 2, DesiredInstanceCount: 3, CurrentWeight: 1 },
        { VariantName: 'burst', CurrentServerlessConfig: { MemorySizeInMB: 2048, MaxConcurrency: 5 } },
      ],
    }),
    DescribeEndpointConfig: () => ({
      ProductionVariants: [
        { VariantName: 'main', ModelName: 'llm', InstanceType: 'ml.g5.xlarge', InitialInstanceCount: 1 },
        { VariantName: 'burst', ModelName: 'small', ServerlessConfig: { MemorySizeInMB: 2048, MaxConcurrency: 5 } },
      ],
    }),
    ListInferenceComponents: () => ({ InferenceComponents: [{ InferenceComponentName: 'adapter', InferenceComponentStatus: 'InService', EndpointName: 'chat', VariantName: 'main', CreationTime: CREATED }] }),
    DescribeInferenceComponent: () => ({
      RuntimeConfig: { CurrentCopyCount: 0, DesiredCopyCount: 2 },
      Specification: { ModelName: 'llm', ComputeResourceRequirements: { NumberOfAcceleratorDevicesRequired: 1, MinMemoryRequiredInMb: 1024 }, Container: { Environment: { TOKEN: SECRET } } },
    }),
    ListModels: () => ({ Models: [{ ModelName: 'llm', ModelArn: 'arn:llm', CreationTime: CREATED }] }),
    ListTrainingJobs: () => ({ TrainingJobSummaries: [{ TrainingJobName: 'train', TrainingJobStatus: 'Failed', CreationTime: CREATED }] }),
    DescribeTrainingJob: () => ({
      ResourceConfig: { InstanceGroups: [{ InstanceGroupName: 'workers', InstanceType: 'ml.trn1.32xlarge', InstanceCount: 2 }] },
      HyperParameters: { api_key: SECRET },
      Environment: { TOKEN: SECRET },
      FailureReason: `crashed with ${SECRET}`,
    }),
    ListProcessingJobs: () => ({ ProcessingJobSummaries: [{ ProcessingJobName: 'prep', ProcessingJobStatus: 'Completed', FailureReason: SECRET }] }),
    DescribeProcessingJob: () => ({ ProcessingResources: { ClusterConfig: { InstanceType: 'ml.m5.xlarge', InstanceCount: 1 } }, Environment: { TOKEN: SECRET } }),
    ListTransformJobs: () => ({ TransformJobSummaries: [{ TransformJobName: 'batch', TransformJobStatus: 'Completed' }] }),
    DescribeTransformJob: () => ({ ModelName: 'llm', TransformResources: { InstanceType: 'ml.inf2.xlarge', InstanceCount: 1 }, Environment: { TOKEN: SECRET } }),
    ListNotebookInstances: () => ({ NotebookInstances: [{ NotebookInstanceName: 'lab', NotebookInstanceStatus: 'InService', InstanceType: 'ml.t3.medium', Url: SECRET }] }),
    DescribeNotebookInstance: () => ({ DirectInternetAccess: 'Enabled', RootAccess: 'Disabled', VolumeSizeInGB: 5 }),
    ListDomains: () => ({ Domains: [{ DomainId: 'd-1', DomainName: 'studio', Status: 'InService', Url: SECRET }] }),
    DescribeDomain: () => ({ AuthMode: 'IAM', AppNetworkAccessType: 'VpcOnly', VpcId: 'vpc-1' }),
    DescribeScalableTargets: () => ({
      ScalableTargets: [
        { ResourceId: 'endpoint/chat/variant/main', ScalableDimension: 'sagemaker:variant:DesiredInstanceCount', MinCapacity: 0, MaxCapacity: 4 },
        { ResourceId: 'inference-component/adapter', ScalableDimension: 'sagemaker:inference-component:DesiredCopyCount', MinCapacity: 1, MaxCapacity: 2 },
      ],
    }),
    DescribeScalingPolicies: () => ({
      ScalingPolicies: [{
        PolicyName: 'invocations',
        PolicyType: 'TargetTrackingScaling',
        ResourceId: 'endpoint/chat/variant/main',
        ScalableDimension: 'sagemaker:variant:DesiredInstanceCount',
        TargetTrackingScalingPolicyConfiguration: { TargetValue: 70, PredefinedMetricSpecification: { PredefinedMetricType: 'SageMakerVariantInvocationsPerInstance' } },
      }],
    }),
    ListModelPackages: () => ({ ModelPackageSummaryList: [{ ModelPackageGroupName: 'llm', ModelPackageVersion: 3, ModelPackageArn: 'arn:pack', ModelPackageStatus: 'Completed', ModelApprovalStatus: 'PendingManualApproval' }] }),
    ListSpaces: () => ({
      Spaces: [
        { SpaceName: 'research', DomainId: 'd-1', Status: 'InService', SpaceSettingsSummary: { AppType: 'JupyterLab', SpaceStorageSettings: { EbsStorageSettings: { EbsVolumeSizeInGb: 20 } } }, Url: SECRET },
        { SpaceName: 'bare', DomainId: 'd-1', Status: 'InService' },
      ],
    }),
    ListApps: () => ({
      Apps: [
        { AppName: 'default', AppType: 'JupyterLab', DomainId: 'd-1', SpaceName: 'research', Status: 'InService' },
        { AppName: 'old', AppType: 'KernelGateway', DomainId: 'd-1', UserProfileName: 'demo', Status: 'Deleted' },
      ],
    }),
    DescribeApp: input => ({ Status: input.AppName === 'old' ? 'Deleted' : 'InService', ...(input.SpaceName ? { ResourceSpec: { InstanceType: 'ml.g5.xlarge' } } : {}) }),
  };
}

test('reads every source with List and Describe calls only', async () => {
  const { sdk, calls } = fakeSdk(account());
  const { resources, truncated, unavailable, requests } = await listSagemaker({}, { sdk });
  assert.deepEqual(Object.keys(resources).sort(), [...SOURCE_NAMES].sort());
  assert.deepEqual([truncated, unavailable, requests], [[], [], calls.length]);
  assert.ok(calls.every(call => /^(List|Describe)/.test(call.name)));
  // The IAM actions declared are the ones the calls need.
  const declared = Object.values(ACTIONS).flat().sort();
  assert.deepEqual([...new Set(calls.map(call => commandToAction(call.pkg, call.name)))].sort(), declared);
  assert.deepEqual(require('./awsIamCatalog.json')['GET /sagemaker'], declared);

  assert.equal(resources.endpoints[0].createdAt, '2026-01-02T03:04:05.000Z');
  assert.deepEqual(resources.trainingJobs[0].instances, [{ group: 'workers', type: 'ml.trn1.32xlarge', count: 2 }]);
  assert.deepEqual(resources.transformJobs[0].instances, [{ group: null, type: 'ml.inf2.xlarge', count: 1 }]);
  assert.deepEqual([resources.notebooks[0].directInternetAccess, resources.notebooks[0].rootAccess], [true, false]);
  assert.equal(resources.domains[0].networkAccess, 'VpcOnly');
});

test('endpoint variants join the live counts with the configured model and type', async () => {
  const { sdk } = fakeSdk(account());
  const { resources: { endpoints: [endpoint] } } = await listSagemaker({}, { sdk, sources: ['endpoints'] });
  const [main, burst] = endpoint.variants;
  assert.deepEqual([main.modelName, main.instanceType, main.currentCount, main.desiredCount], ['llm', 'ml.g5.xlarge', 2, 3]);
  assert.deepEqual(burst.serverless, { memoryMb: 2048, maxConcurrency: 5, provisionedConcurrency: null });
  assert.deepEqual([main.managedScaling, endpoint.asyncInference], [null, false]);
  assert.deepEqual(endpoint.instances, [{ group: 'main', type: 'ml.g5.xlarge', count: 2 }]);
});

test('provisioned serverless, managed scaling and async inference come from the configuration', async () => {
  const handlers = account();
  handlers.DescribeEndpoint = () => ({ EndpointConfigName: 'chat-config' });
  handlers.DescribeEndpointConfig = () => ({
    AsyncInferenceConfig: { OutputConfig: { S3OutputPath: 's3://demo' } },
    ProductionVariants: [
      { VariantName: 'a', ServerlessConfig: { MemorySizeInMB: 1024, MaxConcurrency: 4, ProvisionedConcurrency: 2 } },
      { VariantName: 'b', InstanceType: 'ml.g5.xlarge', ManagedInstanceScaling: { Status: 'ENABLED', MinInstanceCount: 0, MaxInstanceCount: 3 } },
    ],
  });
  const { sdk } = fakeSdk(handlers);
  const { resources: { endpoints: [endpoint] } } = await listSagemaker({}, { sdk, sources: ['endpoints'] });
  assert.equal(endpoint.asyncInference, true);
  assert.equal(endpoint.variants[0].serverless.provisionedConcurrency, 2);
  assert.deepEqual(endpoint.variants[1].managedScaling, { status: 'ENABLED', min: 0, max: 3 });
});

test('inference components keep zero copies apart from what is unknown', async () => {
  const { sdk } = fakeSdk(account());
  const { resources: { inferenceComponents: [component] } } = await listSagemaker({}, { sdk, sources: ['inferenceComponents'] });
  assert.deepEqual([component.endpointName, component.variantName, component.modelName], ['chat', 'main', 'llm']);
  assert.deepEqual([component.currentCopies, component.desiredCopies, component.acceleratorsPerCopy, component.cpusPerCopy], [0, 2, 1, null]);
});

test('auto scaling joins targets with their policies and keeps a minimum of zero', async () => {
  const { sdk, calls } = fakeSdk(account());
  const { resources: { autoscaling: [variant, component] } } = await listSagemaker({}, { sdk, sources: ['autoscaling'] });
  assert.ok(calls.every(call => call.pkg === 'client-application-auto-scaling' && call.input.ServiceNamespace === 'sagemaker'));
  assert.deepEqual([variant.endpointName, variant.variantName, variant.min, variant.max], ['chat', 'main', 0, 4]);
  assert.deepEqual(variant.policies, [{ name: 'invocations', type: 'TargetTrackingScaling', targetValue: 70, metric: 'SageMakerVariantInvocationsPerInstance' }]);
  assert.deepEqual([component.endpointName, component.inferenceComponentName, component.policies], [null, 'adapter', []]);
});

test('scaling policies that cannot be read are unknown, not absent', async () => {
  const handlers = account();
  handlers.DescribeScalingPolicies = denied('application-autoscaling:DescribeScalingPolicies');
  const { sdk } = fakeSdk(handlers);
  const { resources, unavailable } = await listSagemaker({}, { sdk, sources: ['autoscaling'] });
  assert.deepEqual(resources.autoscaling.map(target => target.policies), [null, null]);
  assert.deepEqual([unavailable[0].stage, unavailable[0].affected, unavailable[0].access.failedAction], ['detail', 2, 'application-autoscaling:DescribeScalingPolicies']);
});

test('Studio spaces and apps: owner, type and what is unknown', async () => {
  const { sdk, calls } = fakeSdk(account());
  const { resources: { spaces, apps } } = await listSagemaker({}, { sdk, sources: ['spaces', 'apps'] });
  assert.deepEqual(spaces.map(space => [space.name, space.appType, space.volumeGb]), [['research', 'JupyterLab', 20], ['bare', null, null]]);
  assert.deepEqual(apps.map(app => [app.name, app.status, app.instances]), [
    ['default', 'InService', [{ group: null, type: 'ml.g5.xlarge', count: 1 }]],
    ['old', 'Deleted', null],
  ]);
  assert.deepEqual(calls.filter(call => call.name === 'DescribeApp').map(call => call.input), [
    { DomainId: 'd-1', AppType: 'JupyterLab', AppName: 'default', SpaceName: 'research' },
    { DomainId: 'd-1', AppType: 'KernelGateway', AppName: 'old', UserProfileName: 'demo' },
  ]);
});

test('model packages include the versions of model groups', async () => {
  const { sdk, calls } = fakeSdk(account());
  const { resources: { modelPackages: [pack] } } = await listSagemaker({}, { sdk, sources: ['modelPackages'] });
  assert.equal(calls[0].input.ModelPackageType, 'Both');
  assert.deepEqual([pack.name, pack.group, pack.version, pack.approval], [null, 'llm', 3, 'PendingManualApproval']);
});

test('the whole inventory shares one concurrency limit', async () => {
  let active = 0;
  let peak = 0;
  const handlers = Object.fromEntries(Object.entries(account()).map(([name, handler]) => [name, async input => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise(resolve => setImmediate(resolve));
    active -= 1;
    return handler(input);
  }]));
  const { sdk } = fakeSdk(handlers);
  const { unavailable } = await listSagemaker({}, { sdk });
  assert.deepEqual([unavailable, peak], [[], 6]);
});

test('the installed AWS SDK has every client and command the inventory uses', async () => {
  const { sdk, calls } = fakeSdk(account());
  await listSagemaker({}, { sdk });
  assert.equal(typeof require('@aws-sdk/client-sagemaker').SageMakerClient, 'function');
  assert.equal(typeof require('@aws-sdk/client-application-auto-scaling').ApplicationAutoScalingClient, 'function');
  for (const { pkg, name } of calls) assert.equal(typeof require(`@aws-sdk/${pkg}`)[`${name}Command`], 'function', name);
});

test('an endpoint that does not report counts yet leaves them unknown', async () => {
  const handlers = account();
  handlers.DescribeEndpoint = () => ({ EndpointConfigName: 'chat-config', EndpointStatus: 'Creating' });
  const { sdk } = fakeSdk(handlers);
  const { resources } = await listSagemaker({}, { sdk, sources: ['endpoints'] });
  assert.equal(resources.endpoints[0].instances[0].count, null);
  assert.equal(resources.endpoints[0].variants[0].initialCount, 1);
});

test('environment, hyperparameters, failure texts and URLs never leave the module', async () => {
  const { sdk } = fakeSdk(account());
  const output = await listSagemaker({}, { sdk });
  const json = JSON.stringify(output);
  for (const text of [SECRET, 'api_key', 'TOKEN']) assert.equal(json.includes(text), false, text);
  assert.equal(output.resources.trainingJobs[0].hasFailureReason, true);
});

test('lists follow every page and job history stops at the most recent page', async () => {
  const handlers = account();
  handlers.ListModels = input => (input.NextToken ? { Models: [{ ModelName: 'b' }] } : { Models: [{ ModelName: 'a' }], NextToken: 'next' });
  handlers.ListTrainingJobs = () => ({ TrainingJobSummaries: [{ TrainingJobName: 'train' }], NextToken: 'older' });
  const { sdk, calls } = fakeSdk(handlers);
  const { resources, truncated } = await listSagemaker({}, { sdk, sources: ['models', 'trainingJobs'] });
  assert.deepEqual(resources.models.map(model => model.name), ['a', 'b']);
  assert.deepEqual(truncated, ['trainingJobs']);
  const jobs = calls.filter(call => call.name === 'ListTrainingJobs');
  assert.deepEqual(jobs.map(call => call.input), [{ MaxResults: 100, SortBy: 'CreationTime', SortOrder: 'Descending' }]);
});

test('an endless list stops at the page limit', async () => {
  const { sdk, calls } = fakeSdk({ ListModels: () => ({ Models: [{ ModelName: 'm' }], NextToken: 'again' }) });
  const { truncated } = await listSagemaker({}, { sdk, sources: ['models'] });
  assert.deepEqual([calls.length, truncated], [20, ['models']]);
});

test('a page that fails keeps the ones already read', async () => {
  const { sdk } = fakeSdk({
    ListModels: input => {
      if (input.NextToken) throw new Error('throttled');
      return { Models: [{ ModelName: 'a' }], NextToken: 'next' };
    },
  });
  const { resources, truncated, unavailable } = await listSagemaker({}, { sdk, sources: ['models'] });
  assert.equal(resources.models.length, 1);
  assert.deepEqual(truncated, ['models']);
  assert.deepEqual([unavailable[0].source, unavailable[0].stage, unavailable[0].error.kind], ['models', 'list', 'error']);
});

test('details stop at the limit and say so', async () => {
  const handlers = account();
  handlers.ListTrainingJobs = () => ({ TrainingJobSummaries: [{ TrainingJobName: 'a' }, { TrainingJobName: 'b' }] });
  const { sdk, calls } = fakeSdk(handlers);
  const { resources } = await listSagemaker({}, { sdk, sources: ['trainingJobs'], detailLimit: 1 });
  assert.deepEqual(resources.trainingJobs.map(job => [job.detail, job.instances === null]), [['loaded', false], ['not_read', true]]);
  assert.equal(calls.filter(call => call.name === 'DescribeTrainingJob').length, 1);
});

test('a source without permission is null, not empty, and the rest still loads', async () => {
  const handlers = account();
  handlers.ListDomains = denied('sagemaker:ListDomains');
  const { sdk } = fakeSdk(handlers);
  const { resources, unavailable } = await listSagemaker({}, { sdk });
  assert.equal(resources.domains, null);
  assert.equal(resources.endpoints.length, 1);
  assert.equal(unavailable.length, 1);
  assert.deepEqual([unavailable[0].source, unavailable[0].stage, unavailable[0].error.kind], ['domains', 'list', 'denied']);
  assert.deepEqual(unavailable[0].access.actions, ['sagemaker:ListDomains', 'sagemaker:DescribeDomain']);
});

test('without Describe permission the list stays, with one report for all its items', async () => {
  const handlers = account();
  handlers.ListTrainingJobs = () => ({ TrainingJobSummaries: [{ TrainingJobName: 'a' }, { TrainingJobName: 'b' }] });
  handlers.DescribeTrainingJob = denied('sagemaker:DescribeTrainingJob');
  const { sdk } = fakeSdk(handlers);
  const { resources, unavailable } = await listSagemaker({}, { sdk, sources: ['trainingJobs'] });
  assert.deepEqual(resources.trainingJobs.map(job => [job.name, job.detail, job.instances]), [['a', 'unavailable', null], ['b', 'unavailable', null]]);
  assert.deepEqual(unavailable.map(item => [item.stage, item.affected, item.access.failedAction]), [['detail', 2, 'sagemaker:DescribeTrainingJob']]);
});

test('an endpoint whose configuration cannot be read is partial and its type unknown', async () => {
  const handlers = account();
  handlers.DescribeEndpointConfig = denied('sagemaker:DescribeEndpointConfig');
  const { sdk } = fakeSdk(handlers);
  const { resources, unavailable } = await listSagemaker({}, { sdk, sources: ['endpoints'] });
  assert.equal(resources.endpoints[0].detail, 'partial');
  assert.deepEqual(resources.endpoints[0].instances, [{ group: 'main', type: null, count: 2 }]);
  assert.equal(resources.endpoints[0].asyncInference, null);
  assert.equal(unavailable[0].access.failedAction, 'sagemaker:DescribeEndpointConfig');
});

test('when every source fails the error is thrown, and unknown sources are rejected', async () => {
  const { sdk } = fakeSdk({ ListModels: denied('sagemaker:ListModels') });
  await assert.rejects(listSagemaker({}, { sdk, sources: ['models'] }), { name: 'AccessDeniedException' });
  await assert.rejects(listSagemaker({}, { sdk, sources: ['constructor'] }), { status: 400 });
  await assert.rejects(listSagemaker({}, { sdk, sources: [] }), { status: 400 });
});
