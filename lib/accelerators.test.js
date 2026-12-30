'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const {
  parseInstanceType, fromInstanceTypeInfo, acceleratorsOfType, loadInstanceTypes,
  summarizeFleet, acceleratorsOfNode, summarizeNodeAccelerators,
} = require('./accelerators');

function fakeSdk(handler) {
  const calls = [];
  class DescribeInstanceTypesCommand { constructor(input) { this.input = input; } }
  class EC2Client {
    async send(command) {
      calls.push(command.input);
      return handler(command.input, calls.length);
    }
  }
  return { calls, sdk: pkg => { assert.equal(pkg, 'client-ec2'); return { EC2Client, DescribeInstanceTypesCommand }; } };
}

const TRN2 = {
  InstanceType: 'trn2.48xlarge',
  NeuronInfo: {
    NeuronDevices: [{ Name: 'Trainium2', Count: 16, CoreInfo: { Count: 8, Version: 3 }, MemoryInfo: { SizeInMiB: 98304 } }],
    TotalNeuronDeviceMemoryInMiB: 1572864,
  },
};
const G5 = {
  InstanceType: 'g5.12xlarge',
  GpuInfo: { Gpus: [{ Name: 'A10G', Manufacturer: 'NVIDIA', Count: 4, MemoryInfo: { SizeInMiB: 24576 } }], TotalGpuMemoryInMiB: 98304 },
};
const gpuInfo = (InstanceType, gpu, extra = {}) => fromInstanceTypeInfo({ InstanceType, GpuInfo: { Gpus: [gpu], ...extra } });

const node = (name, type, allocatable, capacity = allocatable) => ({
  metadata: { name, labels: type ? { 'node.kubernetes.io/instance-type': type } : {} },
  status: { allocatable, capacity },
});

test('SageMaker types are read as their EC2 equivalent and invalid ones are rejected', () => {
  assert.deepEqual(parseInstanceType('ml.g5.xlarge'), { type: 'g5.xlarge', family: 'g5', size: 'xlarge' });
  assert.equal(parseInstanceType('p6-b200.48xlarge').family, 'p6-b200');
  for (const value of ['', null, undefined, {}, 'g5', 'g5.xlarge; rm']) assert.equal(parseInstanceType(value), null);
});

// ── Catalog ──────────────────────────────────────────────────────────────────

test('the catalog has the devices per size of the AWS tables', () => {
  const sizes = {
    'trn1.2xlarge': 1, 'trn1.32xlarge': 16, 'trn2.3xlarge': 1, 'trn2.48xlarge': 16, 'trn2u.48xlarge': 16, 'trn3.48xlarge': 16,
    'inf2.xlarge': 1, 'inf2.8xlarge': 1, 'inf2.24xlarge': 6, 'inf2.48xlarge': 12,
    'p6-b200.48xlarge': 8, 'p6-b300.48xlarge': 8, 'p6e-gb200.36xlarge': 4,
    'g5.16xlarge': 1, 'g5.24xlarge': 4, 'g6.12xlarge': 4, 'g6e.48xlarge': 8,
    'g7.2xlarge': 1, 'g7.4xlarge': 1, 'g7.8xlarge': 1, 'g7.12xlarge': 2, 'g7.24xlarge': 4, 'g7.48xlarge': 8,
    'g7e.2xlarge': 1, 'g7e.12xlarge': 2, 'g7e.24xlarge': 4, 'g7e.48xlarge': 8,
  };
  for (const [type, count] of Object.entries(sizes)) {
    assert.equal(acceleratorsOfType(type).deviceCount, count, type);
    assert.equal(acceleratorsOfType(`ml.${type}`).deviceCount, count, `ml.${type}`);
  }
  assert.deepEqual(['g7.2xlarge', 'g7e.2xlarge', 'p6e-gb200.36xlarge'].map(type => acceleratorsOfType(type).model), ['RTX PRO 4500', 'RTX PRO 6000', 'B200']);
});

test('the catalog gives chip and physical cores, and says it does not know the memory', () => {
  const pick = type => { const a = acceleratorsOfType(type); return [a.status, a.kind, a.model, a.deviceCount, a.coreCount, a.missing, a.source]; };
  assert.deepEqual(pick('trn2.48xlarge'), ['accelerated', 'trainium', 'Trainium2', 16, 128, ['memoryMiB'], 'catalog']);
  assert.deepEqual(pick('ml.inf2.48xlarge'), ['accelerated', 'inferentia', 'Inferentia2', 12, 24, ['memoryMiB'], 'catalog']);
  assert.deepEqual(pick('ml.g5.12xlarge'), ['accelerated', 'gpu', 'A10G', 4, null, ['memoryMiB'], 'catalog']);
  // Cores per Trainium3 chip are not confirmed.
  assert.deepEqual(pick('trn3.48xlarge'), ['accelerated', 'trainium', 'Trainium3', 16, null, ['coreCount', 'memoryMiB'], 'catalog']);
});

test('fractional GPUs have a partition size, never a device count', () => {
  const sizes = { 'g6f.large': 0.125, 'g6f.xlarge': 0.125, 'g6f.2xlarge': 0.25, 'g6f.4xlarge': 0.5, 'gr6f.4xlarge': 0.5 };
  for (const [type, size] of Object.entries(sizes)) {
    const item = acceleratorsOfType(type);
    assert.deepEqual([item.kind, item.partitionSize, item.partitionCount, item.deviceCount], ['gpu', size, 1, null], type);
  }
  const unlisted = acceleratorsOfType('g6f.99xlarge');
  assert.deepEqual([unlisted.partitionSize, unlisted.deviceCount, unlisted.missing], [null, null, ['deviceCount', 'memoryMiB']]);
});

test('unknown is not zero', () => {
  const cpu = acceleratorsOfType('m7i.large');
  assert.deepEqual([cpu.status, cpu.deviceCount, cpu.missing], ['none', 0, []]);
  // m99 looks like a general purpose family, but the name alone proves nothing.
  for (const type of ['zz9.large', 'm99.large', 'mac2.metal', 'dl1.24xlarge', 'not a type', null, 'constructor.xlarge']) {
    const unknown = acceleratorsOfType(type);
    assert.deepEqual([unknown.status, unknown.deviceCount, unknown.source, unknown.missing], ['unknown', null, null, ['accelerator']], String(type));
  }
  // A new size or family keeps what is certain and leaves the count open.
  const size = acceleratorsOfType('g5.99xlarge');
  assert.deepEqual([size.status, size.model, size.deviceCount], ['accelerated', 'A10G', null]);
  const family = acceleratorsOfType('trn9.48xlarge');
  assert.deepEqual([family.status, family.kind, family.model, family.deviceCount], ['accelerated', 'trainium', null, null]);
});

// ── EC2 metadata ─────────────────────────────────────────────────────────────

test('EC2 data gives devices, cores and memory', () => {
  const trn = fromInstanceTypeInfo(TRN2);
  assert.deepEqual([trn.kind, trn.vendor, trn.deviceCount, trn.coreCount, trn.memoryMiB, trn.source, trn.missing], ['trainium', 'AWS', 16, 128, 1572864, 'ec2', []]);
  const g5 = fromInstanceTypeInfo(G5);
  assert.deepEqual([g5.kind, g5.vendor, g5.deviceCount, g5.memoryMiB, g5.missing], ['gpu', 'NVIDIA', 4, 98304, []]);
  // Without a total, memory is the sum of the devices.
  assert.equal(gpuInfo('g5.12xlarge', G5.GpuInfo.Gpus[0]).memoryMiB, 98304);
});

test('EC2 wins over the catalog', () => {
  const types = new Map([['g5.xlarge', gpuInfo('g5.xlarge', { Name: 'Other', Manufacturer: 'NVIDIA', Count: 3 })]]);
  const item = acceleratorsOfType('ml.g5.xlarge', types);
  assert.deepEqual([item.instanceType, item.model, item.deviceCount, item.source], ['ml.g5.xlarge', 'Other', 3, 'ec2']);
});

test('Trainium is Trainium in whatever section EC2 describes it', () => {
  const named = gpuInfo('trn3.48xlarge', { Name: 'Trainium3', Manufacturer: 'AWS', Count: 16 });
  assert.deepEqual([named.kind, named.vendor, named.deviceCount, named.missing], ['trainium', 'AWS', 16, ['coreCount', 'memoryMiB']]);
  // By name in a new family, and by family without a name.
  assert.equal(gpuInfo('zz9.48xlarge', { Name: 'Trainium3', Count: 16 }).kind, 'trainium');
  assert.equal(gpuInfo('trn3.48xlarge', { Count: 16 }).kind, 'trainium');
  assert.equal(fromInstanceTypeInfo({ InstanceType: 'inf2.xlarge', InferenceAcceleratorInfo: { Accelerators: [{ Name: 'Inferentia2', Count: 1 }] } }).kind, 'inferentia');
});

test('a type EC2 describes without accelerators is none only when its family is a CPU one', () => {
  const pick = InstanceType => { const a = fromInstanceTypeInfo({ InstanceType }); return [a.status, a.kind, a.deviceCount, a.source]; };
  assert.deepEqual(pick('m7i.large'), ['none', null, 0, 'ec2']);
  assert.deepEqual(pick('m99.large'), ['none', null, 0, 'ec2']);
  // The answer lacks what the family is known to have: the catalog fills in.
  assert.deepEqual(pick('trn3.48xlarge'), ['accelerated', 'trainium', 16, 'catalog']);
  assert.deepEqual(pick('g99.xlarge'), ['accelerated', 'gpu', null, 'catalog']);
  assert.deepEqual(pick('zz9.large'), ['unknown', null, null, null]);
});

test('chips described twice are counted once, and an empty section gives way to the other', () => {
  const Accelerators = [{ Name: 'Inferentia', Manufacturer: 'AWS', Count: 4 }];
  const both = fromInstanceTypeInfo({
    InstanceType: 'inf1.6xlarge',
    NeuronInfo: { NeuronDevices: [{ Name: 'Inferentia', Count: 4, CoreInfo: { Count: 4 } }] },
    InferenceAcceleratorInfo: { Accelerators },
  });
  assert.deepEqual([both.kind, both.deviceCount, both.coreCount, both.missing], ['inferentia', 4, 16, ['memoryMiB']]);
  const one = fromInstanceTypeInfo({ InstanceType: 'inf1.6xlarge', NeuronInfo: {}, InferenceAcceleratorInfo: { Accelerators } });
  assert.deepEqual([one.kind, one.deviceCount], ['inferentia', 4]);
});

test('missing or wrong EC2 values are unknown, not zero', () => {
  for (const Count of [undefined, null, 0, -1, 1.5, NaN, '4']) {
    const item = gpuInfo('g5.xlarge', { Name: 'A10G', Manufacturer: 'NVIDIA', Count, MemoryInfo: { SizeInMiB: 24576 } });
    assert.deepEqual([item.status, item.deviceCount, item.memoryMiB, item.missing], ['accelerated', null, null, ['deviceCount', 'memoryMiB']], String(Count));
  }
  // One of two devices without a count: the sum is unknown, not partial.
  const partial = fromInstanceTypeInfo({ InstanceType: 'g9.xlarge', GpuInfo: { Gpus: [{ Name: 'A', Count: 2 }, { Name: 'B' }] } });
  assert.deepEqual([partial.model, partial.deviceCount], ['A + B', null]);
  for (const GpuInfo of [{}, { Gpus: null }, { Gpus: 'x' }, { Gpus: [null] }]) {
    const empty = fromInstanceTypeInfo({ InstanceType: 'g9.xlarge', GpuInfo });
    assert.deepEqual([empty.status, empty.kind, empty.deviceCount], ['accelerated', 'gpu', null]);
  }
  for (const info of [undefined, null, {}, { InstanceType: 'x' }]) assert.equal(fromInstanceTypeInfo(info).status, 'unknown');
});

test('other accelerators are not GPUs', () => {
  const gaudi = gpuInfo('dl1.24xlarge', { Name: 'Gaudi HL-205', Manufacturer: 'Habana', Count: 8 });
  assert.deepEqual([gaudi.kind, gaudi.deviceCount], ['other', 8]);
  const fpga = fromInstanceTypeInfo({ InstanceType: 'f2.6xlarge', FpgaInfo: {} });
  assert.deepEqual([fpga.status, fpga.kind, fpga.deviceCount], ['accelerated', 'other', null]);
});

test('a fraction of a GPU is not a device, even when EC2 counts it as one', () => {
  const described = gpuInfo('g6f.large', { Name: 'L4', Manufacturer: 'NVIDIA', Count: 1, LogicalGpuCount: 1, GpuPartitionSize: 0.125 }, { TotalGpuMemoryInMiB: 2861 });
  assert.deepEqual([described.deviceCount, described.partitionSize, described.partitionCount, described.missing], [null, 0.125, 1, []]);
  // Without the partition size, the catalog knows the family is fractional.
  const bare = gpuInfo('g6f.2xlarge', { Name: 'L4', Manufacturer: 'NVIDIA', Count: 1 });
  assert.deepEqual([bare.deviceCount, bare.partitionSize, bare.partitionCount], [null, 0.25, 1]);
  const uncounted = gpuInfo('g6f.large', { Name: 'L4', Count: 0, GpuPartitionSize: 0.125 });
  assert.deepEqual([uncounted.partitionCount, uncounted.missing], [null, ['partitionCount', 'memoryMiB']]);
  // Mixed with a whole GPU there is no single answer: unknown, not a guess.
  const mixed = fromInstanceTypeInfo({ InstanceType: 'g9.xlarge', GpuInfo: { Gpus: [{ Name: 'L4', Count: 1, GpuPartitionSize: 0.5 }, { Name: 'L4', Count: 1, GpuPartitionSize: 1 }] } });
  assert.deepEqual([mixed.deviceCount, mixed.partitionSize, mixed.missing], [null, null, ['deviceCount', 'memoryMiB']]);
  // A whole GPU has partition size 1.
  const whole = gpuInfo('g6.xlarge', { Name: 'L4', Manufacturer: 'NVIDIA', Count: 1, LogicalGpuCount: 1, GpuPartitionSize: 1 });
  assert.deepEqual([whole.deviceCount, whole.partitionSize], [1, null]);
});

// Checks the field names against the types of the SDK in node_modules, without any AWS call.
test('the installed EC2 SDK has the fields that are read', t => {
  let folder;
  try {
    folder = path.join(path.dirname(require.resolve('@aws-sdk/client-ec2')), '../dist-types/models');
  } catch { /* not installed */ }
  if (!folder || !fs.existsSync(folder)) return t.skip('@aws-sdk/client-ec2 types are not installed');
  const source = fs.readdirSync(folder).filter(name => name.endsWith('.d.ts'))
    .map(name => fs.readFileSync(path.join(folder, name), 'utf8')).join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '');
  const expected = {
    InstanceTypeInfo: ['InstanceType', 'GpuInfo', 'NeuronInfo', 'InferenceAcceleratorInfo', 'FpgaInfo', 'MediaAcceleratorInfo'],
    GpuInfo: ['Gpus', 'TotalGpuMemoryInMiB'],
    GpuDeviceInfo: ['Name', 'Manufacturer', 'Count', 'LogicalGpuCount', 'GpuPartitionSize', 'MemoryInfo'],
    GpuDeviceMemoryInfo: ['SizeInMiB'],
    NeuronInfo: ['NeuronDevices', 'TotalNeuronDeviceMemoryInMiB'],
    NeuronDeviceInfo: ['Name', 'Count', 'CoreInfo', 'MemoryInfo'],
    NeuronDeviceCoreInfo: ['Count'],
    NeuronDeviceMemoryInfo: ['SizeInMiB'],
    InferenceAcceleratorInfo: ['Accelerators', 'TotalInferenceMemoryInMiB'],
    InferenceDeviceInfo: ['Name', 'Manufacturer', 'Count', 'MemoryInfo'],
    InferenceDeviceMemoryInfo: ['SizeInMiB'],
  };
  const absent = Object.entries(expected).flatMap(([name, fields]) => {
    const body = source.match(new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`))?.[1] || '';
    return fields.filter(field => !new RegExp(`\\b${field}\\??:`).test(body)).map(field => `${name}.${field}`);
  });
  assert.deepEqual(absent, []);
});

// ── Reading from EC2 ─────────────────────────────────────────────────────────

test('loadInstanceTypes deduplicates, follows pages and names what EC2 did not return', async () => {
  const { sdk, calls } = fakeSdk(input => (input.NextToken ? { InstanceTypes: [G5, null, {}] } : { InstanceTypes: [TRN2], NextToken: 'next' }));
  const { types, notReturned, truncated, unavailable, requests } = await loadInstanceTypes({}, ['ml.g5.12xlarge', 'g5.12xlarge', 'trn2.48xlarge', 'inf2.xlarge', 'bad'], { sdk });
  assert.deepEqual(calls[0].Filters, [{ Name: 'instance-type', Values: ['g5.12xlarge', 'inf2.xlarge', 'trn2.48xlarge'] }]);
  assert.equal(calls[1].NextToken, 'next');
  assert.deepEqual([notReturned, truncated, unavailable, requests], [['inf2.xlarge'], false, [], 2]);
  const sagemaker = acceleratorsOfType('ml.g5.12xlarge', types);
  assert.deepEqual([sagemaker.instanceType, sagemaker.source, sagemaker.memoryMiB], ['ml.g5.12xlarge', 'ec2', 98304]);
  assert.equal(acceleratorsOfType('inf2.xlarge', types).source, 'catalog');
});

test('loadInstanceTypes sends batches of 100, nothing for an empty list, and stops at the page limit', async () => {
  const { sdk, calls } = fakeSdk(() => ({ InstanceTypes: [] }));
  await loadInstanceTypes({}, Array.from({ length: 101 }, (_, i) => `g5.${i}xlarge`), { sdk });
  assert.deepEqual(calls.map(input => input.Filters[0].Values.length), [100, 1]);
  assert.equal((await loadInstanceTypes({}, [], { sdk })).requests, 0);
  const endless = await loadInstanceTypes({}, ['g5.xlarge'], { sdk: fakeSdk(() => ({ NextToken: 'again' })).sdk });
  assert.deepEqual([endless.truncated, endless.requests, endless.notReturned], [true, 20, ['g5.xlarge']]);
});

test('without permission the catalog answers and the missing action is reported', async () => {
  const { sdk } = fakeSdk(() => { throw Object.assign(new Error('You are not authorized to perform this operation.'), { name: 'UnauthorizedOperation' }); });
  const { types, notReturned, unavailable } = await loadInstanceTypes({}, ['g5.xlarge'], { sdk });
  assert.equal(unavailable[0].error.kind, 'denied');
  assert.deepEqual(unavailable[0].access.actions, ['ec2:DescribeInstanceTypes']);
  assert.deepEqual(notReturned, ['g5.xlarge']);
  assert.equal(acceleratorsOfType('g5.xlarge', types).deviceCount, 1);
});

test('a page that fails keeps the types already read', async () => {
  const { sdk } = fakeSdk(input => {
    if (input.NextToken) throw new Error('throttled');
    return { InstanceTypes: [G5], NextToken: 'next' };
  });
  const { types, notReturned, unavailable } = await loadInstanceTypes({}, ['g5.12xlarge', 'trn2.48xlarge'], { sdk });
  assert.deepEqual([[...types.keys()], notReturned, unavailable.length], [['g5.12xlarge'], ['trn2.48xlarge'], 1]);
});

// ── Fleets ───────────────────────────────────────────────────────────────────

test('a fleet keeps unknown types apart and says when a total is incomplete', () => {
  const summary = summarizeFleet([
    { instanceType: 'g5.12xlarge', count: 2 }, { instanceType: 'g5.99xlarge' },
    { instanceType: 'trn1.2xlarge', count: 3 }, { instanceType: 'inf2.xlarge', count: null },
    { instanceType: 'm5.large', count: 5 }, { instanceType: 'zz9.large' },
  ]);
  assert.deepEqual(summary, {
    complete: false,
    byKind: {
      gpu: { instances: 3, complete: false, devices: 8, partitions: {} },
      trainium: { instances: 3, complete: true, devices: 3, partitions: {} },
      inferentia: { instances: 0, complete: false, devices: 0, partitions: {} },
    },
    none: { instances: 5, complete: true },
    unknown: { instances: 1, complete: true },
  });
});

test('fractions are counted by size and do not add up to devices', () => {
  const summary = summarizeFleet([
    { instanceType: 'g6f.large', count: 8 }, { instanceType: 'ml.g6f.4xlarge', count: 2 }, { instanceType: 'g6.xlarge' },
  ]);
  assert.deepEqual(summary.byKind.gpu, { instances: 11, complete: true, devices: 1, partitions: { 0.125: 8, 0.5: 2 } });
  assert.equal(summary.complete, true);
});

test('one unknown type or a wrong count makes the fleet incomplete; stopped at zero does not', () => {
  assert.equal(summarizeFleet([{ instanceType: 'zz9.large' }]).complete, false);
  for (const count of [-1, 1.5, NaN, '2']) assert.equal(summarizeFleet([{ instanceType: 'm5.large', count }]).complete, false, String(count));
  assert.equal(summarizeFleet([{ instanceType: 'g5.99xlarge', count: 0 }, { instanceType: 'm5.large' }]).complete, true);
  assert.equal(summarizeFleet([]).complete, true);
});

// ── Kubernetes ───────────────────────────────────────────────────────────────

test('a node tells its hardware from what it offers to pods', () => {
  const scheduling = (...args) => acceleratorsOfNode(node('n', ...args)).scheduling;
  assert.equal(scheduling('g5.xlarge', { cpu: '4', 'nvidia.com/gpu': '1' }), 'allocatable');
  assert.equal(scheduling('g5.xlarge', { 'nvidia.com/gpu': '0' }, { 'nvidia.com/gpu': '1' }), 'zero');
  assert.equal(scheduling('g5.xlarge', { cpu: '4' }), 'not_advertised');
  assert.equal(scheduling('trn3.48xlarge', { cpu: '192' }), 'not_advertised');
  assert.equal(scheduling('m5.large', { cpu: '2' }), 'none');
  assert.equal(scheduling(null, { cpu: '2' }), 'unknown');
  // On-premises node: no instance type, but the plugin advertises the GPU.
  assert.equal(scheduling(null, { 'nvidia.com/mig-1g.5gb': '7' }), 'allocatable');
});

test('a node with missing or wrong data is unknown', () => {
  const scheduling = (...args) => acceleratorsOfNode(node('n', ...args)).scheduling;
  assert.equal(scheduling('g5.xlarge', { 'nvidia.com/gpu': 'many' }), 'unknown');
  assert.equal(scheduling('g5.xlarge', { cpu: '4' }, { 'nvidia.com/gpu': '1' }), 'unknown');
  assert.equal(scheduling('g5.xlarge', undefined), 'unknown');
  assert.equal(scheduling('g5.xlarge', {}), 'unknown');
  for (const value of [undefined, null, {}]) {
    const item = acceleratorsOfNode(value);
    assert.deepEqual([item.name, item.hardware.status, item.resources, item.scheduling], [null, 'unknown', [], 'unknown']);
  }
});

test('what a node offers does not change what its hardware is, nor says what is in use', () => {
  // Time-slicing: one GPU offered as four.
  const item = acceleratorsOfNode(node('n', 'g5.xlarge', { 'nvidia.com/gpu': '4' }));
  assert.equal(item.hardware.deviceCount, 1);
  assert.deepEqual(item.resources, [{ name: 'nvidia.com/gpu', kind: 'gpu', unit: 'device', capacity: 4, allocatable: 4 }]);
});

test('node totals are per resource: Neuron devices and cores are not added up', () => {
  const { resources, scheduling } = summarizeNodeAccelerators([
    node('a', 'inf2.xlarge', { 'aws.amazon.com/neuron': '1', 'aws.amazon.com/neuroncore': '2' }),
    node('b', 'inf2.24xlarge', { 'aws.amazon.com/neuron': '6', 'aws.amazon.com/neuroncore': 'x' }),
    node('c', 'm5.large', { cpu: '2' }),
  ]);
  assert.deepEqual(resources, [
    { name: 'aws.amazon.com/neuron', kind: 'neuron', unit: 'device', nodes: 2, capacity: 7, allocatable: 7 },
    { name: 'aws.amazon.com/neuroncore', kind: 'neuron', unit: 'core', nodes: 2, capacity: null, allocatable: null },
  ]);
  assert.deepEqual(scheduling, { allocatable: 2, zero: 0, not_advertised: 0, none: 1, unknown: 0 });
});
