import { apmResourceIcon, apmResourceLabel } from './resourcePresentation'
import { formatNumber } from '../../../composables/useI18n'

// Single provider-agnostic source of truth for which metrics each resource type exposes.
// Adding EC2, Cloud SQL, an Ingress collector or any future provider means adding one entry
// here; no Observability component needs to change.

export const METRIC_FORMATS = Object.freeze({
  number: 'number',
  bytes: 'bytes',
  ms: 'ms',
  percent: 'percent',
  cores: 'cores',
  pair: 'pair',
})

const CLOUDWATCH_COLLECTIONS_PER_MONTH = 48 * 30

// SageMaker endpoints (#217), as lib/apm/sagemakerMetrics.js plans them: 9 metrics per variant, and
// each of the two latencies also asks for its number of samples.
const SAGEMAKER_QUERIES_PER_VARIANT = 11
const SAGEMAKER_MAX_VARIANTS = 10
const SAGEMAKER_NAME = /^[a-zA-Z0-9](?:-*[a-zA-Z0-9]){0,62}$/
// The pattern does not bound the hyphens: AWS limits the length apart.
const isSagemakerName = value => typeof value === 'string' && value.length <= 63 && SAGEMAKER_NAME.test(value)

function sagemakerQueryCount(resource) {
  const arnName = /^arn:[^:]+:sagemaker:[^:]+:\d{12}:endpoint\/([^/:]+)$/.exec(String(resource.arn || resource.key || ''))?.[1]
  const endpointName = String(resource.metadata?.endpointName || resource.name || '')
  const variants = Array.isArray(resource.metadata?.variants) ? resource.metadata.variants : []
  const known = arnName && isSagemakerName(endpointName) && endpointName.toLowerCase() === arnName.toLowerCase()
    && variants.length <= SAGEMAKER_MAX_VARIANTS && new Set(variants).size === variants.length
    && variants.every(isSagemakerName)
  return known ? variants.length * SAGEMAKER_QUERIES_PER_VARIANT : 0
}

/**
 * An endpoint of the SageMaker inventory as an application resource. Shadow variants are left out,
 * and an endpoint not read in full has no known variants: no plan and no cost to accept.
 */
export function sagemakerEndpointResource(endpoint) {
  const variants = endpoint.detail === 'loaded' && Array.isArray(endpoint.variants) ? endpoint.variants : []
  return {
    provider: 'aws',
    type: 'sagemaker-endpoint',
    key: endpoint.arn,
    arn: endpoint.arn,
    name: endpoint.name,
    kind: 'AWS::SageMaker::Endpoint',
    metadata: { endpointName: endpoint.name, variants: variants.map(variant => variant?.name) },
    associationSource: 'manual',
  }
}

export function cloudWatchMetricCount(resource) {
  if (resource?.type === 'sagemaker-endpoint') return sagemakerQueryCount(resource)
  if (resource?.type === 'ec2') return 4
  if (resource?.type === 's3') return 2
  if (resource?.type !== 'elb') return 0
  const arn = String(resource.arn || resource.key || '')
  const type = /:loadbalancer\/(app|net)\//.exec(arn)?.[1]
  if (!type) return 0
  const targetGroups = Array.isArray(resource.metadata?.targetGroups) ? resource.metadata.targetGroups : []
  const validGroups = targetGroups.filter(group => /:targetgroup\//.test(typeof group === 'string' ? group : group?.arn || '')).length
  return (type === 'app' ? 5 + validGroups * 2 : 4 + validGroups)
}

export function estimateCloudWatchMonthlyCost(resources = []) {
  const metricCount = resources.reduce((total, resource) => total + cloudWatchMetricCount(resource), 0)
  const requestableResources = resources.filter(resource => cloudWatchMetricCount(resource) > 0).length
  return {
    metricsPerCollection: metricCount,
    requestsPerMonth: requestableResources * CLOUDWATCH_COLLECTIONS_PER_MONTH,
    monthlyUsd: metricCount * CLOUDWATCH_COLLECTIONS_PER_MONTH * 0.01 / 1000,
  }
}

const LAMBDA_CATALOG = {
  kpis: [
    {
      id: 'invocations',
      labelKey: 'apm.observedInvocations',
      metric: 'invocations_observed',
      aggregate: 'sum',
      format: METRIC_FORMATS.number,
      detailKey: 'apm.reportLines',
    },
    {
      id: 'errorRate',
      labelKey: 'apm.observedErrorRate',
      metric: 'errors_observed',
      overMetric: 'invocations_observed',
      aggregate: 'ratio',
      format: METRIC_FORMATS.percent,
      detailKey: 'apm.signals',
      detailMetric: 'errors_observed',
    },
    {
      id: 'duration',
      labelKey: 'apm.averageDuration',
      metric: 'duration_ms',
      aggregate: 'average',
      format: METRIC_FORMATS.ms,
      detailKey: 'apm.lambdaExecution',
    },
  ],
  charts: [
    { metric: 'invocations_observed', labelKey: 'apm.observedInvocations', unit: '', color: '#58a6ff' },
    { metric: 'errors_observed', labelKey: 'apm.observedErrors', unit: '', color: '#f85149' },
    { metric: 'duration_ms', labelKey: 'apm.lambdaDuration', unit: 'ms', color: '#d29922' },
  ],
}

const KUBERNETES_WORKLOAD_CATALOG = {
  kpis: [
    {
      id: 'readyPods',
      labelKey: 'apm.readyPods',
      metric: 'pods_ready',
      overMetric: 'pods_total',
      aggregate: 'pair',
      format: METRIC_FORMATS.pair,
      detailKey: 'apm.restarts',
      detailMetric: 'restarts_delta',
    },
    {
      id: 'cpu',
      labelKey: 'apm.averageCpu',
      metric: 'cpu_cores',
      aggregate: 'average',
      format: METRIC_FORMATS.cores,
      detailKey: 'apm.metricsApi',
    },
    {
      id: 'memory',
      labelKey: 'apm.averageMemory',
      metric: 'memory_bytes',
      aggregate: 'average',
      format: METRIC_FORMATS.bytes,
      detailKey: 'apm.metricsApi',
    },
    {
      id: 'logs',
      labelKey: 'apm.logVolume',
      metric: 'log_bytes',
      aggregate: 'average',
      format: METRIC_FORMATS.bytes,
      detailKey: 'apm.prometheusSource',
    },
  ],
  charts: [
    { metric: 'cpu_cores', labelKey: 'apm.kubernetesCpu', unit: '', color: '#3fb950' },
    { metric: 'memory_bytes', labelKey: 'apm.kubernetesMemory', unit: 'bytes', color: '#a371f7' },
    { metric: 'log_bytes', labelKey: 'apm.logVolume', unit: 'bytes', color: '#d29922' },
    { metric: 'pods_ready', labelKey: 'apm.readyPods', unit: '', color: '#39c5cf' },
  ],
}

// A Pod is a single Pod: repeating the workload's ready/total pair here would just restate the
// section's own resource count, so only its actual usage is reported.
const KUBERNETES_POD_CATALOG = {
  kpis: [
    { id: 'cpu', labelKey: 'apm.averageCpu', metric: 'cpu_cores', aggregate: 'average', format: METRIC_FORMATS.cores, detailKey: 'apm.metricsApi' },
    { id: 'memory', labelKey: 'apm.averageMemory', metric: 'memory_bytes', aggregate: 'average', format: METRIC_FORMATS.bytes, detailKey: 'apm.metricsApi' },
    { id: 'logs', labelKey: 'apm.logVolume', metric: 'log_bytes', aggregate: 'average', format: METRIC_FORMATS.bytes, detailKey: 'apm.prometheusSource' },
    { id: 'restarts', labelKey: 'apm.podRestarts', metric: 'restarts_delta', aggregate: 'sum', format: METRIC_FORMATS.number, detailKey: 'apm.metricsApi' },
  ],
  charts: [
    { metric: 'cpu_cores', labelKey: 'apm.kubernetesCpu', unit: '', color: '#3fb950' },
    { metric: 'memory_bytes', labelKey: 'apm.kubernetesMemory', unit: 'bytes', color: '#a371f7' },
    { metric: 'log_bytes', labelKey: 'apm.logVolume', unit: 'bytes', color: '#d29922' },
  ],
}

// A Service has no usage of its own; what it adds over its workload is how many Pods it routes to.
const KUBERNETES_SERVICE_CATALOG = {
  kpis: [
    {
      id: 'routedPods',
      labelKey: 'apm.routedPods',
      metric: 'pods_ready',
      overMetric: 'pods_total',
      aggregate: 'pair',
      format: METRIC_FORMATS.pair,
      detailKey: 'apm.metricsApi',
    },
  ],
  charts: [
    { metric: 'pods_ready', labelKey: 'apm.routedPods', unit: '', color: '#39c5cf' },
  ],
}

const KUBERNETES_NODE_CATALOG = {
  kpis: [
    { id: 'cpu', labelKey: 'apm.nodeCpuUsed', metric: 'cpu_cores', aggregate: 'average', format: METRIC_FORMATS.cores, detailKey: 'apm.prometheusSource' },
    { id: 'memory', labelKey: 'apm.nodeMemoryUsed', metric: 'memory_bytes', aggregate: 'average', format: METRIC_FORMATS.bytes, detailKey: 'apm.prometheusSource' },
    { id: 'hostedPods', labelKey: 'apm.hostedPods', metric: 'pods_total', aggregate: 'average', format: METRIC_FORMATS.number, detailKey: 'apm.prometheusSource' },
    { id: 'cpuCapacity', labelKey: 'apm.cpuCapacity', metric: 'node_cpu_capacity_cores', aggregate: 'average', format: METRIC_FORMATS.cores, detailKey: 'apm.prometheusSource' },
    { id: 'memoryCapacity', labelKey: 'apm.memoryCapacity', metric: 'node_memory_capacity_bytes', aggregate: 'average', format: METRIC_FORMATS.bytes, detailKey: 'apm.prometheusSource' },
  ],
  charts: [
    { metric: 'cpu_cores', labelKey: 'apm.nodeCpuUsed', unit: '', color: '#3fb950' },
    { metric: 'memory_bytes', labelKey: 'apm.nodeMemoryUsed', unit: 'bytes', color: '#a371f7' },
    { metric: 'pods_total', labelKey: 'apm.hostedPods', unit: '', color: '#39c5cf' },
  ],
}

// No ingress controller is guaranteed to be scraped by Prometheus, so this reports the routing
// inventory read from the Kubernetes API rather than traffic that may not exist.
const KUBERNETES_INGRESS_CATALOG = {
  kpis: [
    { id: 'rules', labelKey: 'apm.ingressRules', metric: 'ingress_rules', aggregate: 'average', format: METRIC_FORMATS.number, detailKey: 'apm.kubernetesApiSource' },
    { id: 'paths', labelKey: 'apm.ingressPaths', metric: 'ingress_paths', aggregate: 'average', format: METRIC_FORMATS.number, detailKey: 'apm.kubernetesApiSource' },
    { id: 'hosts', labelKey: 'apm.ingressHosts', metric: 'ingress_hosts', aggregate: 'average', format: METRIC_FORMATS.number, detailKey: 'apm.kubernetesApiSource' },
    { id: 'tls', labelKey: 'apm.ingressTlsHosts', metric: 'ingress_tls_hosts', aggregate: 'average', format: METRIC_FORMATS.number, detailKey: 'apm.kubernetesApiSource' },
  ],
  charts: [],
}

// Types Architecture already discovers and correlates, but no collector reports metrics for yet.
// They are listed on purpose so the UI can show the inventory and explain the gap instead of
// silently omitting them.
const TOPOLOGY_ONLY = { kpis: [], charts: [] }

const EC2_CATALOG = {
  kpis: [
    { id: 'cpu', labelKey: 'apm.averageCpu', metric: 'cpu_percent', aggregate: 'average', format: METRIC_FORMATS.percent, detailKey: 'apm.cloudWatchSource' },
    { id: 'networkIn', labelKey: 'apm.networkIn', metric: 'network_in_bytes', aggregate: 'sum', format: METRIC_FORMATS.bytes, detailKey: 'apm.cloudWatchSource' },
    { id: 'networkOut', labelKey: 'apm.networkOut', metric: 'network_out_bytes', aggregate: 'sum', format: METRIC_FORMATS.bytes, detailKey: 'apm.cloudWatchSource' },
    { id: 'statusCheck', labelKey: 'apm.failedStatusChecks', metric: 'status_check_failed', aggregate: 'sum', format: METRIC_FORMATS.number, detailKey: 'apm.cloudWatchSource' },
  ],
  charts: [
    { metric: 'cpu_percent', labelKey: 'apm.averageCpu', unit: '%', color: '#3fb950' },
    { metric: 'network_in_bytes', labelKey: 'apm.networkIn', unit: 'bytes', color: '#58a6ff' },
    { metric: 'network_out_bytes', labelKey: 'apm.networkOut', unit: 'bytes', color: '#a371f7' },
  ],
}

// S3 storage metrics are published once a day, so they read as a level rather than a rate.
const S3_CATALOG = {
  kpis: [
    { id: 'storage', labelKey: 'apm.storageUsed', metric: 'storage_bytes', aggregate: 'average', format: METRIC_FORMATS.bytes, detailKey: 'apm.cloudWatchDaily' },
    { id: 'objects', labelKey: 'apm.objectCount', metric: 'object_count', aggregate: 'average', format: METRIC_FORMATS.number, detailKey: 'apm.cloudWatchDaily' },
  ],
  charts: [
    { metric: 'storage_bytes', labelKey: 'apm.storageUsed', unit: 'bytes', color: '#d29922' },
  ],
}

const ELB_CATALOG = {
  kpis: [
    { id: 'requests', labelKey: 'apm.elbRequests', metric: 'elb_request_count', aggregate: 'sum', format: METRIC_FORMATS.number, detailKey: 'apm.cloudWatchSource' },
    { id: 'errorRate', labelKey: 'apm.elb5xxRate', metric: 'elb_target_5xx_count', additionalMetrics: ['elb_5xx_count'], overMetric: 'elb_request_count', aggregate: 'ratio', format: METRIC_FORMATS.percent, detailKey: 'apm.cloudWatchSource' },
    { id: 'targetErrors', labelKey: 'apm.elbTarget5xx', metric: 'elb_target_5xx_count', aggregate: 'sum', format: METRIC_FORMATS.number, detailKey: 'apm.cloudWatchSource' },
    { id: 'elbErrors', labelKey: 'apm.elbGenerated5xx', metric: 'elb_5xx_count', aggregate: 'sum', format: METRIC_FORMATS.number, detailKey: 'apm.cloudWatchSource' },
    { id: 'latencyP95', labelKey: 'apm.elbLatencyP95', metric: 'elb_target_response_time_p95_ms', aggregate: 'average', format: METRIC_FORMATS.ms, detailKey: 'apm.cloudWatchSource' },
  ],
  charts: [
    { metric: 'elb_request_count', labelKey: 'apm.elbRequests', unit: '', color: '#58a6ff' },
    { metric: 'elb_target_5xx_count', labelKey: 'apm.elbTarget5xx', unit: '', color: '#f85149' },
    { metric: 'elb_5xx_count', labelKey: 'apm.elbGenerated5xx', unit: '', color: '#d29922' },
    { metric: 'elb_target_response_time_p95_ms', labelKey: 'apm.elbLatencyP95', unit: 'ms', color: '#3fb950' },
  ],
}

const CLOUD_RUN_CATALOG = {
  kpis: [
    { id: 'requests', labelKey: 'apm.cloudRunRequests', metric: 'gcp_run_requests', aggregate: 'sum', format: METRIC_FORMATS.number, detailKey: 'apm.cloudMonitoringSource' },
    { id: 'errorRate', labelKey: 'apm.cloudRun5xxRate', metric: 'gcp_run_5xx', overMetric: 'gcp_run_requests', aggregate: 'ratio', format: METRIC_FORMATS.percent, detailKey: 'apm.cloudMonitoringSource' },
    { id: 'latencyP95', labelKey: 'apm.cloudRunLatencyP95', metric: 'gcp_run_latency_p95_ms', aggregate: 'average', format: METRIC_FORMATS.ms, detailKey: 'apm.cloudMonitoringSource' },
  ],
  charts: [
    { metric: 'gcp_run_requests', labelKey: 'apm.cloudRunRequests', unit: '', color: '#58a6ff' },
    { metric: 'gcp_run_5xx', labelKey: 'apm.cloudRun5xx', unit: '', color: '#f85149' },
    { metric: 'gcp_run_latency_p95_ms', labelKey: 'apm.cloudRunLatencyP95', unit: 'ms', color: '#3fb950' },
  ],
}

// Its metrics are named per variant ("sagemaker_invocations:endpoint/variant"), so what is drawn
// comes from the metrics it has: see variantCharts and variantKpis.
const SAGEMAKER_CATALOG = { kpis: [], charts: [], perVariant: true }
const SAGEMAKER_CHARTS = {
  sagemaker_invocations: { labelKey: 'apm.sagemaker.invocations', unit: '', color: '#58a6ff' },
  sagemaker_5xx_errors: { labelKey: 'apm.sagemaker.errors5xx', unit: '', color: '#f85149' },
  sagemaker_4xx_errors: { labelKey: 'apm.sagemaker.errors4xx', unit: '', color: '#d29922' },
  sagemaker_model_latency_ms: { labelKey: 'apm.sagemaker.modelLatency', unit: 'ms', color: '#3fb950' },
  sagemaker_overhead_latency_ms: { labelKey: 'apm.sagemaker.overheadLatency', unit: 'ms', color: '#39c5cf' },
  sagemaker_cpu_percent: { labelKey: 'apm.sagemaker.cpu', unit: '%', color: '#a371f7' },
  sagemaker_memory_percent: { labelKey: 'apm.sagemaker.memory', unit: '%', color: '#db61a2' },
  sagemaker_gpu_percent: { labelKey: 'apm.sagemaker.gpu', unit: '%', color: '#f0883e' },
  sagemaker_gpu_memory_percent: { labelKey: 'apm.sagemaker.gpuMemory', unit: '%', color: '#8b949e' },
}

/** The charts of the SageMaker metrics among `names`, by variant. */
export function variantCharts(names = []) {
  const order = Object.keys(SAGEMAKER_CHARTS)
  return names.map(metric => {
    const [base, variant] = metric.split(':')
    return variant && SAGEMAKER_CHARTS[base] ? { metric, base, params: { variant }, ...SAGEMAKER_CHARTS[base] } : null
  }).filter(Boolean)
    .sort((a, b) => a.params.variant.localeCompare(b.params.variant) || order.indexOf(a.base) - order.indexOf(b.base))
    .map(({ base, ...chart }) => chart)
}

/** Traffic, error rate and latency of each variant. A rate needs both of its metrics. */
function variantKpis(metricsByName) {
  const common = { detailKey: 'apm.cloudWatchSource' }
  return variantCharts(Object.keys(metricsByName)).flatMap(({ metric, params, labelKey }) => {
    const [base, variant] = metric.split(':')
    if (base === 'sagemaker_invocations') return [{ ...common, id: metric, labelKey, params, metric, aggregate: 'sum', format: METRIC_FORMATS.number }]
    if (base === 'sagemaker_model_latency_ms') return [{ ...common, id: metric, labelKey, params, metric, aggregate: 'average', format: METRIC_FORMATS.ms }]
    if (base === 'sagemaker_5xx_errors') {
      return [{ ...common, id: `rate:${variant}`, labelKey: 'apm.sagemaker.errorRate', params, metric, overMetric: `sagemaker_invocations:${variant}`, aggregate: 'ratio', format: METRIC_FORMATS.percent }]
    }
    return []
  })
}

export const RESOURCE_METRIC_CATALOG = Object.freeze({
  'sagemaker-endpoint': SAGEMAKER_CATALOG,
  lambda: LAMBDA_CATALOG,
  kubernetes: KUBERNETES_WORKLOAD_CATALOG,
  ec2: EC2_CATALOG,
  s3: S3_CATALOG,
  elb: ELB_CATALOG,
  sqs: TOPOLOGY_ONLY,
  eventbridge: TOPOLOGY_ONLY,
  stepfunctions: TOPOLOGY_ONLY,
  ecs: TOPOLOGY_ONLY,
  sns: TOPOLOGY_ONLY,
  dynamodb: TOPOLOGY_ONLY,
  eks: TOPOLOGY_ONLY,
  rds: TOPOLOGY_ONLY,
  apigateway: TOPOLOGY_ONLY,
  cloudfront: TOPOLOGY_ONLY,
  autoscaling: TOPOLOGY_ONLY,
  elasticache: TOPOLOGY_ONLY,
  'gcp-cloud-run': CLOUD_RUN_CATALOG,
  'gcp-function': TOPOLOGY_ONLY,
  'vercel-project': TOPOLOGY_ONLY,
  // Proxmox VE (#195): in the topology, no metrics collected yet.
  'proxmox-node': TOPOLOGY_ONLY,
  'proxmox-qemu': TOPOLOGY_ONLY,
  'proxmox-lxc': TOPOLOGY_ONLY,
  'proxmox-storage': TOPOLOGY_ONLY,
  // Docker hosts and Databases connections (#197): in the topology, no metrics collected.
  'docker-host': TOPOLOGY_ONLY,
  'docker-container': TOPOLOGY_ONLY,
  'docker-compose': TOPOLOGY_ONLY,
  'docker-volume': TOPOLOGY_ONLY,
  'docker-network': TOPOLOGY_ONLY,
  'database-connection': TOPOLOGY_ONLY,
})

// Which catalog applies to each Kubernetes kind. Anything absent is topology-only, which is the
// honest default: no collector reports it.
const KUBERNETES_KIND_CATALOGS = Object.freeze({
  Deployment: KUBERNETES_WORKLOAD_CATALOG,
  StatefulSet: KUBERNETES_WORKLOAD_CATALOG,
  DaemonSet: KUBERNETES_WORKLOAD_CATALOG,
  Pod: KUBERNETES_POD_CATALOG,
  Service: KUBERNETES_SERVICE_CATALOG,
  Node: KUBERNETES_NODE_CATALOG,
  Ingress: KUBERNETES_INGRESS_CATALOG,
})

export function catalogFor(resourceType, kind = '') {
  if (resourceType === 'kubernetes') return KUBERNETES_KIND_CATALOGS[kind] || TOPOLOGY_ONLY
  return RESOURCE_METRIC_CATALOG[resourceType] || TOPOLOGY_ONLY
}

export function formatMetricValue(value, format) {
  if (value == null || Number.isNaN(value)) return '-'
  if (format === METRIC_FORMATS.bytes) {
    if (!value) return '-'
    if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(2)} GiB`
    return `${(value / 1024 ** 2).toFixed(1)} MiB`
  }
  if (format === METRIC_FORMATS.ms) return `${formatNumber(value, { maximumFractionDigits: 1 })} ms`
  if (format === METRIC_FORMATS.cores) return `${formatNumber(value, { maximumFractionDigits: 3 })} cores`
  if (format === METRIC_FORMATS.percent) return `${value.toFixed(1)}%`
  return formatNumber(value, { maximumFractionDigits: 0 })
}

function metricValue(metricsByName, name, aggregate) {
  const entry = metricsByName[name]
  if (!entry) return null
  return aggregate === 'average' ? (entry.count ? entry.sum / entry.count : null) : entry.sum
}

function kpiValue(kpi, metricsByName) {
  if (kpi.aggregate === 'ratio') {
    const over = metricValue(metricsByName, kpi.overMetric, 'sum')
    const value = (metricValue(metricsByName, kpi.metric, 'sum') || 0) +
      (kpi.additionalMetrics || []).reduce((sum, metric) => sum + (metricValue(metricsByName, metric, 'sum') || 0), 0)
    if (!over) return null
    return ((value || 0) / over) * 100
  }
  if (kpi.aggregate === 'pair') {
    const total = metricValue(metricsByName, kpi.overMetric, 'sum')
    if (!total) return null
    const value = metricValue(metricsByName, kpi.metric, 'sum') || 0
    return `${formatNumber(value)} / ${formatNumber(total)}`
  }
  return metricValue(metricsByName, kpi.metric, kpi.aggregate)
}

function sectionKey(resourceType, kind) {
  return kind ? `${resourceType}:${kind}` : resourceType
}

// One metric name can now be charted several times (once per resource type/kind),
// so series are cached under a composite key instead of the bare metric name.
export function seriesKey(chart) {
  return `${chart.metric}@${sectionKey(chart.resourceType, chart.kind)}`
}

/**
 * Builds one section per resource type (per Kubernetes kind) actually present in the
 * application, each carrying its own KPIs and chart definitions from the catalog.
 */
export function buildResourceMetricSections({ resources = [], metricsByResourceType = [] } = {}) {
  const groups = new Map()
  for (const resource of resources) {
    const resourceType = resource.type
    if (!resourceType) continue
    const kind = resourceType === 'kubernetes' ? (resource.kind || '') : ''
    const key = sectionKey(resourceType, kind)
    const group = groups.get(key) || { resourceType, kind, resourceCount: 0 }
    group.resourceCount += 1
    groups.set(key, group)
  }

  const metricsByKey = new Map()
  for (const row of metricsByResourceType) {
    const kind = row.resourceType === 'kubernetes' ? (row.kind || '') : ''
    const key = sectionKey(row.resourceType, kind)
    const bucket = metricsByKey.get(key) || {}
    bucket[row.metricName] = row
    metricsByKey.set(key, bucket)
  }

  return [...groups.values()]
    .map(group => {
      const key = sectionKey(group.resourceType, group.kind)
      const catalog = catalogFor(group.resourceType, group.kind)
      const metricsByName = metricsByKey.get(key) || {}
      const collectsMetrics = catalog.kpis.length > 0 || catalog.charts.length > 0 || !!catalog.perVariant
      const targetGroupKpis = catalog.perVariant ? variantKpis(metricsByName) : group.resourceType === 'elb'
        ? Object.keys(metricsByName).filter(metric => /^elb_healthy_host_count_/.test(metric)).map(metric => ({
          id: metric,
          labelKey: 'apm.elbHealthyHosts',
          params: { targetGroup: metric.replace('elb_healthy_host_count_', '').replace(/_/g, ' ') },
          metric,
          aggregate: 'average',
          format: METRIC_FORMATS.number,
          detailKey: 'apm.cloudWatchSource',
        }))
        : []
      const targetGroupCharts = catalog.perVariant ? variantCharts(Object.keys(metricsByName)) : group.resourceType === 'elb'
        ? Object.keys(metricsByName).flatMap(metric => {
          const healthy = /^elb_healthy_host_count_(.+)$/.exec(metric)
          const unhealthy = /^elb_unhealthy_host_count_(.+)$/.exec(metric)
          const match = healthy || unhealthy
          if (!match) return []
          return [{
            metric,
            labelKey: healthy ? 'apm.elbHealthyHosts' : 'apm.elbUnhealthyHosts',
            params: { targetGroup: match[1].replace(/_/g, ' ') },
            unit: '',
            color: healthy ? '#3fb950' : '#f85149',
          }]
        })
        : []
      // Every section leads with how many resources of this type the application has: that count
      // comes from the inventory, so it is answerable even when no collector reports the type.
      const kpis = [
        {
          id: 'resourceCount',
          labelKey: 'apm.resourceCountKpi',
          detailKey: collectsMetrics ? null : 'apm.topologyOnly',
          detailValue: null,
          value: formatNumber(group.resourceCount),
        },
        ...catalog.kpis.map(kpi => {
          const value = kpiValue(kpi, metricsByName)
          return {
            id: kpi.id,
            labelKey: kpi.labelKey,
            detailKey: kpi.detailKey,
            detailValue: kpi.detailMetric ? metricValue(metricsByName, kpi.detailMetric, 'sum') || 0 : null,
            value: kpi.aggregate === 'pair' ? (value ?? '-') : formatMetricValue(value, kpi.format),
          }
        }),
        ...targetGroupKpis.map(kpi => ({
          ...kpi,
          detailValue: null,
          value: formatMetricValue(kpiValue(kpi, metricsByName), kpi.format),
        })),
      ]
      return {
        key,
        resourceType: group.resourceType,
        kind: group.kind,
        label: apmResourceLabel({ type: group.resourceType, kind: group.kind }),
        icon: apmResourceIcon({ type: group.resourceType, kind: group.kind }),
        resourceCount: group.resourceCount,
        collectsMetrics,
        hasData: Object.keys(metricsByName).length > 0,
        kpis,
        charts: [...catalog.charts, ...targetGroupCharts].map(chart => ({ ...chart, resourceType: group.resourceType, kind: group.kind })),
      }
    })
    .sort((left, right) => {
      if (left.collectsMetrics !== right.collectsMetrics) return left.collectsMetrics ? -1 : 1
      return left.label.localeCompare(right.label)
    })
}
