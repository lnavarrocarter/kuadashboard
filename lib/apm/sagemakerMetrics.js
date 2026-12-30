'use strict';
/**
 * lib/apm/sagemakerMetrics.js
 * What to ask CloudWatch for a SageMaker AI endpoint (#217), per production variant.
 *
 *   AWS/SageMaker              Invocations, errors and latencies (published in microseconds)
 *   /aws/sagemaker/Endpoints   CPU, memory and GPU utilization of the variant's instances
 *
 * https://docs.aws.amazon.com/sagemaker/latest/dg/monitoring-cloudwatch.html
 *
 * CPU and GPU utilization add up every core or GPU, so they can pass 100 %: they are stored as
 * published. A metric without data (GPU on a CPU instance, a variant without traffic) stays absent.
 */

const INVOCATION_NAMESPACE = 'AWS/SageMaker';
const INSTANCE_NAMESPACE = '/aws/sagemaker/Endpoints';
// The maximum of production variants of an endpoint configuration. With the metrics below it is
// far from the 500 queries GetMetricData accepts, and from the points one response can carry.
const MAX_VARIANTS = 10;
// The AWS pattern does not bound the hyphens, so the length is checked apart, as in the AWS API.
const NAME = /^[a-zA-Z0-9](?:-*[a-zA-Z0-9]){0,62}$/;
const MAX_NAME_LENGTH = 63;
const isName = value => typeof value === 'string' && value.length <= MAX_NAME_LENGTH && NAME.test(value);
const MICROSECONDS_TO_MS = 0.001;

const VARIANT_METRICS = [
  { id: 'invocations', metricName: 'Invocations', stat: 'Sum', metric: 'sagemaker_invocations', unit: 'count' },
  { id: 'errors4xx', metricName: 'Invocation4XXErrors', stat: 'Sum', metric: 'sagemaker_4xx_errors', unit: 'count' },
  { id: 'errors5xx', metricName: 'Invocation5XXErrors', stat: 'Sum', metric: 'sagemaker_5xx_errors', unit: 'count' },
  // A latency is its sum and its number of samples: the average over any range is then weighted by
  // requests, not an average of averages.
  { id: 'modelLatency', metricName: 'ModelLatency', stat: 'Sum', metric: 'sagemaker_model_latency_ms', unit: 'milliseconds', scale: MICROSECONDS_TO_MS, countId: 'modelLatencySamples' },
  { id: 'modelLatencySamples', metricName: 'ModelLatency', stat: 'SampleCount' },
  { id: 'overheadLatency', metricName: 'OverheadLatency', stat: 'Sum', metric: 'sagemaker_overhead_latency_ms', unit: 'milliseconds', scale: MICROSECONDS_TO_MS, countId: 'overheadLatencySamples' },
  { id: 'overheadLatencySamples', metricName: 'OverheadLatency', stat: 'SampleCount' },
  { id: 'cpu', namespace: INSTANCE_NAMESPACE, metricName: 'CPUUtilization', stat: 'Average', metric: 'sagemaker_cpu_percent', unit: 'percent' },
  { id: 'memory', namespace: INSTANCE_NAMESPACE, metricName: 'MemoryUtilization', stat: 'Average', metric: 'sagemaker_memory_percent', unit: 'percent' },
  { id: 'gpu', namespace: INSTANCE_NAMESPACE, metricName: 'GPUUtilization', stat: 'Average', metric: 'sagemaker_gpu_percent', unit: 'percent' },
  { id: 'gpuMemory', namespace: INSTANCE_NAMESPACE, metricName: 'GPUMemoryUtilization', stat: 'Average', metric: 'sagemaker_gpu_memory_percent', unit: 'percent' },
];
const HEALTH_METRICS = ['sagemaker_invocations', 'sagemaker_5xx_errors', 'sagemaker_model_latency_ms'];

/** The variant names, or null when the list is missing, too long, repeated or not valid as a whole. */
function variantNames(variants) {
  if (!Array.isArray(variants) || !variants.length || variants.length > MAX_VARIANTS) return null;
  const names = variants.map(variant => (typeof variant === 'string' ? variant : variant?.name));
  if (!names.every(isName)) return null;
  return new Set(names).size === names.length ? names : null;
}

/** What an application stores of the endpoint: half a list of variants would hide the rest. */
function sagemakerMetadata(metadata) {
  const endpointName = metadata?.endpointName;
  return {
    endpointName: isName(endpointName) ? endpointName : '',
    variants: variantNames(metadata?.variants) || [],
  };
}

/** { region, endpointName, variants } when all are known, or null. */
function endpointIdentity(resource) {
  const match = /^arn:[^:]+:sagemaker:([^:]+):\d{12}:endpoint\/([^/:]+)$/.exec(String(resource?.arn || resource?.key || ''));
  const variants = variantNames(resource?.metadata?.variants);
  if (!match || !variants) return null;
  // The ARN can carry the name in lower case, and CloudWatch dimensions are case sensitive.
  const endpointName = String(resource.metadata.endpointName || resource.name || '');
  if (!isName(endpointName) || endpointName.toLowerCase() !== match[2].toLowerCase()) return null;
  return { region: match[1], endpointName, variants };
}

// Neither ":" nor "/" is valid in a SageMaker name, so two variants never share a metric name, nor
// do two endpoints of an application whose variants are called the same ("AllTraffic").
const variantMetric = (metric, endpointName, variant) => `${metric}:${endpointName}/${variant}`;

/** The plan of lib/apm/awsMetricCollector.js, or null when the variants are not known. */
function sagemakerPlan(resource, { periodSeconds, windowMs }) {
  const identity = endpointIdentity(resource);
  if (!identity) return null;
  return {
    namespace: INVOCATION_NAMESPACE,
    dimensions: [{ Name: 'EndpointName', Value: identity.endpointName }],
    metrics: identity.variants.flatMap((variant, index) => VARIANT_METRICS.map(definition => ({
      ...definition,
      id: `v${index}_${definition.id}`,
      ...(definition.metric ? { metric: variantMetric(definition.metric, identity.endpointName, variant) } : {}),
      ...(definition.countId ? { countId: `v${index}_${definition.countId}` } : {}),
      dimensions: [{ Name: 'VariantName', Value: variant }],
    }))),
    periodSeconds,
    windowMs,
    region: identity.region,
    // Only finished periods, each read once, and nothing stored from an incomplete answer.
    exact: true,
  };
}

function attachError(message, code) {
  return Object.assign(new Error(message), { statusCode: 400, code });
}

/**
 * The metadata an attach may store for an endpoint, or null when it brings nothing new: no
 * variants (topology only, nothing is ever read) or the ones already stored. New variants are what
 * makes CloudWatch charge, so they need `consent` to exactly that:
 * { applicationId, arn, region, variants, metricsPerCollection }. Nothing here calls AWS.
 */
function consentedMetadata({ application, resource, metadata, consent }) {
  const given = metadata?.variants;
  if (given == null || (Array.isArray(given) && !given.length)) return null;
  const next = sagemakerMetadata({ endpointName: metadata.endpointName || resource.name, variants: given });
  const plan = next.endpointName && next.variants.length ? sagemakerPlan({ ...resource, metadata: next }, {}) : null;
  if (!plan) {
    throw attachError(`The metrics of this endpoint cannot be planned: it needs its ARN, its name and 1 to ${MAX_VARIANTS} valid, distinct variants`, 'SAGEMAKER_VARIANTS_INVALID');
  }
  const same = variants => Array.isArray(variants) && JSON.stringify([...variants].sort()) === JSON.stringify([...next.variants].sort());
  if (resource.metadata?.endpointName === next.endpointName && same(resource.metadata.variants)) return null;
  // Without a profile of its own, an application reads each resource in the region of its ARN.
  if (application.profileId && application.region !== plan.region) {
    throw attachError(`The endpoint is in ${plan.region} and the application reads ${application.region}`, 'REGION_MISMATCH');
  }
  const accepted = !!consent && consent.applicationId === application.id && consent.arn === (resource.arn || resource.key)
    && consent.region === plan.region && consent.metricsPerCollection === plan.metrics.length && same(consent.variants);
  if (!accepted) {
    throw attachError(`Collecting this endpoint asks CloudWatch for ${plan.metrics.length} metrics each time, which AWS charges for: accept that cost for this application, endpoint and variants (collectionCostConsent)`, 'COLLECTION_COST_CONSENT_REQUIRED');
  }
  return next;
}

/** The stored metrics that say whether every known variant is healthy, or null. */
function sagemakerHealthMetrics(resource) {
  const identity = endpointIdentity(resource);
  return identity && identity.variants.flatMap(variant => HEALTH_METRICS.map(metric => variantMetric(metric, identity.endpointName, variant)));
}

/** One { variant, errorRatePercent, latencyMs } per variant; null is "not measured", never zero. */
function sagemakerVariantHealth(metrics = []) {
  const variants = new Map();
  for (const row of metrics) {
    const match = /^(sagemaker_[a-z0-9_]+):(.+)$/.exec(String(row.metricName || ''));
    if (!match) continue;
    if (!variants.has(match[2])) variants.set(match[2], {});
    variants.get(match[2])[match[1]] = row;
  }
  const number = value => (typeof value === 'number' && Number.isFinite(value) ? value : null);
  return [...variants].map(([variant, rows]) => {
    const invocations = number(rows.sagemaker_invocations?.sum);
    const errors = number(rows.sagemaker_5xx_errors?.sum);
    return {
      variant,
      errorRatePercent: invocations > 0 && errors != null ? (errors * 100) / invocations : null,
      latencyMs: number(rows.sagemaker_model_latency_ms?.average),
    };
  });
}

module.exports = {
  MAX_VARIANTS, METRICS_PER_VARIANT: VARIANT_METRICS.length,
  consentedMetadata, sagemakerHealthMetrics, sagemakerMetadata, sagemakerPlan, sagemakerVariantHealth, variantNames,
};
