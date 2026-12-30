'use strict';

// What a region has with accelerators (GPU, Trainium, Inferentia), read only
// (#658). Served by GET /accelerators. Four views of different things:
//
//   ec2           instances that exist now
//   reservations  On-Demand Capacity Reservations and Capacity Blocks: capacity held, not instances
//   eks           managed node groups: the types and the size they declare, not what is running
//   sagemaker     endpoints, notebooks, Studio apps and training jobs, on instances AWS manages
//
// The views overlap (a node of a node group is an EC2 instance, and it may use a
// reservation), so there is no grand total. When EC2 was read in full, node
// groups and reservations say how many of those instances are theirs.
//
// Nothing read is never "nothing there": a source that failed has `items: null`,
// one cut short or with a part missing is 'partial', and an item whose instance
// type is not known stays in the list as 'unknown'. Nothing here says whether an
// accelerator is busy or idle (#219), nor what it costs.
//
// Only List* and Describe* calls, which have no per-call charge.
//
// https://docs.aws.amazon.com/AWSEC2/latest/APIReference/API_CapacityReservation.html
// https://docs.aws.amazon.com/eks/latest/APIReference/API_Nodegroup.html

const { ACTIONS: TYPE_ACTIONS, acceleratorsOfType, loadInstanceTypes, summarizeFleet } = require('./accelerators');
const { classifyAwsError, buildAccessRequest } = require('./awsAccess');
const { mapWithConcurrency, settle } = require('./awsActivity');
const { ACTIONS: SAGEMAKER_ACTIONS, listSagemaker } = require('./awsSagemaker');
const { clustersOfInstance } = require('./eksInfrastructure');

const ROUTE = 'GET /accelerators';
const CONCURRENCY = 6;
const DAY_MS = 24 * 60 * 60 * 1000;
const EXPIRES_SOON_DAYS = 7;
const LIMITS = { pages: 20, clusters: 50, nodegroups: 100 };

const EC2 = { pkg: 'client-ec2', client: 'EC2Client' };
const EKS = { pkg: 'client-eks', client: 'EKSClient' };

const LIVE_STATES = ['pending', 'running', 'stopping', 'stopped'];
const ENDED_RESERVATIONS = new Set(['expired', 'cancelled', 'failed', 'payment-failed', 'unsupported']);
// States in which an end date still matters. In the others the capacity is not held.
const DATED_RESERVATIONS = new Set(['active', 'scheduled', 'pending', 'assessing', 'delayed', 'payment-pending']);

// `active`: it holds instances now. `inactive`: it holds none. Any other status is changing: unknown.
// `ended` items are history and are left out.
const SAGEMAKER_SOURCES = {
  endpoints: { active: ['InService', 'Updating', 'SystemUpdating', 'RollingBack'], inactive: ['OutOfService', 'Failed'], ended: [] },
  notebooks: { active: ['InService'], inactive: ['Stopped', 'Failed'], ended: [] },
  apps: { active: ['InService'], inactive: [], ended: ['Deleted', 'Failed'] },
  trainingJobs: { active: ['InProgress'], inactive: [], ended: ['Completed', 'Failed', 'Stopped'] },
};

/** IAM actions per source. `instanceTypes` describes the types of all of them; without it KUA uses its own catalog. */
const ACTIONS = {
  ec2: ['ec2:DescribeInstances'],
  reservations: ['ec2:DescribeCapacityReservations'],
  eks: ['eks:ListClusters', 'eks:ListNodegroups', 'eks:DescribeNodegroup'],
  sagemaker: Object.keys(SAGEMAKER_SOURCES).flatMap(name => SAGEMAKER_ACTIONS[name]),
  ...TYPE_ACTIONS,
};

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400, $metadata: { httpStatusCode: 400 } });
}

function defaultSdk(pkg) {
  return require(`@aws-sdk/${pkg}`);
}

function iso(value) {
  const date = value ? new Date(value) : null;
  return date && !Number.isNaN(date.getTime()) ? date.toISOString() : null;
}

/** An exact count, or null: a missing number is not zero. */
const exact = value => (Number.isSafeInteger(value) && value >= 0 ? value : null);

function uniqueBy(items, key) {
  const seen = new Set();
  return items.filter(item => {
    if (item[key] == null) return true;
    if (seen.has(item[key])) return false;
    seen.add(item[key]);
    return true;
  });
}

/** The error to show for several failures: a missing permission is the one the user can fix. */
const mainError = errors => errors.find(error => classifyAwsError(error).kind === 'denied') || errors[0];

/** Every page up to `maxPages`. A page that fails after the first keeps what was already read. */
async function paginate(send, key, maxPages, tokenKey = 'NextToken') {
  const items = [];
  let token;
  for (let page = 0; page < maxPages; page += 1) {
    const response = await settle(send(token ? { [tokenKey]: token } : {}));
    if (!response.ok) {
      if (page === 0) throw response.error;
      return { items, truncated: true, error: response.error };
    }
    items.push(...(response.value[key] || []));
    token = response.value[tokenKey];
    if (!token) return { items, truncated: false, error: null };
  }
  return { items, truncated: true, error: null };
}

// ── Readers: each returns { items, truncated, ... } or throws when it read nothing ───────────────

function normalizeInstance(instance) {
  const tags = Object.fromEntries((instance.Tags || []).map(tag => [tag.Key, tag.Value]));
  return {
    id: instance.InstanceId || null,
    name: tags.Name || null,
    instanceType: instance.InstanceType || null,
    state: instance.State?.Name || null,
    availabilityZone: instance.Placement?.AvailabilityZone || null,
    lifecycle: instance.InstanceLifecycle || 'on-demand', // also 'spot', 'scheduled' and 'capacity-block'
    capacityReservationId: instance.CapacityReservationId || null,
    launchedAt: iso(instance.LaunchTime),
    // From its tags: also the nodes of Karpenter and self-managed groups, which have no managed node group.
    clusters: clustersOfInstance(tags),
    nodegroup: tags['eks:nodegroup-name'] || null,
  };
}

async function readInstances({ call, report, limits }) {
  const list = await paginate(page => call(EC2)('DescribeInstances', {
    Filters: [{ Name: 'instance-state-name', Values: LIVE_STATES }], MaxResults: 1000, ...page,
  }), 'Reservations', limits.pages);
  if (list.error) report('ec2', 'list', list.error);
  const items = list.items.flatMap(reservation => reservation.Instances || []).map(normalizeInstance);
  return { items: uniqueBy(items, 'id'), truncated: list.truncated };
}

/** When the reservation ends. `alert`: 'expires_soon' (under 7 days), 'ended' (the date passed) or null. */
function expiration(reservation, state, now) {
  const endsAt = iso(reservation.EndDate);
  const left = endsAt && DATED_RESERVATIONS.has(state) ? Date.parse(endsAt) - now : null;
  let alert = null;
  if (left != null && left <= 0) alert = 'ended';
  else if (left != null && left < EXPIRES_SOON_DAYS * DAY_MS) alert = 'expires_soon';
  return {
    endsAt,
    endType: reservation.EndDateType || null, // 'unlimited' has no end; 'limited' has one
    daysLeft: left == null ? null : Math.max(0, Math.floor(left / DAY_MS)),
    alert,
  };
}

function normalizeReservation(reservation, now) {
  const state = reservation.State || null;
  const total = exact(reservation.TotalInstanceCount);
  const available = exact(reservation.AvailableInstanceCount);
  return {
    id: reservation.CapacityReservationId || null,
    arn: reservation.CapacityReservationArn || null,
    ownerId: reservation.OwnerId || null, // another account when the reservation is shared with this one
    type: reservation.ReservationType || null, // 'default' | 'capacity-block'
    instanceType: reservation.InstanceType || null,
    state,
    availabilityZone: reservation.AvailabilityZone || null,
    matching: reservation.InstanceMatchCriteria || null, // 'open' | 'targeted'
    totalInstances: total,
    availableInstances: available,
    // Only while active: before it starts nothing is available, and nothing is used either.
    usedInstances: state === 'active' && total != null && available != null && available <= total ? total - available : null,
    startsAt: iso(reservation.StartDate),
    expiration: expiration(reservation, state, now),
  };
}

async function readReservations({ call, report, limits, now }) {
  const list = await paginate(page => call(EC2)('DescribeCapacityReservations', { MaxResults: 100, ...page }), 'CapacityReservations', limits.pages);
  if (list.error) report('reservations', 'list', list.error);
  const all = uniqueBy(list.items.map(item => normalizeReservation(item, now())), 'id');
  const items = all.filter(item => !ENDED_RESERVATIONS.has(item.state));
  return { items, truncated: list.truncated, ended: all.length - items.length };
}

function normalizeNodegroup(cluster, name, nodegroup, detail) {
  const scaling = nodegroup?.scalingConfig || {};
  return {
    cluster,
    name,
    arn: nodegroup?.nodegroupArn || null,
    status: nodegroup?.status || null,
    capacityType: nodegroup?.capacityType || null,
    amiType: nodegroup?.amiType || null,
    // Empty when only its launch template says the type, which KUA does not read.
    instanceTypes: nodegroup?.instanceTypes || [],
    launchTemplate: !!nodegroup?.launchTemplate,
    // Configured sizes. None of them is a number of running instances.
    desiredInstances: exact(scaling.desiredSize),
    minInstances: exact(scaling.minSize),
    maxInstances: exact(scaling.maxSize),
    detail, // 'loaded' | 'unavailable' | 'not_read' (over the limit)
  };
}

async function readNodegroups({ call, report, limits }) {
  const send = call(EKS);
  const listed = await paginate(page => send('ListClusters', { maxResults: 100, ...page }), 'clusters', limits.pages, 'nextToken');
  if (listed.error) report('eks', 'list', listed.error);
  const clusters = listed.items.slice(0, limits.clusters);
  let truncated = listed.truncated || clusters.length < listed.items.length;

  const lists = await mapWithConcurrency(clusters, CONCURRENCY, clusterName => settle(
    paginate(page => send('ListNodegroups', { clusterName, maxResults: 100, ...page }), 'nodegroups', limits.pages, 'nextToken'),
  ));
  const listErrors = lists.map(list => (list.ok ? list.value.error : list.error)).filter(Boolean);
  // No node group of any cluster could be listed: nothing was read, which is not "none".
  if (clusters.length && lists.every(list => !list.ok)) throw mainError(listErrors);
  if (listErrors.length) report('eks', 'nodegroups', mainError(listErrors), listErrors.length);
  truncated ||= lists.some(list => list.ok && list.value.truncated);
  const names = lists.flatMap((list, index) => (list.ok ? list.value.items : []).map(name => ({ cluster: clusters[index], name })));

  const detailErrors = [];
  const items = await mapWithConcurrency(names, CONCURRENCY, async ({ cluster, name }, index) => {
    if (index >= limits.nodegroups) return normalizeNodegroup(cluster, name, null, 'not_read');
    const response = await settle(send('DescribeNodegroup', { clusterName: cluster, nodegroupName: name }));
    if (!response.ok) detailErrors.push(response.error);
    return normalizeNodegroup(cluster, name, response.ok ? response.value.nodegroup : null, response.ok ? 'loaded' : 'unavailable');
  });
  if (detailErrors.length) report('eks', 'detail', mainError(detailErrors), detailErrors.length);
  return {
    items,
    truncated: truncated || names.length > limits.nodegroups,
    clusters: { total: listed.truncated ? null : listed.items.length, read: lists.filter(list => list.ok).length },
  };
}

async function readSagemaker({ cfg, sdk, beforeRequest, unavailable }) {
  const inventory = await listSagemaker(cfg, { sdk, sources: Object.keys(SAGEMAKER_SOURCES), beforeRequest });
  for (const { source, access, ...failure } of inventory.unavailable) {
    unavailable.push({ source: 'sagemaker', resource: source, ...failure, access: access && { ...access, route: ROUTE } });
  }
  let ended = 0;
  const items = Object.entries(SAGEMAKER_SOURCES).flatMap(([resource, states]) => (inventory.resources[resource] || []).flatMap(item => {
    if (states.ended.includes(item.status)) { ended += 1; return []; }
    return [{
      resource,
      name: item.name,
      arn: item.arn || null,
      status: item.status,
      active: states.active.includes(item.status) ? true : states.inactive.includes(item.status) ? false : null,
      createdAt: item.createdAt,
      detail: item.detail || null,
      instances: item.instances, // null: not known; []: none (serverless)
    }];
  }));
  return {
    items,
    // A notebook over the limit of details is not cut short: its list already has the type.
    truncated: inventory.truncated.length > 0 || items.some(item => item.detail === 'not_read' && !item.instances),
    truncatedResources: inventory.truncated,
    ended,
  };
}

const READERS = { ec2: readInstances, reservations: readReservations, eks: readNodegroups, sagemaker: readSagemaker };
const SOURCE_NAMES = Object.keys(READERS);

// ── Accelerators of each item ────────────────────────────────────────────────

const typesOf = item => {
  if (item.instances) return item.instances.map(instance => instance.type);
  return item.instanceTypes || [item.instanceType];
};

/** 'accelerated' | 'none' | 'unknown' for a list where every entry is used. */
function statusOf(accelerators) {
  if (accelerators.some(item => item.status === 'accelerated')) return 'accelerated';
  return accelerators.some(item => item.status === 'unknown') ? 'unknown' : 'none';
}

/** A node group picks among its declared types: with other types in the list, an accelerator is only 'possible'. */
function nodegroupStatus(accelerators) {
  if (!accelerators.length) return 'unknown';
  const status = statusOf(accelerators);
  return status === 'accelerated' && accelerators.some(item => item.status !== 'accelerated') ? 'possible' : status;
}

/** Instances of EC2 that belong to something else, or null when EC2 was not read in full. */
function linkInstances(fleet, belongs) {
  if (!fleet) return null;
  const linked = fleet.filter(belongs);
  return { total: linked.length, running: linked.filter(instance => instance.state === 'running').length };
}

function annotate(source, item, types, fleet) {
  if (source === 'ec2' || source === 'reservations') {
    const accelerator = acceleratorsOfType(item.instanceType, types);
    return {
      ...item,
      acceleratorStatus: accelerator.status,
      accelerator, // of one instance
      ...(source === 'reservations' ? { ec2Instances: item.id && linkInstances(fleet, instance => instance.capacityReservationId === item.id) } : {}),
    };
  }
  if (source === 'eks') {
    const accelerators = item.instanceTypes.map(type => acceleratorsOfType(type, types));
    return {
      ...item,
      acceleratorStatus: nodegroupStatus(accelerators),
      accelerators, // of one instance of each declared type
      ec2Instances: linkInstances(fleet, instance => instance.nodegroup === item.name && instance.clusters.includes(item.cluster)),
    };
  }
  const instances = item.instances?.map(instance => ({ ...instance, accelerator: acceleratorsOfType(instance.type, types) })) || null;
  return { ...item, instances, acceleratorStatus: instances ? statusOf(instances.map(instance => instance.accelerator)) : 'unknown' };
}

/**
 * Devices of one view, never of several. Reservations count what is held while
 * active; node groups have none, since their size is a setting.
 */
function summarize(source, items, types, whole) {
  let fleet;
  let settled = true;
  if (source === 'ec2') {
    fleet = items.filter(item => item.state === 'running').map(item => ({ instanceType: item.instanceType }));
    settled = items.every(item => item.state != null);
  } else if (source === 'reservations') {
    fleet = items.filter(item => item.state === 'active').map(item => ({ instanceType: item.instanceType, count: item.totalInstances }));
    settled = items.every(item => item.state != null);
  } else if (source === 'sagemaker') {
    fleet = items.filter(item => item.active).flatMap(item => (
      item.instances ? item.instances.map(instance => ({ instanceType: instance.type, count: instance.count })) : [{ instanceType: null, count: null }]
    ));
    settled = items.every(item => item.active != null);
  } else return null;
  const summary = summarizeFleet(fleet, types);
  return { counts: { ec2: 'running', reservations: 'reserved', sagemaker: 'active' }[source], ...summary, complete: summary.complete && settled && whole };
}

/**
 * Accelerated inventory of the region. `sources` picks the views (default: all).
 * When every one fails, the first error is thrown.
 *
 * Returns { sources: { name: { status: 'ok' | 'partial' | 'unavailable', readAt, truncated, actions,
 *   items: [...] | null, excluded: { withoutAccelerators, ended }, summary } },
 *   instanceTypes: { described, fromCatalog }, unavailable: [{ source, resource, stage, affected, error, access }], requests }.
 */
async function listAcceleratedInventory(cfg, { sdk = defaultSdk, sources = SOURCE_NAMES, now = Date.now, limits = {}, beforeRequest = () => {} } = {}) {
  const selected = [...new Set(sources)];
  if (!selected.length || selected.some(name => !Object.hasOwn(READERS, name))) throw badRequest('Invalid accelerator source');
  const clients = new Map();
  const unavailable = [];
  let requests = 0;
  const count = request => { beforeRequest(request); requests += 1; };

  function call({ pkg, client: clientName }) {
    if (!clients.has(pkg)) {
      const module = sdk(pkg);
      clients.set(pkg, { module, client: new module[clientName](cfg) });
    }
    const { module, client } = clients.get(pkg);
    return async (operation, input) => {
      count({ operation });
      return client.send(new module[`${operation}Command`](input));
    };
  }

  function report(source, stage, cause, affected = null) {
    const error = classifyAwsError(cause);
    const access = buildAccessRequest({ error, route: source, catalog: ACTIONS });
    unavailable.push({ source, resource: null, stage, affected, error, access: access && { ...access, route: ROUTE } });
  }

  const context = { cfg, sdk, call, report, unavailable, now, beforeRequest: count, limits: { ...LIMITS, ...limits } };
  const reads = await Promise.all(selected.map(async name => ({ name, ...await settle(READERS[name](context)), readAt: iso(now()) })));
  if (reads.every(read => !read.ok)) throw reads[0].error;
  for (const read of reads) if (!read.ok) report(read.name, 'list', read.error);

  const loaded = reads.filter(read => read.ok);
  const names = loaded.flatMap(read => read.value.items.flatMap(typesOf));
  const described = await loadInstanceTypes(cfg, names, { sdk, beforeRequest: count });
  for (const failure of described.unavailable) {
    unavailable.push({ resource: null, stage: 'detail', affected: described.notReturned.length, ...failure, access: failure.access && { ...failure.access, route: ROUTE } });
  }
  const ec2 = loaded.find(read => read.name === 'ec2');
  const fleet = ec2 && !ec2.value.truncated ? ec2.value.items : null;

  const output = {};
  for (const { name, ok, value, readAt } of reads) {
    const base = { readAt, actions: ACTIONS[name] };
    if (!ok) {
      output[name] = { status: 'unavailable', ...base, truncated: false, items: null, excluded: null, summary: null };
      continue;
    }
    const { items: raw, truncated, ended = 0, ...extra } = value;
    const all = raw.map(item => annotate(name, item, described.types, fleet));
    const items = all.filter(item => item.acceleratorStatus !== 'none');
    const whole = !truncated && !unavailable.some(failure => failure.source === name);
    output[name] = {
      status: whole ? 'ok' : 'partial',
      ...base,
      truncated,
      ...extra,
      items,
      excluded: { withoutAccelerators: all.length - items.length, ended },
      summary: summarize(name, items, described.types, whole),
    };
  }
  return {
    sources: output,
    instanceTypes: { described: described.types.size, fromCatalog: described.notReturned },
    unavailable,
    requests,
  };
}

module.exports = { ACTIONS, SOURCE_NAMES, listAcceleratedInventory };
