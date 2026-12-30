'use strict';

// SageMaker AI inventory (#215), read only: endpoints, their inference
// components and auto scaling, models, model packages, training, processing and transform jobs, notebook
// instances, and Studio domains, spaces and apps. Served by GET /sagemaker.
//
// Only List* and Describe* calls, which have no per-call charge. Lists are
// paginated up to a limit and each source describes at most DETAIL_LIMIT items;
// whatever is left out is flagged (`truncated`, `detail: 'not_read'`).
//
// No secrets: every item is built field by field. Environment variables and
// hyperparameters never leave this module, nor do their names. Failure reasons
// are free text written by the user's code, so only their presence is returned;
// pre-signed or console URLs are not returned either. Models and model packages
// are listed but not described: that adds little more than container environments.
//
// `instances` is [{ group, type, count }], ready for lib/accelerators.js: null
// means it could not be read, [] that the item has none (serverless).

const { classifyAwsError, buildAccessRequest } = require('./awsAccess');
const { mapWithConcurrency, settle } = require('./awsActivity');

const ROUTE = 'GET /sagemaker';
const CONCURRENCY = 6; // for the whole inventory, not per source
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
const JOB_PAGES = 1; // jobs are history: the 100 most recent of each type
const DETAIL_LIMIT = 50;

const NEWEST_FIRST = { SortBy: 'CreationTime', SortOrder: 'Descending' };

const SAGEMAKER = { pkg: 'client-sagemaker', client: 'SageMakerClient' };
const AUTO_SCALING = { pkg: 'client-application-auto-scaling', client: 'ApplicationAutoScalingClient' };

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

const instance = (type, count, group = null) => ({ group, type: type || null, count: count ?? null });

function serverless(config) {
  return config ? {
    memoryMb: config.MemorySizeInMB ?? null,
    maxConcurrency: config.MaxConcurrency ?? null,
    provisionedConcurrency: config.ProvisionedConcurrency ?? null,
  } : null;
}

/** Scaling SageMaker does by itself, set in the endpoint configuration (not Application Auto Scaling). */
function managedScaling(config) {
  return config ? { status: config.Status || null, min: config.MinInstanceCount ?? null, max: config.MaxInstanceCount ?? null } : null;
}

/** "endpoint/<name>/variant/<variant>" or "inference-component/<name>". */
function scalingResource(resourceId) {
  const [type, name, , variant] = String(resourceId || '').split('/');
  return {
    endpointName: type === 'endpoint' ? name || null : null,
    variantName: type === 'endpoint' ? variant || null : null,
    inferenceComponentName: type === 'inference-component' ? name || null : null,
  };
}

function scalingPolicy(policy) {
  const tracking = policy.TargetTrackingScalingPolicyConfiguration;
  return {
    name: policy.PolicyName,
    type: policy.PolicyType || null,
    targetValue: tracking?.TargetValue ?? null,
    metric: tracking?.PredefinedMetricSpecification?.PredefinedMetricType || (tracking?.CustomizedMetricSpecification ? 'custom' : null),
  };
}

/** Live variants (DescribeEndpoint) joined by name with their configuration (DescribeEndpointConfig). */
function endpointVariants(live = [], configured = []) {
  const configByName = new Map(configured.map(variant => [variant.VariantName, variant]));
  const liveByName = new Map(live.map(variant => [variant.VariantName, variant]));
  return [...new Set([...liveByName.keys(), ...configByName.keys()])].map(name => {
    const now = liveByName.get(name);
    const config = configByName.get(name);
    return {
      name,
      modelName: config?.ModelName || null,
      instanceType: config?.InstanceType || null,
      // Null until the endpoint reports it: the initial count is not the current one.
      currentCount: now?.CurrentInstanceCount ?? null,
      desiredCount: now?.DesiredInstanceCount ?? null,
      initialCount: config?.InitialInstanceCount ?? null,
      weight: now?.CurrentWeight ?? null,
      serverless: serverless(now?.CurrentServerlessConfig || config?.ServerlessConfig),
      managedScaling: managedScaling(now?.ManagedInstanceScaling || config?.ManagedInstanceScaling),
    };
  });
}

function trainingInstances(resources) {
  if (!resources) return null;
  if (resources.InstanceGroups?.length) {
    return resources.InstanceGroups.map(group => instance(group.InstanceType, group.InstanceCount, group.InstanceGroupName));
  }
  return resources.InstanceType ? [instance(resources.InstanceType, resources.InstanceCount)] : null;
}

function normalizeJob(job, prefix, endField) {
  return {
    name: job[`${prefix}JobName`],
    arn: job[`${prefix}JobArn`] || null,
    status: job[`${prefix}JobStatus`] || null,
    createdAt: iso(job.CreationTime),
    endedAt: iso(job[endField]),
    instances: null,
  };
}

/**
 * One entry per source. `list` is the operation that lists it, `normalize`
 * builds the item from its summary and `describe` returns the fields its
 * Describe* adds ({ fields, error } when only a part could be read). `enrich`
 * completes every item with one more list: ({ items, truncated, error }).
 */
const SOURCES = {
  endpoints: {
    list: 'ListEndpoints',
    items: 'Endpoints',
    input: NEWEST_FIRST,
    actions: ['sagemaker:ListEndpoints', 'sagemaker:DescribeEndpoint', 'sagemaker:DescribeEndpointConfig'],
    normalize: endpoint => ({
      name: endpoint.EndpointName,
      arn: endpoint.EndpointArn || null,
      status: endpoint.EndpointStatus || null,
      createdAt: iso(endpoint.CreationTime),
      updatedAt: iso(endpoint.LastModifiedTime),
      instances: null,
    }),
    async describe(call, item) {
      const endpoint = await call('DescribeEndpoint', { EndpointName: item.name });
      const config = endpoint.EndpointConfigName
        ? await settle(call('DescribeEndpointConfig', { EndpointConfigName: endpoint.EndpointConfigName }))
        : { ok: true, value: {} };
      const settings = config.ok ? config.value : {};
      const variants = endpointVariants(endpoint.ProductionVariants, settings.ProductionVariants);
      const shadowVariants = endpointVariants(endpoint.ShadowProductionVariants, settings.ShadowProductionVariants);
      const all = [...variants, ...shadowVariants];
      const capture = endpoint.DataCaptureConfig;
      return {
        fields: {
          status: endpoint.EndpointStatus || item.status,
          configName: endpoint.EndpointConfigName || null,
          variants,
          shadowVariants,
          instances: all.length
            ? all.filter(variant => !variant.serverless).map(variant => instance(variant.instanceType, variant.currentCount, variant.name))
            : null,
          dataCapture: capture ? !!capture.EnableCapture : false,
          // Tells a capture that was turned off from one that was never set up.
          dataCaptureConfigured: !!capture,
          asyncInference: config.ok ? !!settings.AsyncInferenceConfig : null,
          kmsKeyId: settings.KmsKeyId || null,
          hasFailureReason: !!endpoint.FailureReason,
        },
        error: config.ok ? null : config.error,
      };
    },
  },
  // Models that share the instances of an endpoint variant, each with its own copies.
  inferenceComponents: {
    list: 'ListInferenceComponents',
    items: 'InferenceComponents',
    input: NEWEST_FIRST,
    actions: ['sagemaker:ListInferenceComponents', 'sagemaker:DescribeInferenceComponent'],
    normalize: component => ({
      name: component.InferenceComponentName,
      arn: component.InferenceComponentArn || null,
      status: component.InferenceComponentStatus || null,
      endpointName: component.EndpointName || null,
      variantName: component.VariantName || null,
      createdAt: iso(component.CreationTime),
      updatedAt: iso(component.LastModifiedTime),
    }),
    async describe(call, item) {
      const component = await call('DescribeInferenceComponent', { InferenceComponentName: item.name });
      const needs = component.Specification?.ComputeResourceRequirements;
      return {
        fields: {
          modelName: component.Specification?.ModelName || null,
          baseComponentName: component.Specification?.BaseInferenceComponentName || null,
          currentCopies: component.RuntimeConfig?.CurrentCopyCount ?? null,
          desiredCopies: component.RuntimeConfig?.DesiredCopyCount ?? null,
          // What each copy reserves, not what it uses.
          acceleratorsPerCopy: needs?.NumberOfAcceleratorDevicesRequired ?? null,
          cpusPerCopy: needs?.NumberOfCpuCoresRequired ?? null,
          minMemoryMb: needs?.MinMemoryRequiredInMb ?? null,
          hasFailureReason: !!component.FailureReason,
        },
      };
    },
  },
  // Limits and policies Application Auto Scaling applies to the variants. A
  // variant that is not here has no auto scaling (when the source was read).
  autoscaling: {
    service: AUTO_SCALING,
    list: 'DescribeScalableTargets',
    items: 'ScalableTargets',
    input: { ServiceNamespace: 'sagemaker', MaxResults: 50 },
    actions: ['application-autoscaling:DescribeScalableTargets', 'application-autoscaling:DescribeScalingPolicies'],
    normalize: target => ({
      resourceId: target.ResourceId,
      ...scalingResource(target.ResourceId),
      dimension: target.ScalableDimension || null,
      min: target.MinCapacity ?? null,
      max: target.MaxCapacity ?? null,
      suspended: target.SuspendedState ? {
        scaleIn: target.SuspendedState.DynamicScalingInSuspended ?? null,
        scaleOut: target.SuspendedState.DynamicScalingOutSuspended ?? null,
        scheduled: target.SuspendedState.ScheduledScalingSuspended ?? null,
      } : null,
      createdAt: iso(target.CreationTime),
      policies: null,
    }),
    async enrich(call, items) {
      const list = await paginate(page => call('DescribeScalingPolicies', { ServiceNamespace: 'sagemaker', MaxResults: 50, ...page }), 'ScalingPolicies', MAX_PAGES);
      return {
        items: items.map(item => {
          const policies = list.items
            .filter(policy => policy.ResourceId === item.resourceId && policy.ScalableDimension === item.dimension)
            .map(scalingPolicy);
          // With pages missing, no match does not mean the target has no policy.
          return { ...item, policies: list.truncated && !policies.length ? null : policies };
        }),
        truncated: list.truncated,
        error: list.error,
      };
    },
  },
  models: {
    list: 'ListModels',
    items: 'Models',
    input: NEWEST_FIRST,
    actions: ['sagemaker:ListModels'],
    normalize: model => ({ name: model.ModelName, arn: model.ModelArn || null, createdAt: iso(model.CreationTime) }),
  },
  modelPackages: {
    list: 'ListModelPackages',
    items: 'ModelPackageSummaryList',
    // By default only packages outside a model group are listed.
    input: { ...NEWEST_FIRST, ModelPackageType: 'Both' },
    actions: ['sagemaker:ListModelPackages'],
    normalize: pack => ({
      name: pack.ModelPackageName || null,
      arn: pack.ModelPackageArn || null,
      group: pack.ModelPackageGroupName || null,
      version: pack.ModelPackageVersion ?? null,
      status: pack.ModelPackageStatus || null,
      approval: pack.ModelApprovalStatus || null,
      createdAt: iso(pack.CreationTime),
    }),
  },
  trainingJobs: {
    list: 'ListTrainingJobs',
    items: 'TrainingJobSummaries',
    input: NEWEST_FIRST,
    maxPages: JOB_PAGES,
    actions: ['sagemaker:ListTrainingJobs', 'sagemaker:DescribeTrainingJob'],
    normalize: job => normalizeJob(job, 'Training', 'TrainingEndTime'),
    async describe(call, item) {
      const job = await call('DescribeTrainingJob', { TrainingJobName: item.name });
      return {
        fields: {
          instances: trainingInstances(job.ResourceConfig),
          spot: job.EnableManagedSpotTraining ?? null,
          billableSeconds: job.BillableTimeInSeconds ?? null,
          hasFailureReason: !!job.FailureReason,
        },
      };
    },
  },
  processingJobs: {
    list: 'ListProcessingJobs',
    items: 'ProcessingJobSummaries',
    input: NEWEST_FIRST,
    maxPages: JOB_PAGES,
    actions: ['sagemaker:ListProcessingJobs', 'sagemaker:DescribeProcessingJob'],
    normalize: job => normalizeJob(job, 'Processing', 'ProcessingEndTime'),
    async describe(call, item) {
      const job = await call('DescribeProcessingJob', { ProcessingJobName: item.name });
      const cluster = job.ProcessingResources?.ClusterConfig;
      return {
        fields: {
          instances: cluster ? [instance(cluster.InstanceType, cluster.InstanceCount)] : null,
          hasFailureReason: !!job.FailureReason,
        },
      };
    },
  },
  transformJobs: {
    list: 'ListTransformJobs',
    items: 'TransformJobSummaries',
    input: NEWEST_FIRST,
    maxPages: JOB_PAGES,
    actions: ['sagemaker:ListTransformJobs', 'sagemaker:DescribeTransformJob'],
    normalize: job => normalizeJob(job, 'Transform', 'TransformEndTime'),
    async describe(call, item) {
      const job = await call('DescribeTransformJob', { TransformJobName: item.name });
      const resources = job.TransformResources;
      return {
        fields: {
          modelName: job.ModelName || null,
          instances: resources ? [instance(resources.InstanceType, resources.InstanceCount)] : null,
          hasFailureReason: !!job.FailureReason,
        },
      };
    },
  },
  notebooks: {
    list: 'ListNotebookInstances',
    items: 'NotebookInstances',
    input: NEWEST_FIRST,
    actions: ['sagemaker:ListNotebookInstances', 'sagemaker:DescribeNotebookInstance'],
    normalize: notebook => ({
      name: notebook.NotebookInstanceName,
      arn: notebook.NotebookInstanceArn || null,
      status: notebook.NotebookInstanceStatus || null,
      createdAt: iso(notebook.CreationTime),
      updatedAt: iso(notebook.LastModifiedTime),
      instances: notebook.InstanceType ? [instance(notebook.InstanceType, 1)] : null,
    }),
    async describe(call, item) {
      const notebook = await call('DescribeNotebookInstance', { NotebookInstanceName: item.name });
      return {
        fields: {
          directInternetAccess: notebook.DirectInternetAccess ? notebook.DirectInternetAccess === 'Enabled' : null,
          rootAccess: notebook.RootAccess ? notebook.RootAccess === 'Enabled' : null,
          subnetId: notebook.SubnetId || null,
          volumeGb: notebook.VolumeSizeInGB ?? null,
          kmsKeyId: notebook.KmsKeyId || null,
          hasFailureReason: !!notebook.FailureReason,
        },
      };
    },
  },
  domains: {
    list: 'ListDomains',
    items: 'Domains',
    input: {},
    actions: ['sagemaker:ListDomains', 'sagemaker:DescribeDomain'],
    normalize: domain => ({
      id: domain.DomainId,
      name: domain.DomainName,
      arn: domain.DomainArn || null,
      status: domain.Status || null,
      createdAt: iso(domain.CreationTime),
      updatedAt: iso(domain.LastModifiedTime),
    }),
    async describe(call, item) {
      const domain = await call('DescribeDomain', { DomainId: item.id });
      return {
        fields: {
          authMode: domain.AuthMode || null,
          networkAccess: domain.AppNetworkAccessType || null,
          vpcId: domain.VpcId || null,
          kmsKeyId: domain.KmsKeyId || null,
          hasFailureReason: !!domain.FailureReason,
        },
      };
    },
  },
  spaces: {
    list: 'ListSpaces',
    items: 'Spaces',
    input: NEWEST_FIRST,
    actions: ['sagemaker:ListSpaces'],
    normalize: space => ({
      name: space.SpaceName,
      domainId: space.DomainId || null,
      status: space.Status || null,
      appType: space.SpaceSettingsSummary?.AppType || null,
      volumeGb: space.SpaceSettingsSummary?.SpaceStorageSettings?.EbsStorageSettings?.EbsVolumeSizeInGb ?? null,
      sharing: space.SpaceSharingSettingsSummary?.SharingType || null,
      owner: space.OwnershipSettingsSummary?.OwnerUserProfileName || null,
      createdAt: iso(space.CreationTime),
      updatedAt: iso(space.LastModifiedTime),
    }),
  },
  // Includes recently deleted apps: `status` tells which ones are running.
  apps: {
    list: 'ListApps',
    items: 'Apps',
    input: NEWEST_FIRST,
    actions: ['sagemaker:ListApps', 'sagemaker:DescribeApp'],
    normalize: app => ({
      name: app.AppName,
      type: app.AppType || null,
      domainId: app.DomainId || null,
      userProfile: app.UserProfileName || null,
      space: app.SpaceName || null,
      status: app.Status || null,
      createdAt: iso(app.CreationTime),
      instances: null,
    }),
    async describe(call, item) {
      const app = await call('DescribeApp', {
        DomainId: item.domainId,
        AppType: item.type,
        AppName: item.name,
        ...(item.space ? { SpaceName: item.space } : { UserProfileName: item.userProfile }),
      });
      return {
        fields: {
          status: app.Status || item.status,
          arn: app.AppArn || null,
          instances: app.ResourceSpec?.InstanceType ? [instance(app.ResourceSpec.InstanceType, 1)] : null,
          lastUserActivityAt: iso(app.LastUserActivityTimestamp),
          lastHealthCheckAt: iso(app.LastHealthCheckTimestamp),
          hasFailureReason: !!app.FailureReason,
        },
      };
    },
  },
};

const SOURCE_NAMES = Object.keys(SOURCES);
/** IAM actions per source, for access requests and documentation. */
const ACTIONS = Object.fromEntries(Object.entries(SOURCES).map(([name, source]) => [name, source.actions]));

/** Every page up to `maxPages`. A page that fails after the first keeps what was already read. */
async function paginate(send, items, maxPages) {
  const all = [];
  let token;
  for (let page = 0; page < maxPages; page += 1) {
    const response = await settle(send(token ? { NextToken: token } : {}));
    if (!response.ok) {
      if (page === 0) throw response.error;
      return { items: all, truncated: true, error: response.error };
    }
    all.push(...(response.value[items] || []));
    token = response.value.NextToken;
    if (!token) return { items: all, truncated: false, error: null };
  }
  return { items: all, truncated: true, error: null };
}

/** Runs at most `limit` functions at a time; the rest wait their turn. */
function limiter(limit) {
  let active = 0;
  const waiting = [];
  return async fn => {
    if (active >= limit) await new Promise(resolve => waiting.push(resolve));
    else active += 1;
    try {
      return await fn();
    } finally {
      // The slot goes to the next one in line, or is freed.
      if (waiting.length) waiting.shift()();
      else active -= 1;
    }
  };
}

/**
 * SageMaker AI resources of the region. `sources` picks which ones to read
 * (default: all). A source without permission is null, not an empty list, and
 * is reported in `unavailable` without hiding the rest; when every source
 * fails, the first error is thrown.
 *
 * Items of the sources that are described have `detail`: 'loaded', 'partial',
 * 'unavailable' or 'not_read' (over the limit).
 *
 * `skipDetails` names sources that are only listed: their items have no `detail`.
 *
 * Returns { resources: { source: items | null }, truncated: [source],
 *   unavailable: [{ source, stage: 'list' | 'detail', affected, error, access }], requests }.
 */
async function listSagemaker(cfg, {
  sdk = defaultSdk, sources = SOURCE_NAMES, skipDetails = [], detailLimit = DETAIL_LIMIT, concurrency = CONCURRENCY, beforeRequest = () => {},
} = {}) {
  const selected = [...new Set(sources)];
  if (!selected.length || selected.some(name => !Object.hasOwn(SOURCES, name))) throw badRequest('Invalid SageMaker source');
  const clients = new Map();
  const limited = limiter(concurrency);
  const resources = {};
  const truncated = [];
  const unavailable = [];
  let requests = 0;

  /** Sends commands with the client of one service, created on first use. */
  function caller({ pkg, client: clientName }) {
    if (!clients.has(pkg)) {
      const module = sdk(pkg);
      clients.set(pkg, { module, client: new module[clientName](cfg) });
    }
    const { module, client } = clients.get(pkg);
    return (operation, input) => limited(async () => {
      beforeRequest({ operation });
      requests += 1;
      return client.send(new module[`${operation}Command`](input));
    });
  }

  function report(source, stage, cause, affected = null) {
    const error = classifyAwsError(cause);
    // Only the actions of this source; the route is the one the user is on.
    const access = buildAccessRequest({ error, route: source, catalog: ACTIONS });
    unavailable.push({ source, stage, affected, error, access: access && { ...access, route: ROUTE } });
  }

  async function load(name) {
    const source = SOURCES[name];
    const call = caller(source.service || SAGEMAKER);
    const list = await paginate(page => call(source.list, { MaxResults: PAGE_SIZE, ...source.input, ...page }), source.items, source.maxPages || MAX_PAGES);
    if (list.error) report(name, 'list', list.error);
    if (list.truncated) truncated.push(name);
    const items = list.items.map(source.normalize);
    if (source.enrich && items.length) {
      const enriched = await settle(source.enrich(call, items));
      const error = enriched.ok ? enriched.value.error : enriched.error;
      if (error) report(name, 'detail', error, items.length);
      if (enriched.ok && enriched.value.truncated && !list.truncated) truncated.push(name);
      return enriched.ok ? enriched.value.items : items;
    }
    if (!source.describe || skipDetails.includes(name)) return items;

    const errors = [];
    const detailed = await mapWithConcurrency(items, CONCURRENCY, async (item, index) => {
      if (index >= detailLimit) return { ...item, detail: 'not_read' };
      const response = await settle(source.describe(call, item));
      const error = response.ok ? response.value.error : response.error;
      if (error) errors.push(error);
      if (!response.ok) return { ...item, detail: 'unavailable' };
      return { ...item, ...response.value.fields, detail: error ? 'partial' : 'loaded' };
    });
    // One report per source: a missing permission fails the same way for every item.
    if (errors.length) report(name, 'detail', errors.find(error => classifyAwsError(error).kind === 'denied') || errors[0], errors.length);
    return detailed;
  }

  const settled = await Promise.all(selected.map(name => settle(load(name))));
  if (settled.every(item => !item.ok)) throw settled[0].error;
  settled.forEach((item, index) => {
    const name = selected[index];
    resources[name] = item.ok ? item.value : null;
    if (!item.ok) report(name, 'list', item.error);
  });
  return { resources, truncated: truncated.sort(), unavailable, requests };
}

module.exports = { ACTIONS, SOURCE_NAMES, endpointVariants, listSagemaker };
