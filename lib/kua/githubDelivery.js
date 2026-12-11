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
const CACHE_MS = 5 * 60 * 1000;
const PARALLEL_REPOSITORIES = 3;
const RUN_PAGES = 3;
const PAGE_SIZE = 100;
const WINDOWS = [7, 30, 90];
const DEPLOY_NAME = /deploy|release|publish|rollout|\bcd\b|production|prod\b/i;
const PREVIEW_ENVIRONMENT = /preview|\bpr[-_ ]?\d+/i;
const COVERAGE_NAME = /codecov|coveralls|coverage|cobertura/i;
const RETRY = new Set(['GITHUB_ERROR', 'GITHUB_UNREACHABLE']);
const FAILED = new Set(['failure', 'timed_out', 'startup_failure']);
const DEPLOYMENT_STATES = {
  SUCCESS: 'success', ACTIVE: 'success', INACTIVE: 'replaced', FAILURE: 'failure', ERROR: 'failure',
  IN_PROGRESS: 'running', PENDING: 'running', QUEUED: 'running', WAITING: 'waiting',
};

const time = value => { const parsed = Date.parse(value || ''); return Number.isFinite(parsed) ? parsed : null; };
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

/** Reads one repository. Each part that fails is reported and leaves the others. */
async function readRepository(client, repository, since) {
  const errors = [];
  const truncated = [];
  // Reading is harmless, so a slow or failing answer of GitHub gets a second try.
  const part = async (section, read) => {
    try {
      try { return await read(); } catch (error) {
        if (!RETRY.has(error.code)) throw error;
        return await read();
      }
    } catch (error) {
      errors.push({ repository, section, code: error.code || 'GITHUB_ERROR', error: error.message });
      return null;
    }
  };
  const [runs, open, finishedPart, deploymentsPart, coveragePart, scanning] = await Promise.all([
    part('workflows', async () => {
      const all = [];
      for (let page = 1; page <= RUN_PAGES; page += 1) {
        const items = (await client.runsSince(repository, new Date(since).toISOString().slice(0, 10), page))?.workflow_runs || [];
        all.push(...items);
        if (items.length < PAGE_SIZE) return all;
      }
      truncated.push({ repository, section: 'workflows' });
      return all;
    }),
    part('pullRequests', () => client.repositoryPart(repository, 'openPullRequests')),
    part('pullRequests', () => client.repositoryPart(repository, 'finishedPullRequests')),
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
  const finished = nodes(finishedPart?.pullRequests);
  const deployments = nodes(deploymentsPart?.deployments);
  const full = (list, field) => list.length >= PAGE_SIZE && time(list[list.length - 1][field]) >= since;
  if (full(finished, 'updatedAt')) truncated.push({ repository, section: 'pullRequests' });
  if (full(deployments, 'createdAt')) truncated.push({ repository, section: 'deploys' });
  return {
    repository, errors, truncated, scanning,
    read: [runs, open, finishedPart, deploymentsPart, coveragePart].some(value => value !== null),
    // Without them, a workflow run must not pass for the deploy GitHub could not tell us about.
    deploysRead: deploymentsPart !== null && runs !== null,
    pullRequestsRead: open !== null && finishedPart !== null,
    openRead: open !== null,
    runsRead: runs !== null,
    runs: (runs || []).map(run => normalizeRun(repository, run)).filter(Boolean),
    deployments: deployments.map(item => normalizeDeployment(repository, item)).filter(Boolean),
    openCount: open?.pullRequests?.totalCount ?? 0,
    pullRequests: [...nodes(open?.pullRequests), ...finished].map(item => normalizePullRequest(repository, item)),
    coverage: coveragePart ? findCoverage(repository, coveragePart.defaultBranchRef) : null,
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

function createGithubDelivery({ client, now = () => Date.now() }) {
  const cache = new Map();

  async function read(repositories, days) {
    const since = now() - days * DAY_MS;
    const sources = [];
    for (let index = 0; index < repositories.length; index += PARALLEL_REPOSITORIES) {
      sources.push(...await Promise.all(repositories.slice(index, index + PARALLEL_REPOSITORIES).map(repository => readRepository(client, repository, since))));
    }
    return { sources, at: now() };
  }

  /** `repository` narrows the answer to one of them without reading GitHub again. */
  return async function delivery(applicationId, { enabled, repositories, days = 30, repository = '', refresh = false }) {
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

module.exports = { WINDOWS, buildDelivery, coveragePercent, createGithubDelivery };
