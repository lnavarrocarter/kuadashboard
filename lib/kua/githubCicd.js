'use strict';
/**
 * lib/kua/githubCicd.js
 * Plugin GitHub CI/CD (#238): explains what changed and when in a KUA Application.
 *
 * Read-only. It reads GitHub Actions runs and deployments of the repositories associated with an
 * application (REST API, GET only) and exposes them as `history` evidence of the extension
 * contract (#156). For a resource that no longer exists (#236) it names the deploy that most
 * likely replaced it: "probably deploy #N (commit, author, time)". It never writes to GitHub,
 * never triggers a workflow, and never changes membership or relationships by itself.
 *
 * It uses the GitHub CLI (`gh`) already logged in on this computer: KUA stores no token. Which
 * applications sync with GitHub, and which repositories, is local to this computer (never part of
 * the application, sync or export).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { canonicalFromApm } = require('./applicationRegistryService');
const { readPresence } = require('../apm/resourcePresence');
const { DEFAULT_WINDOW, WINDOWS, createGithubDelivery } = require('./githubDelivery');
const { createGithubHistory } = require('./githubHistory');

const SOURCE_ID = 'github.cicd';
const MAX_REPOSITORIES = 10;
const CACHE_MS = 5 * 60 * 1000;
const DEPLOY_NAME = /deploy|release|publish|rollout|\bcd\b|production|prod\b/i;
// A resource is replaced by a deploy shortly before it is noticed missing.
const LOOKBACK_MS = 3 * 24 * 60 * 60 * 1000;
const LOOKAHEAD_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const GITHUB_CICD_MANIFEST = Object.freeze({
  manifestVersion: 1,
  id: SOURCE_ID,
  version: '1.0.0',
  contractVersion: 1,
  source: { kind: 'builtin', publisher: 'KUA', name: 'GitHub CI/CD' },
  capabilities: {
    discovery: false,
    enrichment: false,
    relationshipEvidence: false,
    telemetry: false,
    historicalSearch: true,
    findings: false,
  },
  transport: { kind: 'internal', runtime: 'node' },
  scopes: ['application', 'resource'],
  permissions: ['github.actions.read', 'github.deployments.read', 'github.pull_requests.read', 'github.checks.read', 'github.code_scanning.read'],
});

function githubError(message, statusCode, code) {
  return Object.assign(new Error(message), { statusCode, code });
}

/** "owner/repo" from "owner/repo", "https://github.com/owner/repo(.git)" or "git@github.com:owner/repo.git". */
function parseRepository(input) {
  // Bounded before any pattern runs: a repository reference is short (owner ≤ 39, name ≤ 100).
  let value = String(input || '').trim().slice(0, 300);
  value = value.replace(/^git@github\.com:/i, '').replace(/^https:\/\/github\.com\//i, '');
  // Trailing slashes without a regular expression (CodeQL js/polynomial-redos).
  let end = value.length;
  while (end > 0 && value[end - 1] === '/') end -= 1;
  value = value.slice(0, end);
  if (value.toLowerCase().endsWith('.git')) value = value.slice(0, -4);
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(value);
  if (!match || match[2] === '.' || match[2] === '..') throw githubError(`"${String(input || '').slice(0, 80)}" is not a GitHub repository (owner/name)`, 400, 'INVALID_REPOSITORY');
  return `${match[1]}/${match[2]}`;
}

function normalizeRepositories(list) {
  if (!Array.isArray(list)) throw githubError('repositories must be an array', 400, 'INVALID_REPOSITORY');
  const repositories = [];
  for (const item of list) {
    const repository = parseRepository(item);
    if (!repositories.some(existing => existing.toLowerCase() === repository.toLowerCase())) repositories.push(repository);
  }
  if (repositories.length > MAX_REPOSITORIES) throw githubError(`At most ${MAX_REPOSITORIES} repositories per application`, 400, 'TOO_MANY_REPOSITORIES');
  return repositories;
}

function ghFailure(error) {
  const text = `${error?.stderr || ''} ${error?.message || ''}`;
  if (error?.code === 'ENOENT') return githubError('The GitHub CLI (gh) is not installed on this computer', 409, 'GH_NOT_INSTALLED');
  if (error?.killed) return githubError('GitHub did not answer in time', 502, 'GITHUB_UNREACHABLE');
  if (/gh auth login|not logged in|authentication|HTTP 401|bad credentials/i.test(text)) return githubError('The GitHub CLI is not logged in: run "gh auth login"', 409, 'GH_NOT_AUTHENTICATED');
  if (/code scanning is not enabled|advanced security must be enabled|code security must be enabled|no analysis found/i.test(text)) return githubError('Code scanning is not enabled in this repository', 404, 'GITHUB_NOT_ENABLED');
  if (/could not resolve to a repository/i.test(text)) return githubError('Repository not found or not visible to your GitHub account', 404, 'GITHUB_NOT_FOUND');
  if (/rate limit|HTTP 429/i.test(text)) return githubError('GitHub rate limit reached', 403, 'GITHUB_RATE_LIMITED');
  if (/HTTP 404/i.test(text)) return githubError('Repository not found or not visible to your GitHub account', 404, 'GITHUB_NOT_FOUND');
  if (/HTTP 403/i.test(text)) return githubError('Your GitHub account cannot read this repository', 403, 'GITHUB_FORBIDDEN');
  if (/could not resolve|timed out|connection|network/i.test(text)) return githubError('GitHub could not be reached', 502, 'GITHUB_UNREACHABLE');
  return githubError('The GitHub CLI failed', 502, 'GITHUB_ERROR');
}

function execGh(args, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile('gh', args, { timeout: timeoutMs, maxBuffer: 20 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1', NO_COLOR: '1' } }, (error, stdout, stderr) => {
      if (error) { error.stderr = stderr; reject(error); } else resolve(stdout);
    });
  });
}

// Queries, never mutations. One per part: GitHub gives up on a query after 10 seconds, and all of
// them together take about that long in a busy repository.
const PULL_REQUEST_FIELDS = `
  number title url state isDraft createdAt updatedAt mergedAt closedAt additions deletions changedFiles reviewDecision
  author { login __typename }
  reviews(first: 30) { nodes { state submittedAt author { login __typename } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }`;
const repositoryQuery = body => `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${body} } }`;
const QUERIES = {
  openPullRequests: repositoryQuery(`pullRequests(states: OPEN, first: 100, orderBy: { field: CREATED_AT, direction: DESC }) { totalCount nodes { ${PULL_REQUEST_FIELDS} } }`),
  // Finished pull requests by the date they were last updated, newest first, like the workflow runs.
  finishedPullRequests: `query($q: String!, $after: String, $first: Int!) { search(query: $q, type: ISSUE, first: $first, after: $after) {
    pageInfo { hasNextPage endCursor } nodes { ... on PullRequest { ${PULL_REQUEST_FIELDS} } }
  } }`,
  deployments: repositoryQuery(`deployments(first: 100, orderBy: { field: CREATED_AT, direction: DESC }) { nodes {
    databaseId environment createdAt creator { login __typename } latestStatus { state logUrl } commit { oid url messageHeadline committedDate }
  } }`),
  // Coverage is published as a check or a status of the latest commits of the default branch.
  coverage: repositoryQuery(`defaultBranchRef { name target { ... on Commit { history(first: 10) { nodes {
    oid committedDate statusCheckRollup { contexts(first: 50) { nodes {
      ... on CheckRun { name title detailsUrl }
      ... on StatusContext { context description targetUrl }
    } } }
  } } } } }`),
};

/** Read-only client over the local GitHub CLI: `gh api` GET requests, `gh repo list`, `gh search` and the GraphQL queries above. */
function createGithubClient({ exec = execGh } = {}) {
  async function json(args) {
    let output;
    try { output = await exec(args); } catch (error) { throw ghFailure(error); }
    try { return JSON.parse(output || 'null'); } catch { throw githubError('The GitHub CLI answered something unreadable', 502, 'GITHUB_ERROR'); }
  }
  const api = pathname => json(['api', '--method', 'GET', pathname, '-H', 'X-GitHub-Api-Version: 2022-11-28']);

  return {
    user: () => api('user'),
    organizations: () => api('user/orgs?per_page=100'),
    availableRepositories: owner => json(['repo', 'list', ...(owner ? [owner] : []), '--limit', '100', '--json', 'nameWithOwner']),
    searchRepositories: (query, owners) => json(['search', 'repos', query, ...owners.flatMap(owner => ['--owner', owner]), '--limit', '20', '--json', 'fullName']),
    workflowRuns: repository => api(`repos/${repository}/actions/runs?per_page=50&exclude_pull_requests=true`),
    deployments: repository => api(`repos/${repository}/deployments?per_page=30`),
    // `created` is a GitHub date filter: ">=2026-12-04T10:00:00Z" or "2026-11-11T00:00:00Z..2026-11-26T08:00:00Z".
    runsSince: (repository, created, page) => api(`repos/${repository}/actions/runs?per_page=100&page=${page}&exclude_pull_requests=true&created=${encodeURIComponent(created)}`),
    codeAlerts: repository => api(`repos/${repository}/code-scanning/alerts?state=open&per_page=100`),
    /** Merged or closed pull requests updated in `updated` (">=date" or "from..to"), `first` a page from `after`. */
    finishedPulls: async (repository, updated, after = null, first = 50) => {
      const answer = await json(['api', 'graphql', '-f', `q=repo:${repository} is:pr is:closed sort:updated-desc updated:${updated}`,
        ...(after ? ['-f', `after=${after}`] : []), '-F', `first=${first}`, '-f', `query=${QUERIES.finishedPullRequests}`]);
      if (!answer?.data?.search) throw githubError('GitHub answered something unreadable', 502, 'GITHUB_ERROR');
      return answer.data.search;
    },
    /** One of QUERIES for a repository. */
    repositoryPart: async (repository, part) => {
      const [owner, name] = repository.split('/');
      const answer = await json(['api', 'graphql', '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `query=${QUERIES[part]}`]);
      const found = answer?.data?.repository;
      if (!found) throw githubError('Repository not found or not visible to your GitHub account', 404, 'GITHUB_NOT_FOUND');
      return found;
    },
  };
}

const OWNER = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
const SEARCH = /^[\w.][\w. -]{2,59}$/;

const iso = value => {
  const time = Date.parse(value || '');
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
};

function fromWorkflowRun(repository, run) {
  const at = iso(run.updated_at || run.run_started_at || run.created_at);
  if (!at || run.status !== 'completed') return null;
  return {
    id: `run:${repository}:${run.id}`,
    kind: 'workflow_run',
    repository,
    number: run.run_number,
    name: String(run.name || run.display_title || 'workflow').slice(0, 120),
    conclusion: run.conclusion || null,
    deploy: run.conclusion === 'success' && DEPLOY_NAME.test(String(run.name || '')),
    sha: run.head_sha ? String(run.head_sha) : null,
    branch: run.head_branch || null,
    actor: run.triggering_actor?.login || run.actor?.login || null,
    commit: run.head_commit ? {
      message: String(run.head_commit.message || '').split('\n')[0].slice(0, 160),
      author: run.head_commit.author?.name || null,
      at: iso(run.head_commit.timestamp),
    } : null,
    at,
    url: typeof run.html_url === 'string' && run.html_url.startsWith('https://github.com/') ? run.html_url : null,
  };
}

function fromDeployment(repository, deployment) {
  const at = iso(deployment.created_at);
  if (!at) return null;
  return {
    id: `deployment:${repository}:${deployment.id}`,
    kind: 'deployment',
    repository,
    number: deployment.id,
    name: String(deployment.environment || 'deployment').slice(0, 120),
    conclusion: null,
    deploy: true,
    sha: deployment.sha ? String(deployment.sha) : null,
    branch: deployment.ref || null,
    actor: deployment.creator?.login || null,
    commit: deployment.description ? { message: String(deployment.description).split('\n')[0].slice(0, 160), author: null, at: null } : null,
    at,
    // The API URL is not a page: link the commit of the deployment instead.
    url: deployment.sha ? `https://github.com/${repository}/commit/${deployment.sha}` : null,
  };
}

/** The event that most likely replaced something at `at`: a deploy shortly before it, nearest first. */
function likelyCause(events, at) {
  const reference = Date.parse(at);
  if (!Number.isFinite(reference)) return null;
  const candidates = events
    .filter(event => event.conclusion !== 'failure' && event.conclusion !== 'cancelled')
    .map(event => ({ event, delta: reference - Date.parse(event.at) }))
    .filter(item => item.delta >= -LOOKAHEAD_MS && item.delta <= LOOKBACK_MS);
  if (!candidates.length) return null;
  const rank = item => (item.event.deploy ? 0 : 1);
  candidates.sort((a, b) => rank(a) - rank(b) || Math.abs(a.delta) - Math.abs(b.delta));
  const { event, delta } = candidates[0];
  return { event, minutesBefore: Math.round(delta / 60000), confidence: event.deploy ? 'probable' : 'possible' };
}

/** Deploy frequency, lead time (commit → deploy) and change failure rate over the last `days`: DORA (#96). */
function deliveryMetrics(events, { days = 30, now = Date.now() } = {}) {
  const since = now - days * DAY_MS;
  const inWindow = events.filter(event => Date.parse(event.at) >= since && Date.parse(event.at) <= now);
  const deploys = inWindow.filter(event => event.deploy);
  const leadTimes = deploys
    .filter(event => event.commit?.at && Date.parse(event.at) >= Date.parse(event.commit.at))
    .map(event => (Date.parse(event.at) - Date.parse(event.commit.at)) / 3600000)
    .sort((a, b) => a - b);
  const median = leadTimes.length
    ? (leadTimes.length % 2 ? leadTimes[(leadTimes.length - 1) / 2] : (leadTimes[leadTimes.length / 2 - 1] + leadTimes[leadTimes.length / 2]) / 2)
    : null;
  // Change failure rate: deploy-named workflow runs that completed, failed or not. GitHub
  // deployments carry no failure signal, so they count as deploys but not as change runs.
  const changeRuns = inWindow.filter(event => event.kind === 'workflow_run'
    && DEPLOY_NAME.test(String(event.name || '')) && ['success', 'failure'].includes(event.conclusion));
  const changeFailures = changeRuns.filter(event => event.conclusion === 'failure').length;
  return {
    days,
    deploys: deploys.length,
    perWeek: Math.round((deploys.length / days) * 7 * 10) / 10,
    leadTimeHours: median === null ? null : Math.round(median * 10) / 10,
    leadTimeSamples: leadTimes.length,
    changeRuns: changeRuns.length,
    changeFailures,
    changeFailureRatePercent: changeRuns.length ? Math.round((changeFailures / changeRuns.length) * 1000) / 10 : null,
  };
}

function createGithubCicd({ dataDir = null, client = createGithubClient(), apmDatabase = null, fileSystem = fs, now = () => Date.now(), history = createGithubHistory({ dataDir }) } = {}) {
  const file = dataDir ? path.join(dataDir, 'github-cicd.json') : null;
  let state = { applications: {}, updatedAt: null };
  try { if (file) state = { ...state, ...JSON.parse(fileSystem.readFileSync(file, 'utf8')) }; } catch { /* nothing synced yet */ }
  const github = client;
  const cache = new Map();
  const readDelivery = createGithubDelivery({ client: github, history, now });
  let statusCache = null;

  function persist() {
    state.updatedAt = new Date(now()).toISOString();
    if (!file) return;
    fileSystem.mkdirSync(path.dirname(file), { recursive: true });
    fileSystem.writeFileSync(file, JSON.stringify({ applications: state.applications, updatedAt: state.updatedAt }));
  }

  /** Whether the GitHub CLI of this computer is installed and logged in. */
  async function connection({ refresh = false } = {}) {
    if (!refresh && statusCache && now() - statusCache.at < 60000) return statusCache.value;
    let value;
    try {
      const user = await github.user();
      value = { available: true, authenticated: true, login: user?.login ? String(user.login) : null, readOnly: true };
    } catch (error) {
      value = { available: error.code !== 'GH_NOT_INSTALLED', authenticated: false, login: null, readOnly: true, code: error.code || 'GITHUB_ERROR', error: error.message };
    }
    statusCache = { at: now(), value };
    return value;
  }

  /** Repositories the application's workloads declare (annotation or label), seen by the collector. */
  function discovered(applicationId) {
    if (!apmDatabase?.listResources) return [];
    const found = new Map();
    try {
      for (const resource of apmDatabase.listResources(applicationId)) {
        const { repository, repositorySource } = readPresence(apmDatabase, resource.id);
        if (!repository) continue;
        const key = repository.toLowerCase();
        const current = found.get(key) || { repository, source: repositorySource, resources: 0 };
        found.set(key, { ...current, resources: current.resources + 1 });
      }
    } catch { /* discovery is a convenience */ }
    return [...found.values()].sort((a, b) => a.repository.localeCompare(b.repository));
  }

  const hasEnabledApplications = () => Object.values(state.applications).some(entry => entry?.enabled === true);
  const stored = applicationId => [...(state.applications[applicationId]?.repositories || [])];
  /** Picked by hand plus declared by the workloads. */
  const effective = applicationId => {
    const all = [...stored(applicationId), ...discovered(applicationId).map(item => item.repository)];
    return all.filter((name, index) => all.findIndex(other => other.toLowerCase() === name.toLowerCase()) === index).slice(0, MAX_REPOSITORIES);
  };
  const settings = applicationId => ({
    enabled: state.applications[applicationId]?.enabled === true,
    repositories: stored(applicationId),
    discovered: discovered(applicationId),
    // Days the GitHub tab reads: a week unless asked for more, up to 30.
    days: WINDOWS.includes(state.applications[applicationId]?.days) ? state.applications[applicationId].days : DEFAULT_WINDOW,
  });

  function configure(applicationId, { enabled, repositories, days } = {}) {
    const current = { enabled: settings(applicationId).enabled, repositories: stored(applicationId), days: settings(applicationId).days };
    if (days !== undefined && !WINDOWS.includes(Number(days))) throw githubError(`days must be one of ${WINDOWS.join(', ')}`, 400, 'INVALID_WINDOW');
    const next = {
      enabled: enabled === undefined ? current.enabled : enabled === true,
      repositories: repositories === undefined ? current.repositories : normalizeRepositories(repositories),
      days: days === undefined ? current.days : Number(days),
    };
    if (next.enabled || next.repositories.length) state.applications[applicationId] = next;
    else delete state.applications[applicationId];
    cache.delete(applicationId);
    persist();
    return settings(applicationId);
  }

  /** Repositories the logged-in account can see, to pick from instead of typing. */
  /** The account and the organizations it belongs to: the owners repositories are grouped by. */
  async function owners() {
    const [user, organizations] = await Promise.all([github.user(), github.organizations().catch(() => [])]);
    const logins = [user?.login, ...(Array.isArray(organizations) ? organizations.map(org => org?.login) : [])];
    return [...new Set(logins.filter(login => typeof login === 'string' && OWNER.test(login)))];
  }

  /** Repositories of one owner (listed when asked) or, with 3+ letters, matching `query` in any owner. */
  async function availableRepositories({ owner, query } = {}) {
    if (owner !== undefined && !OWNER.test(owner)) throw githubError('Invalid owner', 400, 'INVALID_OWNER');
    const text = String(query || '').trim();
    let names;
    if (text) {
      if (!SEARCH.test(text)) throw githubError('Search with at least 3 letters', 400, 'INVALID_QUERY');
      const list = await github.searchRepositories(text, owner ? [owner] : await owners());
      names = (Array.isArray(list) ? list : []).map(item => item?.fullName);
    } else {
      const list = await github.availableRepositories(owner);
      names = (Array.isArray(list) ? list : []).map(item => item?.nameWithOwner);
    }
    return names.filter(name => typeof name === 'string');
  }

  /** Events of the application's repositories. A repository that fails is reported, not fatal. */
  async function activity(applicationId, { refresh = false } = {}) {
    const enabled = settings(applicationId).enabled;
    const list = effective(applicationId);
    const empty = { enabled, repositories: list, events: [], errors: [], retrievedAt: new Date(now()).toISOString() };
    if (!enabled || !list.length) return empty;
    const cached = cache.get(applicationId);
    if (!refresh && cached && now() - cached.at < CACHE_MS && cached.key === list.join(',')) return cached.value;
    const events = [];
    const errors = [];
    for (const repository of list) {
      try {
        const [runs, deployments] = await Promise.all([github.workflowRuns(repository), github.deployments(repository)]);
        for (const run of runs?.workflow_runs || []) { const event = fromWorkflowRun(repository, run); if (event) events.push(event); }
        for (const deployment of Array.isArray(deployments) ? deployments : []) { const event = fromDeployment(repository, deployment); if (event) events.push(event); }
      } catch (error) {
        errors.push({ repository, code: error.code || 'GITHUB_ERROR', error: error.message });
      }
    }
    events.sort((a, b) => b.at.localeCompare(a.at));
    const value = { ...empty, events, errors };
    // Nothing is cached when everything failed (for example the CLI is logged out), so the next read retries.
    if (events.length || !errors.length) cache.set(applicationId, { at: now(), key: list.join(','), value });
    return value;
  }

  /** Adds `cause` to each missing resource of the observer (#236). Never fails the observer. */
  async function explainMissing(applicationId, items) {
    let result;
    try { result = await activity(applicationId); } catch { return items; }
    if (!result.events.length) return items;
    return items.map(item => {
      const found = likelyCause(result.events, item.successors?.[0]?.createdAt || item.goneSince);
      return found ? { ...item, cause: { ...found, source: SOURCE_ID } } : item;
    });
  }

  /** The probable cause of each resource of the application that stopped existing, to mark it on the Architecture canvas. */
  async function causes(applicationId) {
    if (!apmDatabase || !settings(applicationId).enabled) return [];
    const gone = [];
    try {
      for (const resource of apmDatabase.listResources(applicationId)) {
        const presence = readPresence(apmDatabase, resource.id);
        if (!presence.goneSince || presence.ignored) continue;
        gone.push({ name: resource.name, kind: resource.kind || null, namespace: resource.namespace || null, kubeContext: resource.kubeContext || null, goneSince: presence.goneSince });
      }
    } catch { return []; }
    return (await explainMissing(applicationId, gone)).filter(item => item.cause);
  }

  function evidenceRecord(applicationId, retrievedAt, event, resourceId, summaryPrefix = '') {
    const label = `${event.repository} ${event.kind === 'deployment' ? 'deployment' : 'run'} #${event.number}`;
    const what = `${event.kind === 'deployment' ? 'Deployment to' : 'Workflow'} ${event.name}${event.conclusion ? ` ${event.conclusion}` : ''}${event.branch ? ` on ${event.branch}` : ''}${event.actor ? ` by ${event.actor}` : ''}.`;
    return {
      schemaVersion: 1,
      id: `evidence:${crypto.createHash('sha256').update(`${SOURCE_ID}\n${event.id}\n${resourceId || ''}`).digest('hex').slice(0, 32)}`,
      sourceId: SOURCE_ID,
      reference: { kind: 'external', uri: event.url || `https://github.com/${event.repository}`, label },
      scope: { applicationId, resourceId, scopeKey: null },
      observedAt: event.at,
      retrievedAt,
      revision: null,
      generation: event.sha ? event.sha.slice(0, 40) : null,
      freshness: 'unknown',
      class: 'history',
      summary: `${summaryPrefix}${what}`.slice(0, 1000),
    };
  }

  // Resources of the application that stopped existing (#236), by their registry id.
  function missingResources(applicationId) {
    if (!apmDatabase) return [];
    const application = apmDatabase.getApplication(applicationId);
    if (!application) return [];
    const registryIds = new Set(apmDatabase.listRegistryResources(applicationId).map(resource => resource.id));
    const missing = [];
    for (const resource of apmDatabase.listResources(applicationId)) {
      const presence = readPresence(apmDatabase, resource.id);
      if (!presence.goneSince) continue;
      let registryId = null;
      try { registryId = canonicalFromApm(application, resource).id; } catch { /* not in the registry */ }
      if (registryId && registryIds.has(registryId)) missing.push({ registryId, name: resource.name, goneSince: presence.goneSince });
    }
    return missing;
  }

  const adapter = {
    manifest: GITHUB_CICD_MANIFEST,
    async queryEvidence({ applicationId }) {
      const result = await activity(applicationId);
      const records = result.events.slice(0, 100).map(event => evidenceRecord(applicationId, result.retrievedAt, event, null));
      // The deploy that most likely replaced each missing resource is history of that resource.
      for (const item of missingResources(applicationId)) {
        const found = likelyCause(result.events, item.goneSince);
        if (found) records.push(evidenceRecord(applicationId, result.retrievedAt, found.event, item.registryId, `Probably replaced ${item.name}: `));
      }
      return records;
    },
  };

  return {
    adapter, connection, settings, configure, owners, availableRepositories, activity, explainMissing, causes, hasEnabledApplications,
    // Deploys, workflows, pull requests, code scanning, coverage and people (the GitHub tab).
    delivery: (applicationId, options = {}) => readDelivery(applicationId, { ...options, enabled: settings(applicationId).enabled, days: settings(applicationId).days, repositories: effective(applicationId) }),
    metrics: async (applicationId, options) => deliveryMetrics((await activity(applicationId)).events, { now: now(), ...options }),
  };
}

module.exports = {
  GITHUB_CICD_MANIFEST,
  createGithubCicd,
  createGithubClient,
  deliveryMetrics,
  likelyCause,
  normalizeRepositories,
  parseRepository,
};
