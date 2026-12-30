'use strict';
/**
 * lib/advisor/awsSagemaker.js
 * SageMaker AI checks of the AWS Advisor (#216), on the read-only inventory of
 * lib/awsSagemaker.js: List and Describe calls, which AWS does not bill.
 *
 * A check passes only when every resource it applies to was read. With
 * something missing it reports what it found, and `unavailable` says which rules
 * are incomplete (`rules`), so that a gap is neither a pass nor a fix. A check
 * without resources to look at is left out.
 *
 * Not evaluated: inactive endpoints (Invocations is a billed CloudWatch metric),
 * notebook activity (AWS does not report it), the privileges of execution
 * roles (their policies are not read) and GPUs too large for a model (its size
 * is not known).
 */

const { check } = require('./core');

const DAY_MS = 86400000;
const IDLE_APP_DAYS = 7;
const TRAINING_DAYS = 30;
const TRAINING_MIN_FINISHED = 5;
const TRAINING_MIN_FAILED = 3;
const TRAINING_FAILED_SHARE = 0.5;

const DETAIL_LIMIT = 20;
const CONCURRENCY = 5;
// No new requests after this: what was read by then is reported, before the source times out (15 s).
const BUDGET_MS = 10000;
const INVENTORY_SOURCES = ['endpoints', 'autoscaling', 'notebooks', 'apps', 'domains', 'trainingJobs'];

const GUIDE = 'https://docs.aws.amazon.com/sagemaker/latest/dg';
const SAGEMAKER_RULES = {
  sagemakerNotebookRoot: { id: 'aws.sagemaker_notebook_root', category: 'security', severity: 'medium', docs: `${GUIDE}/nbi-root-access.html` },
  sagemakerNotebookInternet: { id: 'aws.sagemaker_notebook_internet', category: 'security', severity: 'medium', docs: `${GUIDE}/appendix-notebook-and-internet-access.html` },
  sagemakerDomainInternet: { id: 'aws.sagemaker_domain_internet', category: 'security', severity: 'low', docs: `${GUIDE}/studio-notebooks-and-internet-access.html` },
  sagemakerNoCustomerKey: { id: 'aws.sagemaker_no_customer_key', category: 'security', severity: 'low', docs: `${GUIDE}/encryption-at-rest.html` },
  sagemakerIdleApp: { id: 'aws.sagemaker_idle_app', category: 'infrastructure', severity: 'medium', docs: `${GUIDE}/studio-updated-idle-shutdown.html` },
  sagemakerSingleInstance: { id: 'aws.sagemaker_single_instance_endpoint', category: 'architecture', severity: 'medium', docs: `${GUIDE}/endpoint-auto-scaling.html` },
  sagemakerDataCaptureOff: { id: 'aws.sagemaker_data_capture_off', category: 'architecture', severity: 'low', docs: `${GUIDE}/model-monitor-data-capture.html` },
  sagemakerTrainingFailures: { id: 'aws.sagemaker_training_failures', category: 'development', severity: 'medium', docs: `${GUIDE}/logging-cloudwatch.html` },
};
const SAGEMAKER_RULE_IDS = Object.values(SAGEMAKER_RULES).map(rule => rule.id);

/** The inventory the checks need, within a time budget. Throws only when nothing could be read. */
async function collectSagemaker(sdk, cfg, { budgetMs = BUDGET_MS, now = Date.now } = {}) {
  const until = now() + budgetMs;
  const inventory = await require('../awsSagemaker').listSagemaker(cfg, {
    sdk,
    sources: INVENTORY_SOURCES,
    skipDetails: ['trainingJobs'], // their status is in the list
    detailLimit: DETAIL_LIMIT,
    concurrency: CONCURRENCY,
    beforeRequest() {
      if (now() > until) throw Object.assign(new Error('Not read: the SageMaker checks ran out of time'), { name: 'TimeoutError' });
    },
  });
  // Wrapped: `truncated` is a list of sources here, not the flag of the other collectors.
  return { inventory };
}

// ── Checks ────────────────────────────────────────────────────────────────────
// Each one answers for a row: the affected resource, false when it is fine, null
// when it is not known, or undefined when the check does not apply to it.

const GONE = new Set(['Deleting', 'Deleted', 'Failed']);
const KINDS = { notebooks: 'SageMaker notebook', domains: 'SageMaker domain', endpoints: 'SageMaker endpoint', apps: 'SageMaker app' };

const ref = (source, row, detail) => ({ kind: KINDS[source], name: source === 'domains' ? `${row.name} (${row.id})` : row.name, ...(detail ? { detail } : {}) });

/** A setting that is a finding when true. */
const whenTrue = (value, resource) => (value == null ? null : value && resource);

function customerKey(row, source) {
  if (GONE.has(row.status)) return undefined;
  if (row.detail !== 'loaded') return null;
  return row.kmsKeyId ? false : ref(source, row);
}

function idleApp(row, source, { now }) {
  if (!row.status) return null;
  if (row.status !== 'InService') return undefined;
  if (row.detail !== 'loaded' || !row.instances?.length) return null;
  const type = row.instances[0].type;
  if (!/^ml\./.test(type || '')) return undefined; // the "system" instance has no charge
  const last = Date.parse(row.lastUserActivityAt || '');
  if (!Number.isFinite(last)) return null;
  const days = Math.floor((now - last) / DAY_MS);
  // Names repeat between spaces and users.
  const name = [row.domainId, row.space || row.userProfile, row.type, row.name].filter(Boolean).join('/');
  if (days >= IDLE_APP_DAYS) return { kind: KINDS[source], name, detail: `${type} · ${days} days` };
  // SageMaker also moves this date with its health checks, without any user activity
  // (API_DescribeApp): a recent date proves use only when it differs from the check.
  return row.lastHealthCheckAt && row.lastHealthCheckAt !== row.lastUserActivityAt ? false : null;
}

function singleInstance(row, source, { resources, truncated }) {
  if (!row.status) return null;
  if (row.status !== 'InService' || row.asyncInference === true) return undefined;
  if (row.detail !== 'loaded' || !row.variants?.length) return null;
  if (row.variants.some(variant => variant.serverless)) return false;
  if (row.variants.some(variant => variant.currentCount == null)) return null;
  const serving = row.variants.filter(variant => variant.currentCount > 0);
  if (serving.length !== 1 || serving[0].currentCount !== 1) return false;
  if (serving[0].managedScaling?.status === 'ENABLED') return false;
  // Without a model of its own, the variant hosts inference components, which scale apart.
  if (!serving[0].modelName || !resources.autoscaling) return null;
  if (resources.autoscaling.some(target => target.endpointName === row.name)) return false;
  return truncated.includes('autoscaling') ? null : ref(source, row, serving[0].instanceType);
}

function dataCaptureOff(row, source) {
  if (!row.status) return null;
  if (row.status !== 'InService') return undefined;
  if (row.detail !== 'loaded' && row.detail !== 'partial') return null;
  // Never configured is not the same as turned off.
  if (!row.dataCaptureConfigured) return undefined;
  return row.dataCapture === false ? ref(source, row) : false;
}

const CHECKS = [
  { rule: SAGEMAKER_RULES.sagemakerNotebookRoot, sources: ['notebooks'], test: (row, source) => (GONE.has(row.status) ? undefined : whenTrue(row.rootAccess, ref(source, row))) },
  { rule: SAGEMAKER_RULES.sagemakerNotebookInternet, sources: ['notebooks'], test: (row, source) => (GONE.has(row.status) ? undefined : whenTrue(row.directInternetAccess, ref(source, row))) },
  {
    rule: SAGEMAKER_RULES.sagemakerDomainInternet, sources: ['domains'],
    test: (row, source) => (GONE.has(row.status) ? undefined : whenTrue(row.networkAccess && row.networkAccess === 'PublicInternetOnly', ref(source, row))),
  },
  { rule: SAGEMAKER_RULES.sagemakerNoCustomerKey, sources: ['notebooks', 'domains'], test: customerKey },
  { rule: SAGEMAKER_RULES.sagemakerIdleApp, sources: ['apps'], test: idleApp, params: { days: IDLE_APP_DAYS } },
  { rule: SAGEMAKER_RULES.sagemakerSingleInstance, sources: ['endpoints'], test: singleInstance },
  { rule: SAGEMAKER_RULES.sagemakerDataCaptureOff, sources: ['endpoints'], test: dataCaptureOff },
];

/**
 * Failures of the recent jobs together: names change with every run, so jobs are not
 * matched to each other. Null when there are too few to say.
 */
function trainingFailures(jobs, now) {
  const recent = jobs.filter(job => now - Date.parse(job.createdAt || '') <= TRAINING_DAYS * DAY_MS);
  const failed = recent.filter(job => job.status === 'Failed').length;
  const finished = failed + recent.filter(job => job.status === 'Completed').length;
  if (finished < TRAINING_MIN_FINISHED) return null;
  const repeated = failed >= TRAINING_MIN_FAILED && failed / finished >= TRAINING_FAILED_SHARE;
  return check(
    SAGEMAKER_RULES.sagemakerTrainingFailures,
    repeated ? [{ kind: 'Region', name: 'SageMaker training jobs', detail: `${failed}/${finished}` }] : [],
    { failed, finished, days: TRAINING_DAYS },
  );
}

/** Pure: inventory → { results: check() outputs, unavailable }. */
function sagemakerRules({ inventory }, now) {
  const { resources, truncated = [], unavailable: failures = [] } = inventory;
  const context = { resources, truncated, now };
  const results = [];
  const gaps = new Map(); // source → rules it leaves incomplete
  const addGap = (source, rule) => gaps.set(source, (gaps.get(source) || new Set()).add(rule.id));

  for (const { rule, sources, test, params } of CHECKS) {
    const affected = [];
    let applies = false;
    let complete = true;
    const missing = source => { complete = false; addGap(source, rule); };
    for (const source of sources) {
      if (!resources[source] || truncated.includes(source)) missing(source);
      for (const row of resources[source] || []) {
        const answer = test(row, source, context);
        if (answer === undefined) continue;
        applies = true;
        if (answer === null) missing(source);
        else if (answer) affected.push(answer);
      }
    }
    if (affected.length || (applies && complete)) results.push(check(rule, affected, params));
  }

  const notEvaluated = [];
  const skip = (source, error, rules) => notEvaluated.push({ source: `sagemaker.${source}`, kind: 'not_evaluated', error, ...(rules ? { rules } : {}) });
  if (!resources.trainingJobs || truncated.includes('trainingJobs') || failures.some(failure => failure.source === 'trainingJobs')) {
    addGap('trainingJobs', SAGEMAKER_RULES.sagemakerTrainingFailures);
    // The jobs that were read can show repeated failures, but not that there are none.
    const result = trainingFailures(resources.trainingJobs || [], now);
    if (result?.count) results.push(result);
  } else if (resources.trainingJobs.length) {
    const result = trainingFailures(resources.trainingJobs, now);
    if (result) results.push(result);
    else skip('training_failures', `Fewer than ${TRAINING_MIN_FINISHED} training jobs finished in the last ${TRAINING_DAYS} days`, [SAGEMAKER_RULES.sagemakerTrainingFailures.id]);
  }
  const inService = source => (resources[source] || []).some(row => row.status === 'InService');
  if (inService('endpoints')) skip('endpoint_invocations', 'Inactive endpoints need the Invocations metric of CloudWatch, which is billed and the Advisor does not read');
  if (inService('notebooks')) skip('notebook_activity', 'AWS does not report when a notebook instance was last used, only its creation and last change');

  const unavailable = failures.map(({ source, error, access }) => {
    const rules = [...(gaps.get(source) || [])];
    gaps.delete(source);
    return {
      source: `sagemaker.${source}`, kind: error.kind, error: error.message,
      ...(error.action ? { action: error.action } : {}), ...(access ? { access } : {}), ...(rules.length ? { rules } : {}),
    };
  });
  for (const [source, rules] of gaps) {
    unavailable.push({ source: `sagemaker.${source}`, kind: 'partial', error: 'Some resources or values were not read or are not conclusive', rules: [...rules] });
  }
  return { results, unavailable: [...unavailable, ...notEvaluated] };
}

module.exports = { INVENTORY_SOURCES, SAGEMAKER_RULES, SAGEMAKER_RULE_IDS, collectSagemaker, sagemakerRules };
