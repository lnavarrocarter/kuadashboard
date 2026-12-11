'use strict';
/**
 * lib/kua/githubDelivery.js
 * What the GitHub tab of a KUA Application shows: deploys by environment, workflows, pull requests
 * and their reviews, code scanning alerts, test coverage and who took part, for the repositories
 * the application syncs with (#238). Read-only, through the client of githubCicd.js.
 *
 * Every number comes from GitHub or is reported as missing: a repository without deployments, code
 * scanning or a published coverage says so instead of showing a zero.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
// Each read of GitHub covers this much; longer periods come from the local history.
const READ_MS = 7 * DAY_MS;
const CACHE_MS = 5 * 60 * 1000;
const PARALLEL_REPOSITORIES = 3;
const PAGE_SIZE = 100;
// Pull requests with their reviews and checks are heavy: GitHub answers 50 well within its 10 seconds.
const PULL_PAGE = 50;
// The GitHub tab reads one week unless the application's settings ask for more, up to 30 days.
const WINDOWS = [7, 14, 30];
const DEFAULT_WINDOW = 7;
const { createGithubHistory } = require('./githubHistory');
const DEPLOY_NAME = /deploy|release|publish|rollout|\bcd\b|production|prod\b/i;
const PREVIEW_ENVIRONMENT = /preview|\bpr[-_ ]?\d+/i;
const COVERAGE_NAME = /codecov|coveralls|coverage|cobertura/i;
const RETRY = new Set(['GITHUB_ERROR', 'GITHUB_UNREACHABLE']);
// At most this many runs or finished pull requests per range read.
const SPAN_LIMIT = 300;

/** Reading is harmless, so a slow or failing answer of GitHub (a 502 after its 10 seconds) gets a second try. */
async function withRetry(read) {
  try { return await read(); } catch (error) {
    if (!RETRY.has(error.code)) throw error;
    return read();
  }
}
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
const DEPLOYMENT_STATES = {
  SUCCESS: 'success', ACTIVE: 'success', INACTIVE: 'replaced', FAILURE: 'failure', ERROR: 'failure',
  IN_PROGRESS: 'running', PENDING: 'running', QUEUED: 'running', WAITING: 'waiting',
};

const time = value => { const parsed = Date.parse(value || ''); return Number.isFinite(parsed) ? parsed : null; };
const stamp = value => new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z');
const iso = value => (time(value) === null ? null : new Date(time(value)).toISOString());
const text = (value, max = 160) => String(value || '').split('\n')[0].slice(0, max);
const nodes = connection => (connection?.nodes || []).filter(Boolean);
const round = value => (value === null ? null : Math.round(value * 10) / 10);
const percent = (part, total) => (total ? round((part / total) * 100) : null);
const githubUrl = value => (typeof value === 'string' && value.startsWith('https://github.com/') ? value : null);
const httpsUrl = value => { try { return new URL(value).protocol === 'https:' ? value : null; } catch { return null; } };

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

function person(actor) {
  if (!actor?.login) return null;
  const bot = actor.__typename === 'Bot' || actor.type === 'Bot' || /\[bot\]$/.test(actor.login);
  return { login: String(actor.login).replace(/\[bot\]$/, ''), bot };
}

function normalizeRun(repository, run) {
  const startedAt = iso(run.run_started_at || run.created_at);
  if (!startedAt) return null;
  const completed = run.status === 'completed';
  const endedAt = completed ? iso(run.updated_at) : null;
  return {
    id: run.id ?? `${run.run_number}:${run.run_attempt || 1}`,
    // Dependabot names each run after its update: together they are one workflow.
    repository, workflow: /\/dependabot\//.test(run.path || '') ? 'Dependabot updates' : text(run.name || 'workflow', 120), number: run.run_number, event: run.event || null,
    state: completed ? run.conclusion || 'unknown' : 'running',
    branch: run.head_branch || null, sha: run.head_sha || null, actor: person(run.triggering_actor || run.actor),
    commitAt: iso(run.head_commit?.timestamp), title: text(run.display_title || run.head_commit?.message),
    startedAt, at: endedAt || startedAt,
    minutes: endedAt ? Math.max(0, (time(endedAt) - time(startedAt)) / 60000) : null,
    url: githubUrl(run.html_url),
  };
}

function normalizeDeployment(repository, item) {
  const at = iso(item.createdAt);
  if (!at) return null;
  const environment = text(item.environment || 'deployment', 120);
  return {
    id: item.databaseId ?? `${environment}:${at}`,
    repository, environment, at, source: 'deployment', preview: PREVIEW_ENVIRONMENT.test(environment),
    state: DEPLOYMENT_STATES[item.latestStatus?.state] || 'unknown',
    sha: item.commit?.oid || null, title: text(item.commit?.messageHeadline), commitAt: iso(item.commit?.committedDate),
    actor: person(item.creator), url: githubUrl(item.latestStatus?.logUrl) || githubUrl(item.commit?.url),
  };
}

const runAsDeploy = run => ({
  repository: run.repository, environment: run.workflow, at: run.at, source: 'workflow', preview: false,
  state: FAILED.has(run.state) ? 'failure' : run.state, sha: run.sha, title: run.title, commitAt: run.commitAt, actor: run.actor, url: run.url,
});

function normalizePullRequest(repository, item) {
  const author = person(item.author);
  // Comments on one's own pull request are not a review of it.
  const reviews = nodes(item.reviews)
    .map(review => ({ by: person(review.author), state: review.state, at: iso(review.submittedAt) }))
    .filter(review => review.by && review.at && review.by.login !== author?.login);
  return {
    repository, number: item.number, title: text(item.title), url: githubUrl(item.url),
    state: String(item.state || '').toLowerCase(), draft: item.isDraft === true, author,
    createdAt: iso(item.createdAt), updatedAt: iso(item.updatedAt), mergedAt: iso(item.mergedAt), closedAt: iso(item.closedAt),
    additions: item.additions ?? null, deletions: item.deletions ?? null, files: item.changedFiles ?? null,
    decision: item.reviewDecision ? String(item.reviewDecision).toLowerCase() : null,
    checks: nodes(item.commits)[0]?.commit?.statusCheckRollup?.state?.toLowerCase() || null,
    reviews,
  };
}

/** The total coverage in a check or status text: "85.2% (+0.1%)" and "increased (+0.1%) to 85.2%" are 85.2. */
function coveragePercent(value) {
  const match = /(\d{1,3}(?:\.\d+)?)\s*%/.exec(String(value || '').replace(/\([^)]*\)/g, ' '));
  const number = match ? Number(match[1]) : null;
  return number !== null && number <= 100 ? number : null;
}

/** Coverage published by the latest commit of the default branch that has one (Codecov, Coveralls or a check). */
function findCoverage(repository, branch) {
  for (const commit of nodes(branch?.target?.history)) {
    const found = nodes(commit.statusCheckRollup?.contexts)
      .map(context => ({ name: context.name || context.context || '', percent: coveragePercent(context.title || context.description), url: httpsUrl(context.detailsUrl || context.targetUrl) }))
      // A patch status is the coverage of the changed lines only, not of the project.
      .filter(context => COVERAGE_NAME.test(context.name) && !/patch/i.test(context.name) && context.percent !== null);
    if (found.length) return { repository, percent: found[0].percent, source: found[0].name, url: found[0].url, sha: commit.oid, at: iso(commit.committedDate) };
  }
  return { repository, percent: null, source: null, url: null, sha: null, at: null };
}

function summarizeAlerts(repository, alerts) {
  const counts = { critical: 0, high: 0, medium: 0, low: 0, other: 0 };
  for (const alert of alerts) {
    const severity = alert.rule?.security_severity_level;
    counts[severity in counts ? severity : 'other'] += 1;
  }
  return { repository, state: 'ok', open: alerts.length, more: alerts.length >= PAGE_SIZE, counts, url: `https://github.com/${repository}/security/code-scanning` };
}

/**
 * Reads a span of items GitHub answers newest first, filtered by date (">=from" or "from..to"): the
 * last week (`since`) and, when the history lacks part of the period, that older part (`backfill`).
 * A range that does not fit in its pages is complete only from its oldest item.
 */
async function readSpan(fetchPage, timeOf, { since, backfill = null }, pageSize = PAGE_SIZE) {
  const range = async filter => {
    const all = [];
    let cursor = null;
    for (let page = 1; page <= SPAN_LIMIT / pageSize; page += 1) {
      const { items, next } = await withRetry(() => fetchPage(filter, page, cursor));
      all.push(...items);
      if (!next) return { items: all, complete: true };
      cursor = next;
    }
    return { items: all, complete: false };
  };
  const oldest = items => Math.min(...items.map(timeOf).filter(value => value !== null));
  const recent = await range(`>=${stamp(since)}`);
  const items = [...recent.items];
  let from = recent.complete ? since : oldest(recent.items);
  let complete = recent.complete;
  if (recent.complete && backfill) {
    const older = await range(`${stamp(backfill.from)}..${stamp(backfill.to)}`);
    items.push(...older.items);
    from = older.complete ? backfill.from : Math.min(oldest(older.items), backfill.to);
    complete = older.complete;
  }
  return { items, from, complete, joined: recent.complete && !backfill };
}

/**
 * Reads one repository and keeps it in the history; the answer is the history from `windowStart`.
 * `plans` says what to read of the workflow runs and of the finished pull requests. Each part that
 * fails is reported and leaves the others.
 */
async function readRepository(client, repository, { plans, windowStart, history, now }) {
  const errors = [];
  const truncated = [];
  // A span retries each of its pages; any other part, its one request.
  const part = async (section, read, { span = false } = {}) => {
    try {
      return await (span ? read() : withRetry(read));
    } catch (error) {
      errors.push({ repository, section, code: error.code || 'GITHUB_ERROR', error: error.message });
      return null;
    }
  };
  const [runSpan, open, pullSpan, deploymentsPart, coveragePart, scanning] = await Promise.all([
    part('workflows', () => readSpan(async (created, page) => {
      const items = (await client.runsSince(repository, created, page))?.workflow_runs || [];
      return { items, next: items.length >= PAGE_SIZE };
    }, run => time(run.run_started_at || run.created_at), plans.runs), { span: true }),
    part('pullRequests', () => client.repositoryPart(repository, 'openPullRequests')),
    part('pullRequests', () => readSpan(async (updated, _page, cursor) => {
      const found = await client.finishedPulls(repository, updated, cursor, PULL_PAGE);
      return { items: nodes(found), next: found?.pageInfo?.hasNextPage ? found.pageInfo.endCursor : null };
    }, item => time(item.updatedAt), plans.pulls, PULL_PAGE), { span: true }),
    part('deploys', () => client.repositoryPart(repository, 'deployments')),
    part('coverage', () => client.repositoryPart(repository, 'coverage')),
    (async () => {
      try {
        const alerts = await client.codeAlerts(repository);
        return summarizeAlerts(repository, Array.isArray(alerts) ? alerts : []);
      } catch (error) {
        return { repository, state: error.code === 'GITHUB_NOT_ENABLED' ? 'not_enabled' : 'unavailable', open: null, more: false, counts: null, url: null, error: error.message };
      }
    })(),
  ]);
  const runs = runSpan?.items ?? null;
  const finishedPart = pullSpan;
  const finished = pullSpan?.items || [];
  const deployments = nodes(deploymentsPart?.deployments);
  if (runSpan && !runSpan.complete) truncated.push({ repository, section: 'workflows' });
  if (pullSpan && !pullSpan.complete) truncated.push({ repository, section: 'pullRequests' });
  if (deployments.length >= PAGE_SIZE && time(deployments[deployments.length - 1].createdAt) >= plans.runs.since) truncated.push({ repository, section: 'deploys' });

  // Everything read is kept, so what GitHub stops returning (or a later failure) is not lost.
  const freshRuns = (runs || []).map(run => normalizeRun(repository, run)).filter(Boolean);
  const freshPulls = [...nodes(open?.pullRequests), ...finished].map(item => normalizePullRequest(repository, item));
  const coverage = coveragePart ? findCoverage(repository, coveragePart.defaultBranchRef) : null;
  history.save(repository, 'run', freshRuns.map(run => ({ key: run.id, at: run.startedAt, data: run })));
  history.save(repository, 'deployment', deployments.map(item => normalizeDeployment(repository, item)).filter(Boolean).map(item => ({ key: item.id, at: item.at, data: item })));
  history.save(repository, 'pullRequest', freshPulls.map(item => ({ key: item.number, at: item.updatedAt || item.createdAt, data: item })));
  if (coverage?.percent != null) history.save(repository, 'coverage', [{ key: coverage.sha, at: coverage.at || new Date(now).toISOString(), data: coverage }]);
  if (scanning.state === 'ok') history.save(repository, 'scanning', [{ key: new Date(now).toISOString().slice(0, 10), at: new Date(now).toISOString(), data: scanning }]);
  // Since when the history has every run and every finished pull request: it joins what was kept
  // before when this read reached it.
  for (const [kind, span] of [['runs', runSpan], ['pulls', pullSpan]]) {
    if (!span || !Number.isFinite(span.from)) continue;
    const previous = history.reads(repository, kind);
    const { since } = plans[kind];
    const joined = span.joined && previous && previous.readAt >= since && previous.since <= since;
    history.setReads(repository, kind, { since: joined ? previous.since : span.from, readAt: now });
  }

  const from = new Date(windowStart).toISOString();
  // Open pull requests are what GitHub says now; the others come from the history.
  const kept = history.list(repository, 'pullRequest', from).filter(item => item.state !== 'open');
  return {
    repository, errors, truncated, scanning,
    read: [runs, open, finishedPart, deploymentsPart, coveragePart].some(value => value !== null),
    // Without them, a workflow run must not pass for the deploy GitHub could not tell us about.
    deploysRead: deploymentsPart !== null && runs !== null,
    pullRequestsRead: open !== null && finishedPart !== null,
    openRead: open !== null,
    runsRead: runs !== null,
    runs: history.list(repository, 'run', from),
    deployments: history.list(repository, 'deployment', from),
    openCount: open?.pullRequests?.totalCount ?? 0,
    pullRequests: [...freshPulls.filter(item => item.state === 'open'), ...kept],
    // The last coverage published, even when this read of it failed.
    coverage: coverage?.percent != null ? coverage : history.latest(repository, 'coverage') || coverage,
  };
}

/** The deploys of a repository: its GitHub deployments or, without any, its deploy-named workflow runs. */
function deploysOf(source, inWindow) {
  const deployments = source.deployments.filter(item => inWindow(item.at));
  if (deployments.length || !source.deploysRead) return deployments;
  return source.runs.filter(run => inWindow(run.at) && run.event !== 'pull_request' && DEPLOY_NAME.test(run.workflow)
    && !['cancelled', 'skipped'].includes(run.state)).map(runAsDeploy);
}

function groupBy(items, keyOf) {
  const groups = new Map();
  for (const item of items) {
    const key = keyOf(item);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return [...groups.values()];
}

const newest = (a, b) => String(b.at).localeCompare(String(a.at));
const hoursBetween = (from, to) => (time(from) === null || time(to) === null || time(to) < time(from) ? null : (time(to) - time(from)) / 3600000);

function buildDelivery(sources, { days, now }) {
  const since = now - days * DAY_MS;
  const inWindow = at => time(at) !== null && time(at) >= since && time(at) <= now;

  const deploys = sources.flatMap(source => deploysOf(source, inWindow)).sort(newest);
  // Preview environments are part of reviewing a pull request, not a release.
  const releases = deploys.filter(item => !item.preview);
  const succeeded = releases.filter(item => ['success', 'replaced'].includes(item.state));
  const failed = releases.filter(item => item.state === 'failure');
  const leadTimes = succeeded.map(item => hoursBetween(item.commitAt, item.at)).filter(value => value !== null);

  const runs = sources.flatMap(source => source.runs).filter(run => inWindow(run.startedAt));
  const workflows = groupBy(runs, run => `${run.repository}\n${run.workflow}`).map(group => {
    group.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
    const success = group.filter(run => run.state === 'success').length;
    const failure = group.filter(run => FAILED.has(run.state)).length;
    const { state, at, url, branch, actor, number } = group[0];
    return {
      repository: group[0].repository, name: group[0].workflow, runs: group.length, success, failure, successPercent: percent(success, success + failure),
      medianMinutes: round(median(group.filter(run => run.minutes !== null && (run.state === 'success' || FAILED.has(run.state))).map(run => run.minutes))),
      last: { state, at, url, branch, actor, number },
      recent: group.slice(0, 12).reverse().map(run => ({ state: run.state, number: run.number, at: run.at, url: run.url })),
    };
  }).sort((a, b) => b.last.at.localeCompare(a.last.at));

  const pullRequests = sources.flatMap(source => source.pullRequests);
  const open = pullRequests.filter(item => item.state === 'open').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const merged = pullRequests.filter(item => inWindow(item.mergedAt)).sort((a, b) => b.mergedAt.localeCompare(a.mergedAt));
  const mergedByPeople = merged.filter(item => item.author && !item.author.bot);
  const firstReview = pullRequests.filter(item => inWindow(item.createdAt)).map(item => {
    const times = item.reviews.filter(review => !review.by.bot).map(review => hoursBetween(item.createdAt, review.at)).filter(value => value !== null);
    return times.length ? Math.min(...times) : null;
  }).filter(value => value !== null);
  const describe = item => ({
    ...item,
    reviews: undefined,
    reviewers: [...new Set(item.reviews.filter(review => !review.by.bot).map(review => review.by.login))],
    approvals: new Set(item.reviews.filter(review => review.state === 'APPROVED').map(review => review.by.login)).size,
  });

  const people = new Map();
  const count = (who, field, at) => {
    if (!who || !inWindow(at)) return;
    const entry = people.get(who.login) || { login: who.login, bot: who.bot, opened: 0, merged: 0, reviewed: 0, deploys: 0, lastAt: at };
    entry[field] += 1;
    if (at > entry.lastAt) entry.lastAt = at;
    people.set(who.login, entry);
  };
  for (const item of pullRequests) {
    count(item.author, 'opened', item.createdAt);
    count(item.author, 'merged', item.mergedAt);
    // One pull request reviewed, however many comments or rounds it took.
    for (const rounds of groupBy(item.reviews.filter(review => inWindow(review.at)), review => review.by.login)) count(rounds[0].by, 'reviewed', rounds[rounds.length - 1].at);
  }
  for (const item of releases) count(item.actor, 'deploys', item.at);

  const success = workflows.reduce((total, item) => total + item.success, 0);
  const failure = workflows.reduce((total, item) => total + item.failure, 0);
  // A count is unknown, not zero, when nothing was read or when it is zero and part was not read.
  const known = (field, value) => {
    const read = sources.filter(source => source[field]).length;
    return read === 0 || (value === 0 && read < sources.length) ? null : value;
  };
  return {
    summary: {
      deploys: known('deploysRead', succeeded.length), failedDeploys: failed.length, deployFailurePercent: percent(failed.length, succeeded.length + failed.length),
      deploysPerWeek: known('deploysRead', round((succeeded.length / days) * 7)), leadTimeHours: round(median(leadTimes)),
      workflowRuns: known('runsRead', runs.length), workflowSuccessPercent: percent(success, success + failure),
      openPullRequests: known('openRead', sources.reduce((total, source) => total + source.openCount, 0)), mergedPullRequests: known('pullRequestsRead', merged.length),
      mergeHours: round(median(mergedByPeople.map(item => hoursBetween(item.createdAt, item.mergedAt)).filter(value => value !== null))),
      firstReviewHours: round(median(firstReview)),
      reviewedPercent: percent(mergedByPeople.filter(item => item.reviews.some(review => !review.by.bot)).length, mergedByPeople.length),
    },
    environments: groupBy(releases, item => `${item.repository}\n${item.environment}`).map(group => ({
      repository: group[0].repository, name: group[0].environment, source: group[0].source, latest: group[0],
      deploys: group.length, failures: group.filter(item => item.state === 'failure').length,
    })),
    deploys: deploys.slice(0, 30),
    withoutDeploys: sources.filter(source => source.deploysRead && !deploys.some(item => item.repository === source.repository)).map(source => source.repository),
    workflows,
    pullRequests: { open: open.map(describe), merged: merged.slice(0, 20).map(describe) },
    scanning: sources.map(source => source.scanning),
    coverage: sources.map(source => source.coverage).filter(Boolean),
    people: [...people.values()].sort((a, b) => Number(a.bot) - Number(b.bot) || b.lastAt.localeCompare(a.lastAt)),
    errors: sources.flatMap(source => source.errors),
    truncated: sources.flatMap(source => source.truncated),
  };
}

function createGithubDelivery({ client, history = createGithubHistory(), now = () => Date.now() }) {
  const cache = new Map();

  /**
   * What to read of a repository (its runs or its finished pull requests): the last week (or since the last read, when longer ago) and, while
   * the history does not reach the start of the period, the part it lacks. Without history, all of it.
   */
  function readFrom(repository, kind, windowStart, at) {
    const previous = history.reads(repository, kind);
    if (!previous || previous.readAt < windowStart) return { since: windowStart };
    const since = Math.max(windowStart, Math.min(at - READ_MS, previous.readAt - HOUR_MS));
    return { since, backfill: previous.since > windowStart ? { from: windowStart, to: previous.since } : null };
  }

  async function read(repositories, days) {
    const at = now();
    const windowStart = at - days * DAY_MS;
    const sources = [];
    for (let index = 0; index < repositories.length; index += PARALLEL_REPOSITORIES) {
      sources.push(...await Promise.all(repositories.slice(index, index + PARALLEL_REPOSITORIES).map(repository =>
        readRepository(client, repository, {
          plans: { runs: readFrom(repository, 'runs', windowStart, at), pulls: readFrom(repository, 'pulls', windowStart, at) }, windowStart, history, now: at,
        }))));
    }
    // The period ends when the read did, so what happened while reading is in it.
    return { sources, at: Math.max(at, now()) };
  }

  /** `repository` narrows the answer to one of them without reading GitHub again. */
  return async function delivery(applicationId, { enabled, repositories, days = DEFAULT_WINDOW, repository = '', refresh = false }) {
    const window = Number(days);
    if (!WINDOWS.includes(window)) throw Object.assign(new Error(`days must be one of ${WINDOWS.join(', ')}`), { statusCode: 400, code: 'INVALID_WINDOW' });
    if (repository && !repositories.includes(repository)) throw Object.assign(new Error('The application does not sync with this repository'), { statusCode: 404, code: 'REPOSITORY_NOT_SYNCED' });
    const base = { enabled, repositories, days: window, repository: repository || null };
    if (!enabled || !repositories.length) return { ...base, retrievedAt: null };
    const key = `${applicationId}\n${window}\n${repositories.join(',')}`;
    let entry = cache.get(key);
    // Requests that arrive while it is being read share that read.
    if (!entry || (entry.result && (refresh || now() - entry.result.at >= CACHE_MS))) {
      entry = { result: null, pending: null };
      cache.set(key, entry);
      entry.pending = read(repositories, window).then(result => {
        // When everything failed (for example gh is logged out) the next request tries again.
        if (result.sources.some(source => source.read)) entry.result = result;
        else cache.delete(key);
        return result;
      }, error => { cache.delete(key); throw error; });
    }
    const { sources, at } = entry.result || await entry.pending;
    const selected = repository ? sources.filter(source => source.repository === repository) : sources;
    return { ...base, retrievedAt: new Date(at).toISOString(), ...buildDelivery(selected, { days: window, now: at }) };
  };
}

module.exports = { DEFAULT_WINDOW, WINDOWS, buildDelivery, coveragePercent, createGithubDelivery };
