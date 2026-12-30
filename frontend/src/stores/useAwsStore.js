/**
 * stores/useAwsStore.js
 * Pinia store for Amazon Web Services resources.
 *
 * All API calls inject X-Profile-Id from the activeProfileId state.
 * Desktop-ready: apiFetch can be replaced by an Electron IPC adapter.
 */
import { acceptHMRUpdate, defineStore } from 'pinia'
import { ref, watch } from 'vue'
import { useApi } from '../composables/useApi'
import { settings } from '../composables/useSettings'
import { useI18n } from '../composables/useI18n'

const { t } = useI18n()

// Background auto-refresh runs every few seconds. Data that is billed
// (GetMetricData: USD 0.01 per 1,000 metrics, not in the free tier) or that
// covers 24h windows is reused for a while; only a manual refresh forces it.
// The times are chosen in Options; these are the defaults.
export const OVERVIEW_TTL_MS = 5 * 60 * 1000
export const INSIGHTS_TTL_MS = 15 * 60 * 1000
export const ACTIVITY_TTL_MS = 15 * 60 * 1000
export const ADVISOR_TTL_MS = 15 * 60 * 1000
const DEFAULT_COST_CACHE_HOURS = 12
const ttlMs = (minutes, fallback) => (Number(minutes) > 0 ? Number(minutes) * 60 * 1000 : fallback)

export const useAwsStore = defineStore('aws', () => {
  const { apiFetch: request } = useApi()
  let backgroundRequests = 0

  // ─── State ──────────────────────────────────────────────────────────────────
  const activeProfileId  = ref(null)
  const overview         = ref(null)
  const overviewInsights = ref(null)
  const overviewAdvisor  = ref(null)
  const s3Advisor        = ref(null)
  const regions          = ref([])
  const accountContext   = ref(null) // { profileId, account, region } for operation confirmations
  const eksClusters      = ref([])
  const ecsServices      = ref([])
  const ec2Instances     = ref([])
  // EBS volumes of the region: { volumes, summary, truncated } (GET /ebs, DescribeVolumes, free).
  const ebsVolumes       = ref({ volumes: [], summary: null, truncated: false })
  const lambdas          = ref([])
  const apiGateways      = ref([])
  const s3Buckets        = ref([])
  const ecrRepos         = ref([])
  const vpcs             = ref([])
  const eventBridgeRules = ref([])
  const stepFunctions    = ref([])
  // New services
  const glueJobs         = ref([])
  const glueDatabases    = ref([])
  const rdsClusters      = ref([])
  const docdbClusters    = ref([])
  const dynamoTables     = ref([])
  const athenaWorkgroups = ref([])
  const cloudfrontDists  = ref([])
  const route53Zones     = ref([])
  const cognitoUserPools = ref([])
  const secrets          = ref([])
  const cwDashboards     = ref([])
  const lambdaActivity   = ref(null)
  const stepFnActivity   = ref(null)
  // When each cached block was fetched, and for which profile/resource set.
  const sqsQueues        = ref([])
  const sqsTruncated     = ref(false)
  // Elastic Load Balancing (GET /elb): ALB/NLB/GWLB/Classic with listeners and target health
  const loadBalancers            = ref([])
  const loadBalancersTruncated   = ref(false)
  const loadBalancersUnavailable = ref([])
  const sqsActivity      = ref(null)
  const snsTopics        = ref([])
  const snsTruncated     = ref(false)
  const snsActivity      = ref(null)
  const sesData          = ref(null)
  const sesMetrics       = ref(null)
  const fetchedAt = { overview: null, insights: null, advisor: null, lambda: null, stepfn: null, sqs: null, sns: null, ses: null }
  function isFresh(kind, ttl, key) {
    const entry = fetchedAt[kind]
    return !!entry && entry.key === key && Date.now() - entry.at < ttl
  }
  function markFetched(kind, key) {
    fetchedAt[kind] = { at: Date.now(), key }
  }
  const dataPipelines    = ref([])
  const bedrockModels    = ref([])
  // SageMaker AI inventory (GET /sagemaker): { resources: { source: rows | null }, truncated, unavailable }
  const sagemaker        = ref(null)
  const sagemakerPrices        = ref(null)
  const sagemakerPricesLoading = ref(false)
  const sagemakerPricesError   = ref(null)
  let sagemakerPricesRequest = 0
  const lexBots          = ref([])
  const cfnStacks        = ref([])
  const loading          = ref(false)
  const error            = ref(null)
  const accessRequest    = ref(null)
  // A new request clears the error; drop the access request with it.
  watch(error, value => { if (!value) accessRequest.value = null })

  // ─── Helpers ─────────────────────────────────────────────────────────────────

  function headers() {
    if (!activeProfileId.value) throw new Error(t('store.noAwsProfile'))
    return { 'X-Profile-Id': activeProfileId.value }
  }

  // Permission errors come with an access request (IAM actions + policy).
  function setError(e) {
    error.value = e.message
    accessRequest.value = e.details?.access || null
  }

  function apiFetch(path, options = {}) {
    return request(path, {
      ...options,
      background: backgroundRequests > 0,
      stabilize: true,
    })
  }

  async function runInBackground(callback) {
    backgroundRequests += 1
    try {
      const pending = callback()
      loading.value = false
      return await pending
    } finally {
      backgroundRequests -= 1
      loading.value = false
    }
  }

  // ─── Actions ─────────────────────────────────────────────────────────────────

  function setActiveProfile(id) {
    activeProfileId.value  = id
    overview.value         = null
    overviewInsights.value = null
    overviewAdvisor.value  = null
    s3Advisor.value        = null
    regions.value          = []
    accountContext.value   = null
    eksClusters.value      = []
    ecsServices.value      = []
    ec2Instances.value     = []
    ebsVolumes.value       = { volumes: [], summary: null, truncated: false }
    lambdas.value          = []
    apiGateways.value      = []
    s3Buckets.value        = []
    ecrRepos.value         = []
    vpcs.value             = []
    eventBridgeRules.value = []
    stepFunctions.value    = []
    sqsQueues.value        = []
    sqsActivity.value      = null
    snsTopics.value        = []
    snsActivity.value      = null
    sesData.value          = null
    sesMetrics.value       = null
    glueJobs.value         = []
    glueDatabases.value    = []
    rdsClusters.value      = []
    docdbClusters.value    = []
    dynamoTables.value     = []
    athenaWorkgroups.value = []
    cloudfrontDists.value  = []
    loadBalancers.value    = []
    loadBalancersTruncated.value   = false
    loadBalancersUnavailable.value = []
    route53Zones.value     = []
    cognitoUserPools.value = []
    secrets.value          = []
    cwDashboards.value     = []
    lambdaActivity.value   = null
    stepFnActivity.value   = null
    Object.keys(fetchedAt).forEach(kind => { fetchedAt[kind] = null })
    dataPipelines.value    = []
    bedrockModels.value    = []
    sagemaker.value        = null
    sagemakerPrices.value        = null
    sagemakerPricesLoading.value = false
    sagemakerPricesError.value   = null
    sagemakerPricesRequest += 1
    lexBots.value          = []
    cfnStacks.value        = []
  }

  // Environment overview: identity, regions and resource counts per service.
  // Errors are thrown to the caller, which keeps the previous overview visible.
  async function fetchOverview({ force = false } = {}) {
    const key = activeProfileId.value
    if (!force && overview.value && isFresh('overview', ttlMs(settings.awsOverviewCacheMin, OVERVIEW_TTL_MS), key)) return overview.value
    const data = await apiFetch('/api/cloud/aws/overview', { headers: headers() })
    markFetched('overview', key)
    overview.value = data
    if (data?.regions?.available) regions.value = data.regions.items.map(name => ({ name }))
    return data
  }

  // Costs (cached 12h server-side; refreshCosts forces a billed Cost Explorer
  // call), Lambda activity and services outside KUA.
  async function fetchOverviewInsights({ refreshCosts = false, force = false } = {}) {
    const key = activeProfileId.value
    if (!force && !refreshCosts && overviewInsights.value && isFresh('insights', ttlMs(settings.awsInsightsCacheMin, INSIGHTS_TTL_MS), key)) return overviewInsights.value
    const params = new URLSearchParams()
    if (refreshCosts) params.set('refreshCosts', '1')
    const costHours = Number(settings.awsCostCacheHours)
    if (costHours > 0 && costHours !== DEFAULT_COST_CACHE_HOURS) params.set('costCacheHours', String(costHours))
    const query = params.toString() ? `?${params}` : ''
    const data = await apiFetch(`/api/cloud/aws/overview/insights${query}`, { headers: headers() })
    markFetched('insights', key)
    overviewInsights.value = data
    return data
  }

  // Good-practice checks (free control-plane APIs, cached 15 min server-side);
  // refresh forces a new scan.
  async function fetchOverviewAdvisor({ refresh = false } = {}) {
    const key = activeProfileId.value
    if (!refresh && overviewAdvisor.value && isFresh('advisor', ADVISOR_TTL_MS, key)) return overviewAdvisor.value
    const data = await apiFetch(`/api/cloud/aws/overview/advisor${refresh ? '?refresh=1' : ''}`, { headers: headers() })
    if (key !== activeProfileId.value) return data
    markFetched('advisor', key)
    overviewAdvisor.value = data
    return data
  }

  async function fetchS3AdvisorCache() {
    const key = activeProfileId.value
    const data = await apiFetch('/api/cloud/aws/overview/advisor/s3', { headers: headers() })
    if (key === activeProfileId.value) s3Advisor.value = data.report ? { ...data, ...data.report } : null
    return data
  }

  async function scanS3Advisor(expectedBucketCount, { refresh = false } = {}) {
    const key = activeProfileId.value
    const data = await apiFetch('/api/cloud/aws/overview/advisor/s3', {
      method: 'POST',
      headers: { ...headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmed: true, expectedBucketCount, refresh }),
    })
    if (key === activeProfileId.value) s3Advisor.value = { ...data, ...data.report }
    return data
  }

  async function fetchRegions() {
    loading.value = true; error.value = null
    try {
      regions.value = await apiFetch('/api/cloud/aws/regions', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchEksClusters() {
    loading.value = true; error.value = null
    try {
      eksClusters.value = await apiFetch('/api/cloud/aws/eks', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  // Account and region of the active profile (context band, write confirmations).
  // One request per profile; a failure is kept as unknown instead of retried on every tab.
  let accountRequest = null
  function fetchAccountContext() {
    const key = activeProfileId.value
    if (accountContext.value?.profileId === key) return Promise.resolve(accountContext.value)
    if (accountRequest?.key === key) return accountRequest.promise
    const promise = Promise.resolve()
      .then(() => apiFetch('/api/cloud/aws/account', { headers: headers() }))
      .then(data => ({ profileId: key, account: data?.account || null, region: data?.region || null }))
      .catch(e => ({ profileId: key, account: null, region: null, error: e?.message || String(e) }))
      .then(context => {
        if (activeProfileId.value === key) accountContext.value = context
        if (accountRequest?.key === key) accountRequest = null
        return context
      })
    accountRequest = { key, promise }
    return promise
  }

  async function fetchEcsServices() {
    loading.value = true; error.value = null
    try {
      ecsServices.value = await apiFetch('/api/cloud/aws/ecs', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function startEcsService(cluster, service) {
    try {
      return await apiFetch(`/api/cloud/aws/ecs/${cluster}/${service}/start`, {
        method: 'POST', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function stopEcsService(cluster, service) {
    try {
      return await apiFetch(`/api/cloud/aws/ecs/${cluster}/${service}/stop`, {
        method: 'POST', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function fetchEbsVolumes() {
    loading.value = true; error.value = null
    try {
      ebsVolumes.value = await apiFetch('/api/cloud/aws/ebs', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchEc2Instances() {
    loading.value = true; error.value = null
    try {
      ec2Instances.value = await apiFetch('/api/cloud/aws/ec2', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function startEc2Instance(id) {
    try {
      return await apiFetch(`/api/cloud/aws/ec2/${id}/start`, {
        method: 'POST', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function stopEc2Instance(id) {
    try {
      return await apiFetch(`/api/cloud/aws/ec2/${id}/stop`, {
        method: 'POST', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function fetchLambdas() {
    loading.value = true; error.value = null
    try {
      lambdas.value = await apiFetch('/api/cloud/aws/lambda', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function invokeLambda(name, payload = {}) {
    try {
      return await apiFetch(`/api/cloud/aws/lambda/${encodeURIComponent(name)}/invoke`, {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      })
    } catch (e) { setError(e); return null }
  }

  async function fetchApiGateways() {
    loading.value = true; error.value = null
    try {
      apiGateways.value = await apiFetch('/api/cloud/aws/apigateway', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchLogs(type, name, cluster = null, minutes = 60) {
    try {
      const url = type === 'lambda'
        ? `/api/cloud/aws/logs/lambda/${encodeURIComponent(name)}?minutes=${minutes}`
        : `/api/cloud/aws/logs/ecs/${encodeURIComponent(cluster)}/${encodeURIComponent(name)}?minutes=${minutes}`
      return await apiFetch(url, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchS3Buckets() {
    loading.value = true; error.value = null
    try {
      s3Buckets.value = await apiFetch('/api/cloud/aws/s3', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchEcrRepos() {
    loading.value = true; error.value = null
    try {
      ecrRepos.value = await apiFetch('/api/cloud/aws/ecr', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchVpcs() {
    loading.value = true; error.value = null
    try {
      vpcs.value = await apiFetch('/api/cloud/aws/vpc', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchEventBridgeRules() {
    loading.value = true; error.value = null
    try {
      eventBridgeRules.value = await apiFetch('/api/cloud/aws/eventbridge', { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchStepFunctions({ force = false } = {}) {
    loading.value = true; error.value = null
    try {
      stepFunctions.value = await apiFetch(`/api/cloud/aws/stepfunctions${force ? '?force=1' : ''}`, { headers: headers() })
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchStepFnDiagram(arn, { force = false } = {}) {
    try {
      return await apiFetch(`/api/cloud/aws/stepfunctions/config?arn=${encodeURIComponent(arn)}${force ? '&force=1' : ''}`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchStepFnExecutionEvents(executionArn, { force = false } = {}) {
    try {
      return await apiFetch(`/api/cloud/aws/stepfunctions/execution/events?executionArn=${encodeURIComponent(executionArn)}${force ? '&force=1' : ''}`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  // Throws on failure: a failed read must not look like zero executions.
  async function fetchStepFnExecutionCount(arn) {
    return apiFetch(`/api/cloud/aws/stepfunctions/executions/count?arn=${encodeURIComponent(arn)}`, { headers: headers() })
  }

  async function fetchStepFnVersions(arn) {
    try {
      return await apiFetch(`/api/cloud/aws/stepfunctions/versions?arn=${encodeURIComponent(arn)}`, { headers: headers() })
    } catch (e) { return { versions: [] } }
  }

  async function fetchStepFnVersionDefinition(versionArn) {
    try {
      return await apiFetch(`/api/cloud/aws/stepfunctions/versions/definition?arn=${encodeURIComponent(versionArn)}`, { headers: headers() })
    } catch (e) { return null }
  }

  async function fetchEventBridgeConfig(bus, rule) {
    try {
      return await apiFetch(`/api/cloud/aws/eventbridge/config?bus=${encodeURIComponent(bus)}&rule=${encodeURIComponent(rule)}`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchEventBridgeLogs(bus, rule, minutes = 60) {
    try {
      return await apiFetch(
        `/api/cloud/aws/logs/eventbridge?bus=${encodeURIComponent(bus)}&rule=${encodeURIComponent(rule)}&minutes=${minutes}`,
        { headers: headers() }
      )
    } catch (e) { setError(e); return null }
  }

  async function fetchResourceConfig(service, params) {
    const h = headers()
    try {
      switch (service) {
        case 'ec2':
          return await apiFetch(`/api/cloud/aws/ec2/${params.id}/config`, { headers: h })
        case 'ecs':
          return await apiFetch(`/api/cloud/aws/ecs/${params.cluster}/${params.name}/config`, { headers: h })
        case 'eks':
          return await apiFetch(`/api/cloud/aws/eks/${encodeURIComponent(params.name)}/config`, { headers: h })
        case 'lambda':
          return await apiFetch(`/api/cloud/aws/lambda/${encodeURIComponent(params.name)}/config`, { headers: h })
        case 's3':
          return await apiFetch(`/api/cloud/aws/s3/${encodeURIComponent(params.bucket)}/config`, { headers: h })
        case 'ecr':
          return await apiFetch(`/api/cloud/aws/ecr/config?repo=${encodeURIComponent(params.repo)}`, { headers: h })
        case 'vpc':
          return await apiFetch(`/api/cloud/aws/vpc/${params.id}/config`, { headers: h })
        case 'eventbridge':
          return await apiFetch(`/api/cloud/aws/eventbridge/config?bus=${encodeURIComponent(params.bus)}&rule=${encodeURIComponent(params.name)}`, { headers: h })
        case 'stepfn':
          return await apiFetch(`/api/cloud/aws/stepfunctions/config?arn=${encodeURIComponent(params.arn)}`, { headers: h })
        case 'apigateway':
          return await apiFetch(`/api/cloud/aws/apigateway/${params.id}/config?type=${encodeURIComponent(params.type || 'REST')}`, { headers: h })
        case 'dynamodb':
          return await apiFetch(`/api/cloud/aws/dynamodb/${encodeURIComponent(params.table)}/config`, { headers: h })
        case 'rds':
          return await apiFetch(`/api/cloud/aws/rds/${encodeURIComponent(params.id)}/config`, { headers: h })
        case 'glue':
          return await apiFetch(`/api/cloud/aws/glue/jobs/${encodeURIComponent(params.name)}/config`, { headers: h })
        case 'secrets':
          return await apiFetch(`/api/cloud/aws/secrets/${encodeURIComponent(params.name)}/config`, { headers: h })
        case 'cloudfront':
          return await apiFetch(`/api/cloud/aws/cloudfront/${encodeURIComponent(params.id)}/config`, { headers: h })
        default:
          throw new Error(`Unknown service: ${service}`)
      }
    } catch (e) { setError(e); return null }
  }

  async function fetchTags(service, arn) {
    try {
      return await apiFetch(`/api/cloud/aws/tags?service=${encodeURIComponent(service)}&arn=${encodeURIComponent(arn)}`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function saveTags(service, arn, tags, removedKeys = []) {
    try {
      return await apiFetch('/api/cloud/aws/tags', {
        method: 'PUT',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ arn, service, tags, removedKeys }),
      })
    } catch (e) { setError(e); return null }
  }

  async function enableLambdaLogging(name, logFormat = 'Text', retentionDays = 30) {
    try {
      return await apiFetch(`/api/cloud/aws/lambda/${encodeURIComponent(name)}/logging`, {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ logFormat, retentionDays }),
      })
    } catch (e) { setError(e); return null }
  }

  async function enableEcsLogging(cluster, service, retentionDays = 30, logPrefix) {
    try {
      return await apiFetch(`/api/cloud/aws/ecs/${encodeURIComponent(cluster)}/${encodeURIComponent(service)}/logging`, {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ retentionDays, logPrefix }),
      })
    } catch (e) { setError(e); return null }
  }

  async function fetchApigwIntegrations(id, type) {
    try {
      return await apiFetch(`/api/cloud/aws/apigateway/${encodeURIComponent(id)}/integrations?type=${encodeURIComponent(type)}`, {
        headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  // Throws so the Info modal can show the error inline.
  async function fetchEksDetails(name) {
    return await apiFetch(`/api/cloud/aws/eks/${encodeURIComponent(name)}/details`, { headers: headers() })
  }

  async function addEksKubeconfig(name) {
    try {
      return await apiFetch(`/api/cloud/aws/eks/${encodeURIComponent(name)}/add-kubeconfig`, {
        method: 'POST',
        headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function fetchEksObservability(name, { hours = 3, groupBy = 'namespace' } = {}) {
    try {
      const query = new URLSearchParams({ hours: String(hours), groupBy })
      return await apiFetch(`/api/cloud/aws/eks/${encodeURIComponent(name)}/observability?${query}`, {
        headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function fetchS3Objects(bucket, prefix, continuationToken) {
    try {
      let url = `/api/cloud/aws/s3/${encodeURIComponent(bucket)}/browse?prefix=${encodeURIComponent(prefix || '')}`
      if (continuationToken) url += `&continuationToken=${encodeURIComponent(continuationToken)}`
      return await apiFetch(url, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchS3ObjectContent(bucket, key) {
    try {
      return await apiFetch(`/api/cloud/aws/s3/${encodeURIComponent(bucket)}/object?key=${encodeURIComponent(key)}`, {
        headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function createS3Bucket(name, region = 'us-east-1', blockPublicAccess = true) {
    try {
      return await apiFetch('/api/cloud/aws/s3', {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, region, blockPublicAccess }),
      })
    } catch (e) { setError(e); return null }
  }

  async function testS3Bucket(bucket) {
    try {
      return await apiFetch(`/api/cloud/aws/s3/${encodeURIComponent(bucket)}/test`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchEcrImages(repo) {
    try {
      return await apiFetch(`/api/cloud/aws/ecr/${encodeURIComponent(repo)}/images`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function applyK8sManifest(manifest, context) {
    try {
      return await apiFetch('/api/cloud/aws/k8s/apply', {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ manifest, context }),
      })
    } catch (e) { setError(e); return null }
  }

  // ─── Glue ────────────────────────────────────────────────────────────────────

  async function fetchGlueJobs() {
    loading.value = true; error.value = null
    try { glueJobs.value = await apiFetch('/api/cloud/aws/glue/jobs', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchGlueDatabases() {
    loading.value = true; error.value = null
    try { glueDatabases.value = await apiFetch('/api/cloud/aws/glue/databases', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function runGlueJob(name, args = {}) {
    try {
      return await apiFetch(`/api/cloud/aws/glue/jobs/${encodeURIComponent(name)}/run`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ arguments: args }),
      })
    } catch (e) { setError(e); return null }
  }

  async function fetchGlueJobRuns(name) {
    try {
      return await apiFetch(`/api/cloud/aws/glue/jobs/${encodeURIComponent(name)}/runs`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchGlueJobConfig(name) {
    try {
      return await apiFetch(`/api/cloud/aws/glue/jobs/${encodeURIComponent(name)}/config`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchGlueConnections() {
    try {
      return await apiFetch('/api/cloud/aws/glue/connections', { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchGlueLogs(name, { minutes = 60, runId } = {}) {
    try {
      const q = new URLSearchParams({ minutes })
      if (runId) q.set('runId', runId)
      return await apiFetch(`/api/cloud/aws/glue/logs/${encodeURIComponent(name)}?${q}`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  // ─── RDS ────────────────────────────────────────────────────────────────────

  async function fetchRdsClusters() {
    loading.value = true; error.value = null
    try { rdsClusters.value = await apiFetch('/api/cloud/aws/rds', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchRdsConfig(id) {
    try {
      return await apiFetch(`/api/cloud/aws/rds/${encodeURIComponent(id)}/config`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchRdsConnectionStrings(id) {
    try {
      return await apiFetch(`/api/cloud/aws/rds/${encodeURIComponent(id)}/connection-strings`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function resetRdsPassword(id, newPassword) {
    try {
      return await apiFetch(`/api/cloud/aws/rds/${encodeURIComponent(id)}/reset-password`, {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPassword }),
      })
    } catch (e) { setError(e); return null }
  }

  // ─── DocumentDB ──────────────────────────────────────────────────────────────

  async function fetchDocdbClusters() {
    loading.value = true; error.value = null
    try { docdbClusters.value = await apiFetch('/api/cloud/aws/docdb', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchDocdbConnectionStrings(clusterId) {
    try {
      return await apiFetch(`/api/cloud/aws/docdb/${encodeURIComponent(clusterId)}/connection-strings`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchDocdbConfig(clusterId) {
    try {
      return await apiFetch(`/api/cloud/aws/docdb/${encodeURIComponent(clusterId)}/config`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function resetDocdbPassword(clusterId, newPassword) {
    try {
      return await apiFetch(`/api/cloud/aws/docdb/${encodeURIComponent(clusterId)}/reset-password`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ newPassword }),
      })
    } catch (e) { setError(e); return null }
  }

  async function createDocdbCluster(params) {
    try {
      return await apiFetch('/api/cloud/aws/docdb', {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      })
    } catch (e) { setError(e); return null }
  }

  // ─── DynamoDB ────────────────────────────────────────────────────────────────

  async function fetchDynamoTables() {
    loading.value = true; error.value = null
    try { dynamoTables.value = await apiFetch('/api/cloud/aws/dynamodb', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchDynamoTableConfig(table) {
    try {
      return await apiFetch(`/api/cloud/aws/dynamodb/${encodeURIComponent(table)}/config`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function scanDynamoTable(table, { limit = 50, exclusiveStartKey } = {}) {
    try {
      return await apiFetch(`/api/cloud/aws/dynamodb/${encodeURIComponent(table)}/scan`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ limit, exclusiveStartKey }),
      })
    } catch (e) { setError(e); return null }
  }

  async function queryDynamoTable(table, params) {
    try {
      return await apiFetch(`/api/cloud/aws/dynamodb/${encodeURIComponent(table)}/query`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      })
    } catch (e) { setError(e); return null }
  }

  async function createDynamoTable(params) {
    try {
      return await apiFetch('/api/cloud/aws/dynamodb', {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      })
    } catch (e) { setError(e); return null }
  }

  async function putDynamoItem(table, item) {
    try {
      return await apiFetch(`/api/cloud/aws/dynamodb/${encodeURIComponent(table)}/item`, {
        method: 'PUT', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ item }),
      })
    } catch (e) { setError(e); return null }
  }

  async function deleteDynamoItem(table, key) {
    try {
      return await apiFetch(`/api/cloud/aws/dynamodb/${encodeURIComponent(table)}/item`, {
        method: 'DELETE', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ key }),
      })
    } catch (e) { setError(e); return null }
  }

  // ─── Athena ──────────────────────────────────────────────────────────────────

  async function fetchAthenaWorkgroups() {
    loading.value = true; error.value = null
    try { athenaWorkgroups.value = await apiFetch('/api/cloud/aws/athena/workgroups', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchAthenaWorkgroupConfig(name) {
    try {
      return await apiFetch(`/api/cloud/aws/athena/workgroups/${encodeURIComponent(name)}`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchAthenaCatalogInfo(name) {
    try {
      return await apiFetch(`/api/cloud/aws/athena/catalogs/${encodeURIComponent(name)}`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchAthenaCatalogs() {
    try {
      return await apiFetch('/api/cloud/aws/athena/databases', { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchAthenaTables(catalog, db) {
    try {
      return await apiFetch(`/api/cloud/aws/athena/catalogs/${encodeURIComponent(catalog)}/databases/${encodeURIComponent(db)}/tables`, { headers: headers() })
    } catch (e) { setError(e); return [] }
  }

  async function fetchAthenaHistory(workgroup = 'primary') {
    try {
      return await apiFetch(`/api/cloud/aws/athena/history?workgroup=${encodeURIComponent(workgroup)}`, { headers: headers() })
    } catch (e) { setError(e); return [] }
  }

  async function fetchGlueTables(db) {
    try {
      return await apiFetch(`/api/cloud/aws/glue/databases/${encodeURIComponent(db)}/tables`, { headers: headers() })
    } catch (e) { setError(e); return [] }
  }

  async function startAthenaQuery(query, workgroup, outputLocation) {
    try {
      return await apiFetch('/api/cloud/aws/athena/query', {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, workgroup, outputLocation }),
      })
    } catch (e) { setError(e); return null }
  }

  async function getAthenaQueryResult(id) {
    try {
      return await apiFetch(`/api/cloud/aws/athena/query/${encodeURIComponent(id)}`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  // ─── CloudFront ──────────────────────────────────────────────────────────────

  async function fetchCloudfrontDists() {
    loading.value = true; error.value = null
    try { cloudfrontDists.value = await apiFetch('/api/cloud/aws/cloudfront', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function invalidateCloudfront(id, paths = ['/*']) {
    try {
      return await apiFetch(`/api/cloud/aws/cloudfront/${encodeURIComponent(id)}/invalidate`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ paths }),
      })
    } catch (e) { setError(e); return null }
  }

  async function fetchCloudfrontConfig(id) {
    try {
      return await apiFetch(`/api/cloud/aws/cloudfront/${encodeURIComponent(id)}/config`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchCloudfrontStats(id) {
    try {
      return await apiFetch(`/api/cloud/aws/cloudfront/${encodeURIComponent(id)}/stats`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function createCloudfrontFromS3({ bucketName, region, comment = '', priceClass = 'PriceClass_100', aliases = [] }) {
    try {
      return await apiFetch('/api/cloud/aws/cloudfront', {
        method: 'POST',
        headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ bucketName, region, comment, priceClass, aliases }),
      })
    } catch (e) { setError(e); return null }
  }

  // ─── Route 53 ────────────────────────────────────────────────────────────────

  async function fetchRoute53Zones() {
    loading.value = true; error.value = null
    try { route53Zones.value = await apiFetch('/api/cloud/aws/route53/zones', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchRoute53Records(zoneId) {
    try {
      return await apiFetch(`/api/cloud/aws/route53/zones/${encodeURIComponent(zoneId)}/records`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  // Public DNS check; does not use AWS credentials, so no profile header.
  async function validateRoute53Record({ hostname, type, selector, checkTcp = false }) {
    return await apiFetch('/api/cloud/aws/route53/validate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hostname, type, selector, checkTcp }),
    })
  }

  // ─── Cognito ─────────────────────────────────────────────────────────────────

  async function fetchCognitoUserPools() {
    loading.value = true; error.value = null
    try { cognitoUserPools.value = await apiFetch('/api/cloud/aws/cognito/userpools', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchCognitoPoolConfig(poolId) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/config`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchCognitoUsers(poolId, { limit = 60, paginationToken, filter } = {}) {
    error.value = null
    try {
      const q = new URLSearchParams({ limit })
      if (paginationToken) q.set('paginationToken', paginationToken)
      if (filter)          q.set('filter', filter)
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users?${q}`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchCognitoUserDetail(poolId, username) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchCognitoUserGroups(poolId, username) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}/groups`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function updateCognitoUserAttributes(poolId, username, attributes) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}`, {
        method: 'PATCH', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ attributes }),
      })
    } catch (e) { setError(e); return null }
  }

  async function addCognitoUserToGroup(poolId, username, groupName) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}/groups/${encodeURIComponent(groupName)}`, {
        method: 'POST', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function removeCognitoUserFromGroup(poolId, username, groupName) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}/groups/${encodeURIComponent(groupName)}`, {
        method: 'DELETE', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function createCognitoUser(poolId, userData) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(userData),
      })
    } catch (e) { setError(e); return null }
  }

  async function resetCognitoUserPassword(poolId, username) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}/reset-password`, {
        method: 'POST', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function setCognitoUserPassword(poolId, username, password, permanent = true) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}/set-password`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ password, permanent }),
      })
    } catch (e) { setError(e); return null }
  }

  async function setCognitoUserMfa(poolId, username, enabled, preferredMethod) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}/mfa`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, preferredMethod }),
      })
    } catch (e) { setError(e); return null }
  }

  async function enableCognitoUser(poolId, username) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}/enable`, {
        method: 'POST', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function disableCognitoUser(poolId, username) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}/disable`, {
        method: 'POST', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function deleteCognitoUser(poolId, username) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/users/${encodeURIComponent(username)}`, {
        method: 'DELETE', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function fetchCognitoClients(poolId) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/clients`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchCognitoIdentityProviders(poolId) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/identity-providers`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function fetchCognitoGroups(poolId) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/groups`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function createCognitoGroup(poolId, groupData) {
    try {
      return await apiFetch(`/api/cloud/aws/cognito/userpools/${encodeURIComponent(poolId)}/groups`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify(groupData),
      })
    } catch (e) { setError(e); return null }
  }

  // ─── Secrets Manager ─────────────────────────────────────────────────────────

  async function fetchCwDashboards() {
    loading.value = true; error.value = null
    try { cwDashboards.value = await apiFetch('/api/cloud/aws/cloudwatch/dashboards', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  // Definition and widget summary of one dashboard; errors go to the caller.
  function fetchCwDashboard(name) {
    return apiFetch(`/api/cloud/aws/cloudwatch/dashboards/${encodeURIComponent(name)}`, { headers: headers() })
  }

  // ── Dashboard rendering: data for one widget of a dashboard (by index) ──
  function cwWidgetPath(name, index) {
    return `/api/cloud/aws/cloudwatch/dashboards/${encodeURIComponent(name)}/widgets/${index}`
  }
  function fetchCwWidgetMetrics(name, index, { start, end }) {
    return apiFetch(`${cwWidgetPath(name, index)}/metrics?start=${start}&end=${end}`, { headers: headers() })
  }
  function fetchCwWidgetAlarms(name, index) {
    return apiFetch(`${cwWidgetPath(name, index)}/alarms`, { headers: headers() })
  }
  function estimateCwWidgetLogs(name, index, { start, end }) {
    return apiFetch(`${cwWidgetPath(name, index)}/logs/estimate?start=${start}&end=${end}`, { headers: headers() })
  }
  function startCwWidgetLogs(name, index, { start, end }) {
    return apiFetch(`${cwWidgetPath(name, index)}/logs/query`, {
      method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ start, end }),
    })
  }
  function fetchCwLogsQuery(queryId, region) {
    return apiFetch(`/api/cloud/aws/cloudwatch/logs-query/${encodeURIComponent(queryId)}?region=${encodeURIComponent(region)}`, { headers: headers() })
  }

  // One request per activity and resource list at a time: a second caller while it is in flight
  // (the view asking twice as it opens) shares it instead of reading the metrics again.
  const activityInFlight = new Map()
  function shareInFlight(key, load) {
    if (activityInFlight.has(key)) return activityInFlight.get(key)
    const run = load().finally(() => activityInFlight.delete(key))
    activityInFlight.set(key, run)
    return run
  }

  // 24h activity and log state for the Lambda / Step Functions tables. Loaded
  // after the table, never blocking it; failures stay inside the result.
  async function fetchLambdaActivity({ force = false } = {}) {
    if (!lambdas.value.length) { lambdaActivity.value = null; return null }
    const profile = activeProfileId.value
    const key = `${profile}|${lambdas.value.map(fn => fn.name).join(',')}`
    if (!force && lambdaActivity.value && !lambdaActivity.value.failed && isFresh('lambda', ttlMs(settings.awsActivityCacheMin, ACTIVITY_TTL_MS), key)) return lambdaActivity.value
    return shareInFlight(`lambda|${key}`, async () => { try {
      const data = await apiFetch('/api/cloud/aws/lambda/activity', {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ functions: lambdas.value.map(fn => ({ name: fn.name, logGroup: fn.logGroup })) }),
      })
      if (profile === activeProfileId.value) {
        lambdaActivity.value = data
        markFetched('lambda', key)
      }
      return data
    } catch (e) {
      if (profile === activeProfileId.value) lambdaActivity.value = { failed: e.message, access: e.details?.access || null }
      return null
    } })
  }

  async function fetchStepFnActivity({ force = false } = {}) {
    if (!stepFunctions.value.length) { stepFnActivity.value = null; return null }
    const profile = activeProfileId.value
    const key = `${profile}|${stepFunctions.value.map(sm => sm.arn).join(',')}`
    if (!force && stepFnActivity.value && !stepFnActivity.value.failed && isFresh('stepfn', ttlMs(settings.awsActivityCacheMin, ACTIVITY_TTL_MS), key)) return stepFnActivity.value
    return shareInFlight(`stepfn|${key}`, async () => { try {
      const data = await apiFetch('/api/cloud/aws/stepfunctions/activity', {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ stateMachines: stepFunctions.value.map(sm => ({ arn: sm.arn })) }),
      })
      if (profile === activeProfileId.value) {
        stepFnActivity.value = data
        markFetched('stepfn', key)
      }
      return data
    } catch (e) {
      if (profile === activeProfileId.value) stepFnActivity.value = { failed: e.message, access: e.details?.access || null }
      return null
    } })
  }

  // ── SQS / SNS / SES ─────────────────────────────────────────────────────
  // Listing SQS queues is billed per request (1 + one per queue); activity and
  // SES metrics are GetMetricData and follow the activity cache time.

  async function fetchSqsQueues() {
    loading.value = true; error.value = null
    try {
      const data = await apiFetch('/api/cloud/aws/sqs', { headers: headers() })
      sqsQueues.value = data.queues || []
      sqsTruncated.value = !!data.truncated
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchLoadBalancers() {
    loading.value = true; error.value = null
    try {
      const data = await apiFetch('/api/cloud/aws/elb', { headers: headers() })
      loadBalancers.value = data.loadBalancers || []
      loadBalancersTruncated.value = !!data.truncated
      loadBalancersUnavailable.value = data.unavailable || []
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  /** Network path of an ELBv2 load balancer to its targets: subnets, routes, security group verdicts. */
  async function fetchLoadBalancerPath(lb) {
    return apiFetch(`/api/cloud/aws/elb/path?arn=${encodeURIComponent(lb.arn)}`, { headers: headers() })
  }

  /** Listener rules, attributes and tags of one load balancer (ELBv2 by ARN, Classic by name). */
  async function fetchLoadBalancerDetail(lb) {
    const query = lb.arn ? `arn=${encodeURIComponent(lb.arn)}` : `name=${encodeURIComponent(lb.name)}`
    return apiFetch(`/api/cloud/aws/elb/detail?${query}`, { headers: headers() })
  }

  async function fetchSnsTopics() {
    loading.value = true; error.value = null
    try {
      const data = await apiFetch('/api/cloud/aws/sns', { headers: headers() })
      snsTopics.value = data.topics || []
      snsTruncated.value = !!data.truncated
    } catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchSes() {
    loading.value = true; error.value = null
    try { sesData.value = await apiFetch('/api/cloud/aws/ses', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  // Shared by the three activity loaders: cache per profile + resource list.
  async function cachedActivity(kind, target, key, load, { force = false } = {}) {
    const profile = activeProfileId.value
    const fullKey = `${profile}|${key}`
    if (!force && target.value && !target.value.failed && isFresh(kind, ttlMs(settings.awsActivityCacheMin, ACTIVITY_TTL_MS), fullKey)) return target.value
    return shareInFlight(`${kind}|${fullKey}`, async () => {
      try {
        const data = await load()
        if (profile === activeProfileId.value) {
          target.value = data
          markFetched(kind, fullKey)
        }
        return data
      } catch (e) {
        if (profile === activeProfileId.value) target.value = { failed: e.message, access: e.details?.access || null }
        return null
      }
    })
  }

  // Activity sends what health needs besides metrics (DLQ links, backlog, subscriptions).
  function fetchSqsActivity(options) {
    if (!sqsQueues.value.length) { sqsActivity.value = null; return null }
    const queues = sqsQueues.value.map(q => ({ name: q.name, isDlq: q.dlqFor?.length > 0, hasDlq: !!q.dlqArn, visible: q.visible, retentionSeconds: q.retentionSeconds }))
    return cachedActivity('sqs', sqsActivity, queues.map(q => `${q.name}:${q.isDlq}:${q.hasDlq}`).join(','), () => apiFetch('/api/cloud/aws/sqs/activity', {
      method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ queues }),
    }), options)
  }

  function fetchSnsActivity(options) {
    if (!snsTopics.value.length) { snsActivity.value = null; return null }
    const topics = snsTopics.value.map(topic => ({
      name: topic.name, logging: !!topic.deliveryLogging?.enabled,
      subscriptionsConfirmed: topic.subscriptionsConfirmed, subscriptionsPending: topic.subscriptionsPending,
    }))
    return cachedActivity('sns', snsActivity, topics.map(topic => `${topic.name}:${topic.logging}`).join(','), () => apiFetch('/api/cloud/aws/sns/activity', {
      method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' }, body: JSON.stringify({ topics }),
    }), options)
  }

  // Series endpoints reuse the local metric history for `cacheMin` minutes (Options).
  function seriesQuery(hours = 24, extra = {}) {
    const params = new URLSearchParams({ hours: String(hours), cacheMin: String(Number(settings.awsActivityCacheMin) || 15), ...extra })
    return params.toString()
  }

  function fetchSesMetrics(options) {
    return cachedActivity('ses', sesMetrics, 'account', () => apiFetch(`/api/cloud/aws/ses/metrics?${seriesQuery(24)}`, { headers: headers() }), options)
  }
  function fetchSesSeries(hours = 24) {
    return apiFetch(`/api/cloud/aws/ses/metrics?${seriesQuery(hours)}`, { headers: headers() })
  }

  // Detail charts: GetMetricData only for the metrics history does not already hold.
  function fetchSqsQueueMetrics(name, hours = 24) {
    return apiFetch(`/api/cloud/aws/sqs/${encodeURIComponent(name)}/metrics?${seriesQuery(hours)}`, { headers: headers() })
  }
  function fetchSnsTopicMetrics(name, hours = 24) {
    return apiFetch(`/api/cloud/aws/sns/${encodeURIComponent(name)}/metrics?${seriesQuery(hours)}`, { headers: headers() })
  }

  // Details: 2 billed SQS requests; SNS, SES and Lambda reads are free.
  function fetchSqsQueueDetails(queue) {
    return apiFetch(`/api/cloud/aws/sqs/${encodeURIComponent(queue.name)}/details?url=${encodeURIComponent(queue.url)}`, { headers: headers() })
  }
  function fetchSnsTopicDetails(topic) {
    return apiFetch(`/api/cloud/aws/sns/${encodeURIComponent(topic.name)}/details?arn=${encodeURIComponent(topic.arn)}`, { headers: headers() })
  }
  function fetchSnsDeliveryLogs(topic, { hours = 24, status = 'all', force = false } = {}) {
    const params = new URLSearchParams({ arn: topic.arn, hours: String(hours), status })
    if (force) params.set('force', '1')
    return apiFetch(`/api/cloud/aws/sns/${encodeURIComponent(topic.name)}/logs?${params}`, { headers: headers() })
  }
  function fetchSesSuppression() {
    return apiFetch('/api/cloud/aws/ses/suppression', { headers: headers() })
  }
  // estimate: true only lists the metrics (ListMetrics) so the cost can be shown first.
  function fetchSesSetMetrics(name, { hours = 24, estimate = false } = {}) {
    return apiFetch(`/api/cloud/aws/ses/configuration-sets/${encodeURIComponent(name)}/metrics?${seriesQuery(hours, estimate ? { estimate: '1' } : {})}`, { headers: headers() })
  }

  async function fetchSecrets() {
    loading.value = true; error.value = null
    try { secrets.value = await apiFetch('/api/cloud/aws/secrets', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchSecretConfig(name) {
    try {
      return await apiFetch(`/api/cloud/aws/secrets/${encodeURIComponent(name)}/config`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function importSecretToProfile(secretName, targetProfileId = null, targetProfileName = null) {
    try {
      return await apiFetch(`/api/cloud/aws/secrets/${encodeURIComponent(secretName)}/import-to-profile`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetProfileId, targetProfileName }),
      })
    } catch (e) { setError(e); return null }
  }

  async function previewSecretKeys(secretName) {
    try {
      return await apiFetch(`/api/cloud/aws/secrets/${encodeURIComponent(secretName)}/preview-keys`, { headers: headers() })
    } catch (e) { setError(e); return null }
  }

  async function importSelectedSecretKeys(secretName, selectedKeys, targetProfileId = null, targetProfileName = null) {
    try {
      return await apiFetch(`/api/cloud/aws/secrets/${encodeURIComponent(secretName)}/import-selected`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ selectedKeys, targetProfileId, targetProfileName }),
      })
    } catch (e) { setError(e); return null }
  }

  // ─── Data Pipeline ───────────────────────────────────────────────────────────

  async function fetchDataPipelines() {
    loading.value = true; error.value = null
    try { dataPipelines.value = await apiFetch('/api/cloud/aws/datapipeline', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function activateDataPipeline(id) {
    try {
      return await apiFetch(`/api/cloud/aws/datapipeline/${encodeURIComponent(id)}/activate`, {
        method: 'POST', headers: headers(),
      })
    } catch (e) { setError(e); return null }
  }

  async function deactivateDataPipeline(id) {
    try {
      return await apiFetch(`/api/cloud/aws/datapipeline/${encodeURIComponent(id)}/deactivate`, {
        method: 'POST', headers: { ...headers(), 'Content-Type': 'application/json' },
        body: JSON.stringify({ cancelActive: true }),
      })
    } catch (e) { setError(e); return null }
  }

  // ─── Bedrock ────────────────────────────────────────────────────────────────

  async function fetchBedrockModels() {
    loading.value = true; error.value = null
    try { bedrockModels.value = await apiFetch('/api/cloud/aws/bedrock', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  // ─── SageMaker AI ───────────────────────────────────────────────────────────

  // Reading it takes many calls: an answer for a profile no longer selected is dropped.
  async function fetchSagemaker() {
    const key = activeProfileId.value
    const current = () => key === activeProfileId.value
    loading.value = true; error.value = null
    try {
      const data = await apiFetch('/api/cloud/aws/sagemaker', { headers: headers() })
      if (current()) sagemaker.value = data
    } catch (e) { if (current()) setError(e) } finally { if (current()) loading.value = false }
  }

  // Public price list of a region, only when the user asks for it. It needs no
  // profile, so none is sent. An answer that arrives after a profile change is dropped.
  async function fetchSagemakerPrices(region) {
    const id = ++sagemakerPricesRequest
    const current = () => id === sagemakerPricesRequest
    sagemakerPricesLoading.value = true; sagemakerPricesError.value = null
    try {
      const data = await apiFetch(`/api/cloud/aws/sagemaker/prices?region=${encodeURIComponent(region)}`)
      if (current()) sagemakerPrices.value = data
    } catch (e) { if (current()) sagemakerPricesError.value = e.message } finally { if (current()) sagemakerPricesLoading.value = false }
  }

  // ─── Amazon Lex ─────────────────────────────────────────────────────────────

  async function fetchLexBots() {
    loading.value = true; error.value = null
    try { lexBots.value = await apiFetch('/api/cloud/aws/lex', { headers: headers() }) }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  async function fetchLexIntents(botId, { botVersion = 'DRAFT', localeId = '', force = false } = {}) {
    const params = new URLSearchParams({ botVersion })
    if (localeId) params.set('localeId', localeId)
    if (force) params.set('force', '1')
    return await apiFetch(`/api/cloud/aws/lex/${encodeURIComponent(botId)}/intents?${params}`, { headers: headers() })
  }

  async function fetchLexLogs(botId, hours = 24, limit = 100, { aliasId = '', localeId = '', force = false } = {}) {
    const params = new URLSearchParams({ hours: String(hours), limit: String(limit) })
    if (aliasId) params.set('aliasId', aliasId)
    if (localeId) params.set('localeId', localeId)
    if (force) params.set('force', '1')
    return await apiFetch(`/api/cloud/aws/lex/${encodeURIComponent(botId)}/logs?${params}`, { headers: headers() })
  }

  async function fetchLexTestSets(botId) {
    return await apiFetch(`/api/cloud/aws/lex/${encodeURIComponent(botId)}/testsets`, { headers: headers() })
  }

  async function fetchLexAliases(botId) {
    return await apiFetch(`/api/cloud/aws/lex/${encodeURIComponent(botId)}/aliases`, { headers: headers() })
  }

  async function createLexAlias(botId, { name, description, botVersion }) {
    return await apiFetch(`/api/cloud/aws/lex/${encodeURIComponent(botId)}/aliases`, {
      method: 'POST',
      headers: { ...headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, description, botVersion }),
    })
  }

  async function fetchLexSlotTypes(botId, { botVersion = 'DRAFT', localeId = '', force = false } = {}) {
    const params = new URLSearchParams({ botVersion })
    if (localeId) params.set('localeId', localeId)
    if (force) params.set('force', '1')
    return await apiFetch(`/api/cloud/aws/lex/${encodeURIComponent(botId)}/slot-types?${params}`, { headers: headers() })
  }

  async function lexChat(botId, text, aliasId, localeId, sessionId) {
    return await apiFetch(`/api/cloud/aws/lex/${encodeURIComponent(botId)}/chat`, {
      method: 'POST',
      headers: { ...headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ text, aliasId, localeId, sessionId }),
    })
  }

  async function fetchLexMissedUtterances(botId, hours = 24, { aliasId = '', localeId = '', force = false } = {}) {
    const params = new URLSearchParams({ hours: String(hours) })
    if (aliasId) params.set('aliasId', aliasId)
    if (localeId) params.set('localeId', localeId)
    if (force) params.set('force', '1')
    return await apiFetch(`/api/cloud/aws/lex/${encodeURIComponent(botId)}/missed-utterances?${params}`, { headers: headers() })
  }

  async function buildLexBot(botId, localeId) {
    return await apiFetch(`/api/cloud/aws/lex/${encodeURIComponent(botId)}/build`, {
      method: 'POST',
      headers: { ...headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ localeId }),
    })
  }

  async function fetchLexMetrics(botId, hours = 24, { botName = '', aliasId = '', aliasName = '', localeId = '', force = false } = {}) {
    const params = new URLSearchParams({ hours: String(hours) })
    if (botName) params.set('botName', botName)
    if (aliasId) params.set('aliasId', aliasId)
    if (aliasName) params.set('aliasName', aliasName)
    if (localeId) params.set('localeId', localeId)
    if (force) params.set('force', '1')
    return await apiFetch(`/api/cloud/aws/lex/${encodeURIComponent(botId)}/metrics?${params}`, { headers: headers() })
  }

  // ─── CloudFormation (AgentCore) ────────────────────────────────────────────

  async function fetchCloudformationStacks(agentCoreOnly = false) {
    loading.value = true; error.value = null
    try {
      const q = agentCoreOnly ? '?agentCoreOnly=true' : ''
      cfnStacks.value = await apiFetch(`/api/cloud/aws/cloudformation/stacks${q}`, { headers: headers() })
    }
    catch (e) { setError(e) } finally { loading.value = false }
  }

  return {
    activeProfileId, accountContext, fetchAccountContext, overview, overviewInsights, overviewAdvisor, s3Advisor, regions, eksClusters, ecsServices, ec2Instances, ebsVolumes,
    lambdas, apiGateways, s3Buckets, ecrRepos, vpcs, eventBridgeRules, stepFunctions,
    glueJobs, glueDatabases, rdsClusters, docdbClusters, dynamoTables, athenaWorkgroups,
    cloudfrontDists, route53Zones, cognitoUserPools, secrets, dataPipelines, cwDashboards, lambdaActivity, stepFnActivity,
    loadBalancers, loadBalancersTruncated, loadBalancersUnavailable, fetchLoadBalancers, fetchLoadBalancerDetail, fetchLoadBalancerPath,
    sqsQueues, sqsTruncated, sqsActivity, snsTopics, snsTruncated, snsActivity, sesData, sesMetrics,
    fetchSqsQueues, fetchSnsTopics, fetchSes, fetchSqsActivity, fetchSnsActivity, fetchSesMetrics, fetchSesSeries, fetchSqsQueueMetrics, fetchSnsTopicMetrics,
    fetchSqsQueueDetails, fetchSnsTopicDetails, fetchSnsDeliveryLogs, fetchSesSuppression, fetchSesSetMetrics,
    bedrockModels, sagemaker, fetchSagemaker, lexBots, cfnStacks,
    sagemakerPrices, sagemakerPricesLoading, sagemakerPricesError, fetchSagemakerPrices,
    loading, error, accessRequest,
    setActiveProfile, runInBackground,
    fetchOverview, fetchOverviewInsights, fetchOverviewAdvisor, fetchS3AdvisorCache, scanS3Advisor, fetchCwDashboards, fetchCwDashboard, fetchRegions, fetchLambdaActivity, fetchStepFnActivity,
    fetchCwWidgetMetrics, fetchCwWidgetAlarms, estimateCwWidgetLogs, startCwWidgetLogs, fetchCwLogsQuery, fetchEksClusters, fetchEksDetails,
    fetchEcsServices, startEcsService, stopEcsService,
    fetchEc2Instances, startEc2Instance, stopEc2Instance, fetchEbsVolumes,
    fetchLambdas, invokeLambda,
    fetchApiGateways,
    fetchLogs,
    fetchS3Buckets, fetchEcrRepos, fetchVpcs, fetchEventBridgeRules, fetchStepFunctions, fetchStepFnDiagram, fetchStepFnExecutionEvents, fetchStepFnExecutionCount, fetchStepFnVersions, fetchStepFnVersionDefinition, fetchEventBridgeConfig, fetchEventBridgeLogs,
    fetchResourceConfig,
    fetchTags, saveTags,
    enableLambdaLogging, enableEcsLogging,
    fetchApigwIntegrations, addEksKubeconfig, fetchEksObservability, fetchS3Objects, fetchS3ObjectContent,
    // New services
    fetchGlueJobs, fetchGlueDatabases, runGlueJob, fetchGlueJobRuns,
    fetchGlueJobConfig, fetchGlueConnections, fetchGlueLogs,
    fetchRdsClusters, fetchRdsConfig, fetchRdsConnectionStrings, resetRdsPassword,
    fetchDocdbClusters, fetchDocdbConnectionStrings, fetchDocdbConfig, resetDocdbPassword, createDocdbCluster,
    fetchDynamoTables, fetchDynamoTableConfig, scanDynamoTable, queryDynamoTable, createDynamoTable, putDynamoItem, deleteDynamoItem,
    fetchAthenaWorkgroups, fetchAthenaWorkgroupConfig, fetchAthenaCatalogs, fetchAthenaCatalogInfo, fetchAthenaTables, fetchAthenaHistory, startAthenaQuery, getAthenaQueryResult,
    fetchGlueTables,
    fetchCloudfrontDists, invalidateCloudfront,
    fetchCloudfrontConfig, fetchCloudfrontStats, createCloudfrontFromS3,
    fetchRoute53Zones, validateRoute53Record, fetchRoute53Records,
    fetchCognitoUserPools, fetchCognitoPoolConfig,
    fetchCognitoUsers, fetchCognitoUserDetail, fetchCognitoUserGroups, createCognitoUser,
    resetCognitoUserPassword, setCognitoUserPassword,
    setCognitoUserMfa,
    enableCognitoUser, disableCognitoUser, deleteCognitoUser,
    updateCognitoUserAttributes, addCognitoUserToGroup, removeCognitoUserFromGroup,
    fetchCognitoClients, fetchCognitoIdentityProviders, fetchCognitoGroups, createCognitoGroup,
    fetchSecrets, fetchSecretConfig, importSecretToProfile, previewSecretKeys, importSelectedSecretKeys,
    fetchDataPipelines, activateDataPipeline, deactivateDataPipeline,
    fetchBedrockModels, fetchLexBots, fetchLexIntents, fetchLexLogs, fetchLexTestSets,
    fetchLexAliases, createLexAlias, fetchLexSlotTypes, lexChat, fetchLexMissedUtterances, buildLexBot, fetchLexMetrics,
    fetchCloudformationStacks,
    createS3Bucket, testS3Bucket, fetchEcrImages, applyK8sManifest,
  }
})

if (import.meta.hot) {
  import.meta.hot.accept(acceptHMRUpdate(useAwsStore, import.meta.hot))
}
