'use strict';

// Accelerators (Trainium, Inferentia, GPU) of EC2 instance types and Kubernetes
// nodes (#218). Three sources, from most to least reliable:
//
//   ec2      DescribeInstanceTypes: devices, cores and memory.
//   catalog  The tables below: chip, devices and cores, never memory.
//   none     Nothing is known about the type: status 'unknown'.
//
// Unknown is never reported as zero: `deviceCount` is 0 only when the type is
// known to have no accelerator, and `missing` names what KUA could not tell.
// SageMaker types ("ml.g5.xlarge") are read as their EC2 equivalent.
//
// This is what the hardware is, not how much of it is in use: neither EC2 nor a
// node's allocatable resources say that.
//
// Costs: DescribeInstanceTypes has no per-call charge. Everything else is pure.
//
// Catalog references:
//   https://docs.aws.amazon.com/ec2/latest/instancetypes/ac.html
//   https://awsdocs-neuron.readthedocs-hosted.com/en/v2.34.1/platforms/arch/neuron-hardware/trn2-arch.html

const { classifyAwsError, buildAccessRequest } = require('./awsAccess');
const { settle } = require('./awsActivity');

const TYPES_PER_REQUEST = 100;
const MAX_PAGES = 20;
const ACTIONS = { instanceTypes: ['ec2:DescribeInstanceTypes'] };

const INSTANCE_TYPE_RE = /^(?:ml\.)?([a-z][a-z0-9-]*)\.([a-z0-9-]+)$/;

const ONE_GPU_TO_16X = { xlarge: 1, '2xlarge': 1, '4xlarge': 1, '8xlarge': 1, '16xlarge': 1 };
const G7_SIZES = { '2xlarge': 1, '4xlarge': 1, '8xlarge': 1, '12xlarge': 2, '24xlarge': 4, '48xlarge': 8 };
const gpu = (model, sizes = {}, vendor = 'NVIDIA') => ({ kind: 'gpu', vendor, model, sizes });
const neuron = (kind, model, coresPerDevice, sizes = {}) => ({ kind, vendor: 'AWS', model, coresPerDevice, sizes });
/** Families whose instances get a fraction of one GPU: `partitions` instead of `sizes`. */
const fractionalGpu = (model, partitions) => ({ kind: 'gpu', vendor: 'NVIDIA', model, sizes: {}, partitions });

// Devices per size. A size that is not listed keeps the chip with an unknown count.
const FAMILIES = {
  trn1: neuron('trainium', 'Trainium', 2, { '2xlarge': 1, '32xlarge': 16 }),
  trn1n: neuron('trainium', 'Trainium', 2, { '32xlarge': 16 }),
  trn2: neuron('trainium', 'Trainium2', 8, { '3xlarge': 1, '48xlarge': 16 }),
  trn2u: neuron('trainium', 'Trainium2', 8, { '48xlarge': 16 }),
  trn3: neuron('trainium', 'Trainium3', null, { '48xlarge': 16 }), // cores per chip not confirmed
  inf1: neuron('inferentia', 'Inferentia', 4, { xlarge: 1, '2xlarge': 1, '6xlarge': 4, '24xlarge': 16 }),
  inf2: neuron('inferentia', 'Inferentia2', 2, { xlarge: 1, '8xlarge': 1, '24xlarge': 6, '48xlarge': 12 }),
  p3: gpu('V100', { '2xlarge': 1, '8xlarge': 4, '16xlarge': 8 }),
  p3dn: gpu('V100', { '24xlarge': 8 }),
  p4d: gpu('A100', { '24xlarge': 8 }),
  p4de: gpu('A100', { '24xlarge': 8 }),
  p5: gpu('H100', { '4xlarge': 1, '48xlarge': 8 }),
  p5e: gpu('H200', { '48xlarge': 8 }),
  p5en: gpu('H200', { '48xlarge': 8 }),
  'p6-b200': gpu('B200', { '48xlarge': 8 }),
  'p6-b300': gpu('B300', { '48xlarge': 8 }),
  'p6e-gb200': gpu('B200', { '36xlarge': 4 }),
  g4dn: gpu('T4', { ...ONE_GPU_TO_16X, '12xlarge': 4, metal: 8 }),
  g4ad: gpu('Radeon Pro V520', { xlarge: 1, '2xlarge': 1, '4xlarge': 1, '8xlarge': 2, '16xlarge': 4 }, 'AMD'),
  g5: gpu('A10G', { ...ONE_GPU_TO_16X, '12xlarge': 4, '24xlarge': 4, '48xlarge': 8 }),
  g5g: gpu('T4g', { xlarge: 1, '2xlarge': 1, '4xlarge': 1, '8xlarge': 1, '16xlarge': 2, metal: 2 }),
  g6: gpu('L4', { ...ONE_GPU_TO_16X, '12xlarge': 4, '24xlarge': 4, '48xlarge': 8 }),
  g6e: gpu('L40S', { ...ONE_GPU_TO_16X, '12xlarge': 4, '24xlarge': 4, '48xlarge': 8 }),
  g6f: fractionalGpu('L4', { large: 0.125, xlarge: 0.125, '2xlarge': 0.25, '4xlarge': 0.5 }),
  gr6: gpu('L4', { '4xlarge': 1, '8xlarge': 1 }),
  gr6f: fractionalGpu('L4', { '4xlarge': 0.5 }),
  g7: gpu('RTX PRO 4500', G7_SIZES),
  g7e: gpu('RTX PRO 6000', G7_SIZES),
};

// Families newer than the table: only the kind is certain.
const KIND_BY_PREFIX = [
  [/^trn\d/, 'trainium', 'AWS'],
  [/^inf\d/, 'inferentia', 'AWS'],
  [/^(?:p|g|gr)\d/, 'gpu', null],
];

// Families known to have no accelerator. One that is missing here is unknown.
const CPU_FAMILIES = new Set(`
  a1 c1 c3 c4 c5 c5a c5ad c5d c5n c6a c6g c6gd c6gn c6i c6id c6in c7a c7g c7gd c7gn c7i c7i-flex c8g c8gd c8gn c8i c8i-flex
  d2 d3 d3en h1 hpc6a hpc6id hpc7a hpc7g i2 i3 i3en i4g i4i i7i i7ie i8g im4gn is4gen
  m1 m2 m3 m4 m5 m5a m5ad m5d m5dn m5n m5zn m6a m6g m6gd m6i m6id m6idn m6in m7a m7g m7gd m7i m7i-flex m8g m8gd m8i m8i-flex
  r3 r4 r5 r5a r5ad r5b r5d r5dn r5n r6a r6g r6gd r6i r6id r6idn r6in r7a r7g r7gd r7i r7iz r8g r8gd r8gn r8i r8i-flex
  t1 t2 t3 t3a t4g x1 x1e x2gd x2idn x2iedn x2iezn x8g z1d
`.trim().split(/\s+/));
// Newer general purpose, compute, memory, storage and HPC families. The name is
// not enough: it only backs an EC2 answer that describes no accelerator.
const CPU_FAMILY_RE = /^(?:[acdhimrtxz]\d|i[ms]\d|hpc\d|u-\d|u7)/;

/** "ml.g5.xlarge" → { type: 'g5.xlarge', family: 'g5', size: 'xlarge' }; null when it is not a type. */
function parseInstanceType(value) {
  const match = String(value || '').trim().toLowerCase().match(INSTANCE_TYPE_RE);
  return match ? { type: `${match[1]}.${match[2]}`, family: match[1], size: match[2] } : null;
}

function result(instanceType, fields = {}) {
  return {
    instanceType: instanceType || null,
    status: 'unknown', // 'accelerated' | 'none' | 'unknown'
    kind: null, // 'trainium' | 'inferentia' | 'gpu' | 'other' (another accelerator, or not identified)
    vendor: null,
    model: null,
    deviceCount: null, // whole devices; null for a fraction of a GPU
    partitionSize: null, // fraction of one GPU (0.125) when the type has less than one
    partitionCount: null, // how many of those fractions it has
    coreCount: null, // physical NeuronCores: the logical ones depend on how Neuron is configured
    memoryMiB: null, // total accelerator memory
    source: null, // 'ec2' | 'catalog'
    missing: ['accelerator'], // what could not be told; empty when nothing is missing
    ...fields,
  };
}

function none(instanceType, source) {
  return result(instanceType, { status: 'none', deviceCount: 0, coreCount: 0, memoryMiB: 0, source, missing: [] });
}

function accelerated(instanceType, fields) {
  const item = result(instanceType, { status: 'accelerated', ...fields });
  const isNeuron = item.kind === 'trainium' || item.kind === 'inferentia';
  item.missing = [
    item.model == null && 'model',
    item.partitionSize == null && item.deviceCount == null && 'deviceCount',
    item.partitionSize != null && item.partitionCount == null && 'partitionCount',
    isNeuron && item.coreCount == null && 'coreCount',
    item.memoryMiB == null && 'memoryMiB',
  ].filter(Boolean);
  return item;
}

/** A whole number above zero, or null: an accelerator described with 0 devices is bad data, not zero. */
const positive = value => (Number.isSafeInteger(value) && value > 0 ? value : null);

/** Product or sum of known values; null when one of them is missing. */
const multiply = (a, b) => (a == null || b == null ? null : a * b);
function sumKnown(values) {
  return values.length && values.every(value => value != null) ? values.reduce((total, value) => total + value, 0) : null;
}

const joinNames = values => [...new Set(values.filter(Boolean))].join(' + ') || null;

function familyEntry(family) {
  return Object.hasOwn(FAMILIES, family) ? FAMILIES[family] : null;
}

/** The kind by the chip's name, then by family, then by vendor: Trainium is not a GPU even inside GpuInfo. */
function chipKind({ model, vendor, family }) {
  if (/trainium/i.test(model || '')) return 'trainium';
  if (/inferentia/i.test(model || '')) return 'inferentia';
  const byFamily = KIND_BY_PREFIX.find(([re]) => re.test(family))?.[1] || null;
  if (byFamily === 'trainium' || byFamily === 'inferentia') return byFamily;
  if (vendor) return /nvidia|amd|advanced micro/i.test(vendor) ? 'gpu' : 'other';
  return byFamily || 'other';
}

/** What the catalog and the family name say; null when they say nothing. */
function fromCatalog(instanceType, { family, size }) {
  const known = familyEntry(family);
  if (known) {
    const deviceCount = Object.hasOwn(known.sizes, size) ? known.sizes[size] : null;
    const partitionSize = known.partitions && Object.hasOwn(known.partitions, size) ? known.partitions[size] : null;
    return accelerated(instanceType, {
      kind: known.kind,
      vendor: known.vendor,
      model: known.model,
      deviceCount,
      partitionSize,
      partitionCount: partitionSize == null ? null : 1,
      coreCount: multiply(deviceCount, known.coresPerDevice ?? null),
      source: 'catalog',
    });
  }
  const guess = KIND_BY_PREFIX.find(([re]) => re.test(family));
  return guess ? accelerated(instanceType, { kind: guess[1], vendor: guess[2], source: 'catalog' }) : null;
}

/** The accelerator sections of an InstanceTypeInfo, in the order they are preferred. */
function describedSections(info) {
  return [
    [info.NeuronInfo, 'NeuronDevices', 'TotalNeuronDeviceMemoryInMiB'],
    [info.InferenceAcceleratorInfo, 'Accelerators', 'TotalInferenceMemoryInMiB'],
    [info.GpuInfo, 'Gpus', 'TotalGpuMemoryInMiB'],
  ].filter(([section]) => section).map(([section, list, total]) => ({
    devices: (Array.isArray(section[list]) ? section[list] : []).map(device => device || {}),
    totalMemory: positive(section[total]),
    neuron: section === info.NeuronInfo,
  }));
}

/** Fraction of a GPU: what EC2 says, else what the catalog knows of the type. */
function partitionFields(devices, { family, size }) {
  const isFraction = value => value > 0 && value < 1;
  const sizes = [...new Set(devices.map(device => device.GpuPartitionSize))];
  const described = sizes.some(isFraction);
  const partitions = familyEntry(family)?.partitions;
  if (!described && !partitions) return null;
  const fromTable = partitions && Object.hasOwn(partitions, size) ? partitions[size] : null;
  // Fractions of different sizes, or mixed with whole GPUs, cannot be told with one number.
  const fromEc2 = sizes.length === 1 ? sizes[0] : null;
  const partitionSize = described ? fromEc2 : fromTable;
  const partitionCount = partitionSize == null ? null : sumKnown(devices.map(device => positive(device.LogicalGpuCount) ?? positive(device.Count)));
  return { deviceCount: null, partitionSize, partitionCount };
}

/** Accelerators of one InstanceTypeInfo from DescribeInstanceTypes. */
function fromInstanceTypeInfo(info) {
  const type = info?.InstanceType;
  const parsed = parseInstanceType(type);
  if (!parsed) return result(type);

  // A type may describe the same chips in two sections: only one is read.
  const sections = describedSections(info);
  const section = sections.find(item => item.devices.length) || sections[0];
  if (section) {
    const { devices } = section;
    const model = joinNames(devices.map(device => device.Name));
    const vendor = joinNames(devices.map(device => device.Manufacturer));
    const kind = chipKind({ model, vendor: section.neuron ? 'AWS' : vendor, family: parsed.family });
    const isNeuron = kind === 'trainium' || kind === 'inferentia';
    return accelerated(type, {
      kind,
      vendor: section.neuron || isNeuron ? 'AWS' : vendor,
      model,
      deviceCount: sumKnown(devices.map(device => positive(device.Count))),
      coreCount: isNeuron ? sumKnown(devices.map(device => multiply(positive(device.Count), positive(device.CoreInfo?.Count)))) : null,
      memoryMiB: section.totalMemory ?? sumKnown(devices.map(device => multiply(positive(device.Count), positive(device.MemoryInfo?.SizeInMiB)))),
      source: 'ec2',
      ...(kind === 'gpu' ? partitionFields(devices, parsed) : null),
    });
  }
  if (info.FpgaInfo || info.MediaAcceleratorInfo) return accelerated(type, { kind: 'other', source: 'ec2' });

  // Nothing described. That is not proof of "none" for a family known to have
  // accelerators, or for one KUA does not know: the SDK drops fields it does not know.
  const catalog = fromCatalog(type, parsed);
  if (catalog) return catalog;
  return CPU_FAMILIES.has(parsed.family) || CPU_FAMILY_RE.test(parsed.family) ? none(type, 'ec2') : result(type);
}

/**
 * Accelerators of an instance type. `types` is the Map loadInstanceTypes
 * returns; a type that is not in it falls back to the catalog.
 */
function acceleratorsOfType(instanceType, types = null) {
  const parsed = parseInstanceType(instanceType);
  if (!parsed) return result(instanceType);
  const loaded = types?.get(parsed.type);
  if (loaded) return { ...loaded, instanceType };
  return fromCatalog(instanceType, parsed)
    || (CPU_FAMILIES.has(parsed.family) ? none(instanceType, 'catalog') : result(instanceType));
}

function defaultSdk(pkg) {
  return require(`@aws-sdk/${pkg}`);
}

/**
 * Reads the given instance types from EC2. Never throws for an AWS error: the
 * types it could not read are in `notReturned` (also the ones the region does
 * not offer), acceleratorsOfType uses the catalog for them, and the reason of a
 * failure is in `unavailable`.
 * Returns { types: Map, notReturned: [type], truncated, unavailable: [{ source, error, access }], requests }.
 */
async function loadInstanceTypes(cfg, instanceTypes, { sdk = defaultSdk, beforeRequest = () => {} } = {}) {
  const names = [...new Set((instanceTypes || []).map(value => parseInstanceType(value)?.type).filter(Boolean))].sort();
  const output = { types: new Map(), notReturned: names, truncated: false, unavailable: [], requests: 0 };
  if (!names.length) return output;
  const ec2 = sdk('client-ec2');
  const client = new ec2.EC2Client(cfg);

  async function readBatch(values) {
    // A filter, not InstanceTypes: one name EC2 does not know would fail the whole request.
    const Filters = [{ Name: 'instance-type', Values: values }];
    let NextToken;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      beforeRequest({ operation: 'DescribeInstanceTypes' });
      output.requests += 1;
      const response = await client.send(new ec2.DescribeInstanceTypesCommand({ Filters, ...(NextToken ? { NextToken } : {}) }));
      for (const info of response.InstanceTypes || []) {
        const parsed = parseInstanceType(info?.InstanceType);
        if (parsed) output.types.set(parsed.type, fromInstanceTypeInfo(info));
      }
      NextToken = response.NextToken;
      if (!NextToken) return;
    }
    output.truncated = true;
  }

  for (let start = 0; start < names.length; start += TYPES_PER_REQUEST) {
    const batch = await settle(readBatch(names.slice(start, start + TYPES_PER_REQUEST)));
    if (!batch.ok) {
      const error = classifyAwsError(batch.error);
      output.unavailable.push({ source: 'instanceTypes', error, access: buildAccessRequest({ error, route: 'instanceTypes', catalog: ACTIONS }) });
      break;
    }
  }
  output.notReturned = names.filter(name => !output.types.has(name));
  return output;
}

/**
 * Adds up instances: [{ instanceType, count }] (count defaults to 1; null means
 * unknown). `instances` and `devices` are what is known; `complete: false` says
 * the real total may be higher. Fractions of a GPU are counted by size in
 * `partitions` ({ '0.125': 2 }), never as devices. Instances whose type is
 * unknown are counted apart and make the whole summary incomplete, since they
 * may have accelerators. The caller filters by state.
 */
function summarizeFleet(items = [], types = null) {
  const bucket = () => ({ instances: 0, complete: true });
  const summary = { complete: true, byKind: {}, none: bucket(), unknown: bucket() };
  for (const { instanceType, count = 1 } of items) {
    const accelerator = acceleratorsOfType(instanceType, types);
    let target = summary[accelerator.status];
    if (accelerator.status === 'accelerated') {
      target = summary.byKind[accelerator.kind] ||= { ...bucket(), devices: 0, partitions: {} };
    }
    if (!Number.isSafeInteger(count) || count < 0) {
      target.complete = false;
      continue;
    }
    target.instances += count;
    if (accelerator.status !== 'accelerated' || count === 0) continue;
    const { deviceCount, partitionSize, partitionCount } = accelerator;
    if (deviceCount != null) target.devices += deviceCount * count;
    else if (partitionSize != null && partitionCount != null) {
      target.partitions[partitionSize] = (target.partitions[partitionSize] || 0) + partitionCount * count;
    } else target.complete = false;
  }
  summary.complete = summary.unknown.instances === 0
    && [summary.none, summary.unknown, ...Object.values(summary.byKind)].every(item => item.complete);
  return summary;
}

// ── Kubernetes nodes ─────────────────────────────────────────────────────────

/**
 * Extended resources the NVIDIA, AMD and Neuron device plugins advertise. The
 * unit is what the plugin offers, not a count of chips: with time-slicing
 * nvidia.com/gpu may exceed the GPUs of the node, and neuroncore may count
 * logical cores.
 */
function describeResource(name) {
  if (name === 'nvidia.com/gpu' || name === 'amd.com/gpu') return { kind: 'gpu', unit: 'device' };
  if (name === 'nvidia.com/gpu.shared') return { kind: 'gpu', unit: 'shared' };
  if (name.startsWith('nvidia.com/mig-')) return { kind: 'gpu', unit: 'partition' };
  if (name === 'aws.amazon.com/neuron' || name === 'aws.amazon.com/neurondevice') return { kind: 'neuron', unit: 'device' };
  if (name === 'aws.amazon.com/neuroncore') return { kind: 'neuron', unit: 'core' };
  return null;
}

/** Extended resources are whole numbers; anything else is unknown (null), not 0. */
function parseCount(value) {
  const count = /^\d+$/.test(String(value ?? '')) ? Number(value) : null;
  return Number.isSafeInteger(count) ? count : null;
}

/**
 * Accelerators of a Kubernetes node: what its instance type has (`hardware`)
 * and what the node offers to pods (`resources`). `scheduling`:
 *   allocatable     the node offers at least one unit; pods may already hold it
 *   zero            resources are advertised, but none is allocatable
 *   not_advertised  the hardware is there and the node advertises no resource for it
 *   none            the type has no accelerator
 *   unknown         KUA cannot tell
 * Allocatable is neither free nor in use: that takes the requests of the pods
 * and the metrics of the device. Neuron devices and cores are two views of the
 * same chips: never add them up.
 */
function acceleratorsOfNode(node, types = null) {
  const labels = node?.metadata?.labels || {};
  const instanceType = labels['node.kubernetes.io/instance-type'] || labels['beta.kubernetes.io/instance-type'] || null;
  const hardware = acceleratorsOfType(instanceType, types);
  const capacity = node?.status?.capacity || {};
  const allocatable = node?.status?.allocatable || {};
  const names = [...new Set([...Object.keys(capacity), ...Object.keys(allocatable)])];
  const resources = names
    .map(name => ({ name, ...describeResource(name), capacity: parseCount(capacity[name]), allocatable: parseCount(allocatable[name]) }))
    .filter(resource => resource.kind)
    .sort((a, b) => a.name.localeCompare(b.name));

  let scheduling = 'unknown';
  if (resources.some(resource => resource.allocatable > 0)) scheduling = 'allocatable';
  else if (resources.length) scheduling = resources.every(resource => resource.allocatable === 0) ? 'zero' : 'unknown';
  else if (hardware.status === 'none') scheduling = 'none';
  else if (hardware.status === 'accelerated' && names.length) scheduling = 'not_advertised';

  return { name: node?.metadata?.name || null, instanceType, hardware, resources, scheduling };
}

/** Every node plus totals per resource name; a total with an unknown part is null. */
function summarizeNodeAccelerators(nodes = [], types = null) {
  const items = nodes.map(node => acceleratorsOfNode(node, types));
  const scheduling = { allocatable: 0, zero: 0, not_advertised: 0, none: 0, unknown: 0 };
  const byName = new Map();
  for (const item of items) {
    scheduling[item.scheduling] += 1;
    for (const resource of item.resources) {
      if (!byName.has(resource.name)) byName.set(resource.name, []);
      byName.get(resource.name).push(resource);
    }
  }
  const resources = [...byName.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([name, list]) => ({
    name,
    kind: list[0].kind,
    unit: list[0].unit,
    nodes: list.length,
    capacity: sumKnown(list.map(resource => resource.capacity)),
    allocatable: sumKnown(list.map(resource => resource.allocatable)),
  }));
  return { items, scheduling, resources };
}

module.exports = {
  ACTIONS,
  parseInstanceType,
  fromInstanceTypeInfo,
  acceleratorsOfType,
  loadInstanceTypes,
  summarizeFleet,
  acceleratorsOfNode,
  summarizeNodeAccelerators,
};
