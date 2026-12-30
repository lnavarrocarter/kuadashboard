'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { ACTIONS, SOURCE_NAMES, listAcceleratedInventory } = require('./awsAcceleratedInventory');

const NOW = Date.UTC(2026, 11, 30, 12);
const DAY = 24 * 60 * 60 * 1000;
const inDays = days => new Date(NOW + days * DAY);

/** Every SDK package, answered by `handlers` by operation, or with an empty response. */
function fakeSdk(handlers, calls = []) {
  return () => new Proxy({}, {
    get: (_, key) => (String(key).endsWith('Client')
      ? class {
        async send({ operation, input }) {
          calls.push({ operation, input });
          return handlers[operation] ? handlers[operation](input) : {};
        }
      }
      : class { constructor(input) { this.operation = String(key).replace(/Command$/, ''); this.input = input; } }),
  });
}

const read = (handlers, options = {}, calls) => listAcceleratedInventory({ region: 'us-east-1' }, { sdk: fakeSdk(handlers, calls), now: () => NOW, ...options });
const denied = action => () => {
  throw Object.assign(new Error(`User: arn:aws:iam::111122223333:user/demo is not authorized to perform: ${action} on resource: *`), { name: 'AccessDeniedException' });
};
const instance = (InstanceId, InstanceType, State = 'running', extra = {}) => ({ InstanceId, InstanceType, State: { Name: State }, Placement: { AvailabilityZone: 'us-east-1a' }, ...extra });
const nodeTags = (cluster, nodegroup) => [{ Key: 'eks:cluster-name', Value: cluster }, { Key: 'eks:nodegroup-name', Value: nodegroup }];
const fleet = (...Instances) => () => ({ Reservations: [{ Instances }] });
const byName = items => Object.fromEntries(items.map(item => [item.name, item]));

test('EC2: reads every page and keeps the accelerated and the unknown, never the rest', async () => {
  const calls = [];
  const { sources, requests } = await read({
    DescribeInstances: ({ NextToken }) => (NextToken
      ? { Reservations: [{ Instances: [instance('i-3', 'trn1.32xlarge'), instance('i-4', 'inf2.xlarge', 'stopped'), instance('i-1', 'g5.12xlarge')] }] }
      : { Reservations: [{ Instances: [instance('i-1', 'g5.12xlarge', 'running', { InstanceLifecycle: 'spot', LaunchTime: inDays(-1) })] }, { Instances: [instance('i-2', 'm5.large')] }], NextToken: 'two' }),
  }, { sources: ['ec2'] }, calls);
  const { ec2 } = sources;
  assert.deepEqual([ec2.status, ec2.truncated, ec2.readAt], ['ok', false, '2026-12-30T12:00:00.000Z']);
  assert.deepEqual(ec2.items.map(item => [item.id, item.accelerator.kind, item.accelerator.deviceCount]), [['i-1', 'gpu', 4], ['i-3', 'trainium', 16], ['i-4', 'inferentia', 1]]);
  assert.deepEqual([ec2.items[0].lifecycle, ec2.items[0].availabilityZone, ec2.items[0].launchedAt], ['spot', 'us-east-1a', '2026-12-29T12:00:00.000Z']);
  assert.deepEqual(ec2.excluded, { withoutAccelerators: 1, ended: 0 });
  // Only what is running counts.
  assert.equal(ec2.summary.counts, 'running');
  assert.deepEqual(Object.fromEntries(Object.entries(ec2.summary.byKind).map(([kind, value]) => [kind, value.devices])), { gpu: 4, trainium: 16 });
  assert.equal(ec2.summary.complete, true);
  assert.deepEqual(calls.map(call => call.operation), ['DescribeInstances', 'DescribeInstances', 'DescribeInstanceTypes']);
  assert.equal(requests, 3);
});

test('an instance type nobody knows stays in the list and makes the total incomplete', async () => {
  const { sources: { ec2 }, instanceTypes } = await read({ DescribeInstances: fleet(instance('i-1', 'zz9.large'), instance('i-2', 'g6f.xlarge')) }, { sources: ['ec2'] });
  assert.deepEqual(ec2.items.map(item => item.acceleratorStatus), ['unknown', 'accelerated']);
  assert.deepEqual([ec2.items[1].accelerator.deviceCount, ec2.items[1].accelerator.partitionSize], [null, 0.125]);
  assert.equal(ec2.summary.complete, false);
  assert.deepEqual(ec2.summary.byKind.gpu.partitions, { 0.125: 1 });
  assert.deepEqual(instanceTypes, { described: 0, fromCatalog: ['g6f.xlarge', 'zz9.large'] });
});

test('a list cut by the limit or by a failed page is partial, with what was read', async () => {
  const page = { Reservations: [{ Instances: [instance('i-1', 'g5.xlarge')] }], NextToken: 'more' };
  const cut = await read({ DescribeInstances: () => page }, { sources: ['ec2'], limits: { pages: 2 } });
  assert.deepEqual([cut.sources.ec2.status, cut.sources.ec2.truncated, cut.sources.ec2.items.length, cut.sources.ec2.summary.complete], ['partial', true, 1, false]);

  const failed = await read({ DescribeInstances: ({ NextToken }) => { if (NextToken) throw new Error('Rate exceeded'); return page; } }, { sources: ['ec2'] });
  assert.deepEqual([failed.sources.ec2.status, failed.sources.ec2.items.length], ['partial', 1]);
  assert.deepEqual(failed.unavailable.map(item => [item.source, item.stage, item.error.kind]), [['ec2', 'list', 'error']]);
});

test('reservations: used only from exact counts of an active one, and apart from instances', async () => {
  const reservation = (id, extra) => ({ CapacityReservationId: id, InstanceType: 'p5.48xlarge', State: 'active', ReservationType: 'default', TotalInstanceCount: 3, AvailableInstanceCount: 1, EndDateType: 'unlimited', ...extra });
  const { sources } = await read({
    DescribeInstances: fleet(instance('i-1', 'p5.48xlarge', 'running', { CapacityReservationId: 'cr-odcr' })),
    DescribeCapacityReservations: ({ NextToken }) => (NextToken ? {
      CapacityReservations: [
        reservation('cr-missing', { AvailableInstanceCount: undefined, ReservationType: undefined }),
        reservation('cr-wrong', { AvailableInstanceCount: 9 }),
        reservation('cr-old', { State: 'expired' }), reservation('cr-cpu', { InstanceType: 'm5.large' }),
      ],
    } : {
      CapacityReservations: [
        reservation('cr-odcr'),
        reservation('cr-block', { ReservationType: 'capacity-block', InstanceType: 'trn1.32xlarge', State: 'scheduled', TotalInstanceCount: 2, AvailableInstanceCount: 0, StartDate: inDays(2), EndDate: inDays(3), EndDateType: 'limited' }),
      ],
      NextToken: 'two',
    }),
  }, { sources: ['ec2', 'reservations'] });
  const items = Object.fromEntries(sources.reservations.items.map(item => [item.id, item]));
  assert.deepEqual(Object.keys(items), ['cr-odcr', 'cr-block', 'cr-missing', 'cr-wrong']);
  assert.deepEqual(sources.reservations.excluded, { withoutAccelerators: 1, ended: 1 });
  assert.deepEqual([items['cr-odcr'].type, items['cr-odcr'].usedInstances, items['cr-odcr'].ec2Instances], ['default', 2, { total: 1, running: 1 }]);
  // Nothing is available before it starts, and nothing is used.
  assert.deepEqual([items['cr-block'].type, items['cr-block'].totalInstances, items['cr-block'].usedInstances], ['capacity-block', 2, null]);
  assert.deepEqual([items['cr-missing'].type, items['cr-missing'].availableInstances, items['cr-missing'].usedInstances], [null, null, null]);
  assert.equal(items['cr-wrong'].usedInstances, null);
  assert.equal(sources.reservations.summary.counts, 'reserved');
  assert.equal(sources.reservations.summary.byKind.gpu.devices, 9 * 8, 'the scheduled block is not held yet');
  assert.equal(sources.reservations.summary.byKind.trainium, undefined);
  assert.equal(sources.ec2.summary.byKind.gpu.devices, 8);
});

test('reservations: alerts under 7 days only while the end date matters', async () => {
  const cases = {
    soon: ['active', inDays(6.5), 'expires_soon', 6], limit: ['active', inDays(7), null, 7], scheduled: ['scheduled', inDays(3), 'expires_soon', 3],
    past: ['active', inDays(-0.1), 'ended', 0], open: ['active', undefined, null, null], unavailable: ['unavailable', inDays(1), null, null],
  };
  const { sources } = await read({
    DescribeCapacityReservations: () => ({
      CapacityReservations: Object.entries(cases).map(([id, [State, EndDate]]) => ({ CapacityReservationId: id, InstanceType: 'g5.xlarge', State, EndDate })),
    }),
  }, { sources: ['reservations'] });
  for (const item of sources.reservations.items) {
    assert.deepEqual([item.expiration.alert, item.expiration.daysLeft], cases[item.id].slice(2), item.id);
    assert.equal(item.ec2Instances, null, 'EC2 was not read');
  }
});

test('EKS: declared types and sizes, apart from the instances that exist', async () => {
  const groups = {
    gpu: { instanceTypes: ['g5.xlarge'], capacityType: 'SPOT', scalingConfig: { desiredSize: 3, minSize: 0, maxSize: 5 }, status: 'ACTIVE' },
    mixed: { instanceTypes: ['g5.xlarge', 'm5.large'], scalingConfig: { desiredSize: 1 } },
    template: { launchTemplate: { id: 'lt-1' }, amiType: 'CUSTOM' },
    web: { instanceTypes: ['m5.large'] },
  };
  const { sources } = await read({
    ListClusters: ({ nextToken }) => (nextToken ? { clusters: ['empty'] } : { clusters: ['demo'], nextToken: 'two' }),
    ListNodegroups: ({ clusterName, nextToken }) => {
      if (clusterName === 'empty') return { nodegroups: [] };
      return nextToken ? { nodegroups: ['template', 'web'] } : { nodegroups: ['gpu', 'mixed'], nextToken: 'two' };
    },
    DescribeNodegroup: ({ nodegroupName }) => ({ nodegroup: groups[nodegroupName] }),
    DescribeInstances: fleet(
      instance('i-1', 'g5.xlarge', 'running', { Tags: nodeTags('demo', 'gpu') }), instance('i-2', 'g5.xlarge', 'stopping', { Tags: nodeTags('demo', 'gpu') }),
      instance('i-3', 'g5.xlarge', 'running', { Tags: nodeTags('other', 'gpu') }), instance('i-4', 'g5.xlarge', 'running', { Tags: [{ Key: 'kubernetes.io/cluster/demo', Value: 'owned' }, { Key: 'karpenter.sh/nodepool', Value: 'gpu' }] }),
    ),
  }, { sources: ['ec2', 'eks'] });
  const items = byName(sources.eks.items);
  assert.deepEqual(Object.entries(items).map(([name, item]) => [name, item.acceleratorStatus]), [['gpu', 'accelerated'], ['mixed', 'possible'], ['template', 'unknown']]);
  assert.deepEqual([items.gpu.desiredInstances, items.gpu.ec2Instances], [3, { total: 2, running: 1 }]);
  assert.deepEqual([items.template.desiredInstances, items.template.launchTemplate, items.template.capacityType], [null, true, null]);
  assert.deepEqual([sources.eks.status, sources.eks.clusters, sources.eks.summary], ['ok', { total: 2, read: 2 }, null]);
  // The Karpenter node is seen as an instance of the cluster, without a managed node group.
  assert.deepEqual([sources.ec2.items[3].clusters, sources.ec2.items[3].nodegroup], [['demo'], null]);
});

test('EKS: what could not be read is unknown, and no cluster read is not an empty list', async () => {
  const partial = await read({
    ListClusters: () => ({ clusters: ['a', 'b'] }),
    ListNodegroups: input => (input.clusterName === 'b' ? denied('eks:ListNodegroups')() : { nodegroups: ['one', 'two', 'three'] }),
    DescribeNodegroup: ({ nodegroupName }) => (nodegroupName === 'two' ? denied('eks:DescribeNodegroup')() : { nodegroup: { instanceTypes: ['inf2.xlarge'] } }),
  }, { sources: ['eks'], limits: { nodegroups: 2 } });
  const { eks } = partial.sources;
  assert.deepEqual([eks.status, eks.truncated, eks.clusters], ['partial', true, { total: 2, read: 1 }]);
  assert.deepEqual(eks.items.map(item => [item.detail, item.acceleratorStatus, item.desiredInstances]), [['loaded', 'accelerated', null], ['unavailable', 'unknown', null], ['not_read', 'unknown', null]]);
  assert.deepEqual(partial.unavailable.map(item => [item.stage, item.affected, item.access.failedAction]), [['nodegroups', 1, 'eks:ListNodegroups'], ['detail', 1, 'eks:DescribeNodegroup']]);

  const none = await read({ ListClusters: () => ({ clusters: ['a'] }), ListNodegroups: denied('eks:ListNodegroups') }, { sources: ['eks', 'ec2'] });
  assert.deepEqual([none.sources.eks.status, none.sources.eks.items], ['unavailable', null]);
  assert.deepEqual([none.sources.ec2.status, none.sources.ec2.items], ['ok', []]);
});

test('SageMaker: only what uses instances, with its state, and no history', async () => {
  const calls = [];
  const { sources, unavailable } = await read({
    ListEndpoints: () => ({ Endpoints: ['chat', 'new', 'lost'].map(EndpointName => ({ EndpointName, EndpointStatus: EndpointName === 'new' ? 'Creating' : 'InService' })) }),
    DescribeEndpoint: ({ EndpointName }) => {
      if (EndpointName === 'lost') return denied('sagemaker:DescribeEndpoint')();
      return { EndpointStatus: EndpointName === 'new' ? 'Creating' : 'InService', EndpointConfigName: EndpointName, ProductionVariants: [{ VariantName: 'main', ...(EndpointName === 'chat' ? { CurrentInstanceCount: 2 } : {}) }] };
    },
    DescribeEndpointConfig: () => ({ ProductionVariants: [{ VariantName: 'main', InstanceType: 'ml.g5.12xlarge', InitialInstanceCount: 9 }] }),
    ListNotebookInstances: () => ({ NotebookInstances: [{ NotebookInstanceName: 'lab', NotebookInstanceStatus: 'Stopped', InstanceType: 'ml.g5.xlarge' }, { NotebookInstanceName: 'cpu', NotebookInstanceStatus: 'InService', InstanceType: 'ml.t3.medium' }] }),
    ListTrainingJobs: () => ({ TrainingJobSummaries: [{ TrainingJobName: 'now', TrainingJobStatus: 'InProgress' }, { TrainingJobName: 'done', TrainingJobStatus: 'Completed' }] }),
    DescribeTrainingJob: () => ({ ResourceConfig: { InstanceType: 'ml.trn1.32xlarge', InstanceCount: 2 } }),
  }, { sources: ['sagemaker'] }, calls);
  const { sagemaker } = sources;
  const items = byName(sagemaker.items);
  assert.deepEqual(Object.keys(items), ['chat', 'new', 'lost', 'lab', 'now']);
  assert.deepEqual(Object.values(items).map(item => item.active), [true, null, true, false, true]);
  assert.equal(items.chat.instances[0].accelerator.deviceCount, 4);
  assert.equal(items.new.instances[0].count, null, 'the initial count is not the current one');
  assert.deepEqual([items.lost.acceleratorStatus, items.lost.instances], ['unknown', null]);
  assert.deepEqual(sagemaker.excluded, { withoutAccelerators: 1, ended: 1 });
  assert.deepEqual([sagemaker.summary.byKind.gpu.devices, sagemaker.summary.byKind.trainium.devices, sagemaker.summary.complete], [8, 32, false]);
  assert.deepEqual(unavailable.map(item => [item.source, item.resource, item.stage, item.access.route]), [['sagemaker', 'endpoints', 'detail', 'GET /accelerators']]);
  assert.equal(calls.some(call => /Model|Domain|Space|Processing|Transform|Scal/.test(call.operation)), false);
});

test('SageMaker: over the limit of details, only what has no type yet is incomplete', async () => {
  const names = Array.from({ length: 51 }, (_, index) => `item-${index}`);
  const notebooks = { ListNotebookInstances: () => ({ NotebookInstances: names.map(name => ({ NotebookInstanceName: name, NotebookInstanceStatus: 'InService', InstanceType: 'ml.g5.xlarge' })) }) };
  const known = (await read(notebooks, { sources: ['sagemaker'] })).sources.sagemaker;
  assert.deepEqual([known.status, known.items[50].detail, known.summary.byKind.gpu.devices], ['ok', 'not_read', 51]);

  const endpoints = {
    ListEndpoints: () => ({ Endpoints: names.map(name => ({ EndpointName: name, EndpointStatus: 'InService' })) }),
    DescribeEndpoint: () => ({ EndpointStatus: 'InService', EndpointConfigName: 'config', ProductionVariants: [{ VariantName: 'main', CurrentInstanceCount: 1 }] }),
    DescribeEndpointConfig: () => ({ ProductionVariants: [{ VariantName: 'main', InstanceType: 'ml.g5.xlarge' }] }),
  };
  const cut = (await read(endpoints, { sources: ['sagemaker'] })).sources.sagemaker;
  assert.deepEqual([cut.status, cut.truncated, cut.items[50].acceleratorStatus, cut.summary.complete], ['partial', true, 'unknown', false]);
});

test('without DescribeInstanceTypes the catalog answers, and says so', async () => {
  const { sources, unavailable, instanceTypes } = await read({ DescribeInstances: fleet(instance('i-1', 'g5.xlarge')), DescribeInstanceTypes: denied('ec2:DescribeInstanceTypes') }, { sources: ['ec2'] });
  assert.deepEqual([sources.ec2.status, sources.ec2.items[0].accelerator.source, sources.ec2.items[0].accelerator.memoryMiB], ['ok', 'catalog', null]);
  assert.deepEqual(instanceTypes.fromCatalog, ['g5.xlarge']);
  assert.deepEqual(unavailable.map(item => [item.source, item.access.failedAction, item.access.route]), [['instanceTypes', 'ec2:DescribeInstanceTypes', 'GET /accelerators']]);
});

test('a source without permission is unavailable next to the others; with none left it fails', async () => {
  const { sources, unavailable } = await read({ DescribeCapacityReservations: denied('ec2:DescribeCapacityReservations') });
  assert.deepEqual(Object.keys(sources), SOURCE_NAMES);
  assert.deepEqual([sources.reservations.status, sources.reservations.items, sources.reservations.summary], ['unavailable', null, null]);
  assert.deepEqual(sources.reservations.actions, ['ec2:DescribeCapacityReservations']);
  assert.deepEqual(unavailable[0].access.policy.Statement[0].Action, ['ec2:DescribeCapacityReservations']);
  assert.deepEqual(['ec2', 'eks', 'sagemaker'].map(name => sources[name].status), ['ok', 'ok', 'ok']);

  await assert.rejects(read({ DescribeInstances: denied('ec2:DescribeInstances') }, { sources: ['ec2'] }), /not authorized/);
  for (const invalid of [[], ['ec2', 'secrets'], ['constructor']]) {
    await assert.rejects(read({}, { sources: invalid }), error => error.status === 400);
  }
});

test('every action is read only and is in the IAM catalog of the route', () => {
  const declared = [...new Set(Object.values(ACTIONS).flat())].sort();
  assert.ok(declared.every(action => /^(ec2|eks|sagemaker):(List|Describe)/.test(action)));
  assert.deepEqual(require('./awsIamCatalog.json')['GET /accelerators'], declared);
});
