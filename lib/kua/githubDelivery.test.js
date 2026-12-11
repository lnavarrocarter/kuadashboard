'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createGithubClient } = require('./githubCicd');
const { coveragePercent, createGithubDelivery } = require('./githubDelivery');

const NOW = Date.parse('2026-12-11T12:00:00Z');
const DAY_MS = 24 * 60 * 60 * 1000;
const fail = (code, message = code) => { throw Object.assign(new Error(message), { code }); };
const run = (number, conclusion, extra = {}) => ({
  run_number: number, name: 'CI', event: 'push', status: conclusion ? 'completed' : 'in_progress', conclusion, head_sha: 'a'.repeat(40), head_branch: 'main',
  triggering_actor: { login: 'ana', type: 'User' }, run_started_at: `2026-12-0${number}T10:00:00Z`, updated_at: `2026-12-0${number}T10:10:00Z`,
  html_url: `https://github.com/acme/api/actions/runs/${number}`, head_commit: { message: 'Change', timestamp: `2026-12-0${number}T09:10:00Z` }, ...extra,
});
const deployment = (environment, state, createdAt) => ({
  environment, createdAt, creator: { login: 'bob', __typename: 'User' }, latestStatus: { state, logUrl: 'javascript:alert(1)' },
  commit: { oid: 'b'.repeat(40), url: 'https://github.com/acme/api/commit/b', messageHeadline: 'Release', committedDate: '2026-12-05T08:00:00Z' },
});
const review = (login, state, submittedAt, type = 'User') => ({ state, submittedAt, author: { login, __typename: type } });
const pull = (number, extra = {}) => ({
  number, title: `PR ${number}`, url: `https://github.com/acme/api/pull/${number}`, state: 'MERGED', isDraft: false, createdAt: '2026-12-05T00:00:00Z', updatedAt: '2026-12-06T00:00:00Z',
  mergedAt: '2026-12-06T00:00:00Z', additions: 5, deletions: 1, changedFiles: 1, reviewDecision: null, author: { login: 'ana', __typename: 'User' }, reviews: { nodes: [] },
  commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] }, ...extra,
});

function fakeClient({ runs = [], parts = {}, alerts = [], failing = [] } = {}) {
  const client = {
    reads: 0,
    runsSince: async () => { client.reads += 1; if (failing.includes('runs')) fail('GITHUB_ERROR'); if (failing.includes('runsOnce') && client.reads === 1) fail('GITHUB_UNREACHABLE'); return { workflow_runs: runs }; },
    codeAlerts: async () => (typeof alerts === 'string' ? fail(alerts) : alerts),
    finishedPulls: async () => {
      if (failing.includes('finishedPullRequests')) fail('GITHUB_ERROR', 'The GitHub CLI failed');
      return { nodes: parts.finishedPullRequests?.pullRequests?.nodes || [], pageInfo: { hasNextPage: false } };
    },
    repositoryPart: async (_repository, part) => {
      if (failing.includes(part)) fail('GITHUB_ERROR', 'The GitHub CLI failed');
      return { openPullRequests: { pullRequests: { totalCount: 0, nodes: [] } }, finishedPullRequests: { pullRequests: { nodes: [] } }, deployments: { deployments: { nodes: [] } }, coverage: { defaultBranchRef: null }, ...parts }[part];
    },
  };
  return client;
}
const read = (client, options = {}) => createGithubDelivery({ client, now: () => NOW })('app', { enabled: true, repositories: ['acme/api'], days: 30, ...options });

test('deploys come from GitHub deployments, without previews, and count failures', async () => {
  const result = await read(fakeClient({
    runs: [run(5, 'success', { name: 'Deploy' })],
    parts: { deployments: { deployments: { nodes: [
      deployment('production', 'FAILURE', '2026-12-06T10:00:00Z'), deployment('production', 'INACTIVE', '2026-12-05T10:00:00Z'),
      deployment('Preview', 'SUCCESS', '2026-12-05T09:00:00Z'), deployment('production', 'SUCCESS', '2026-10-01T10:00:00Z'),
    ] } } },
  }));
  assert.equal(result.summary.deploys, 1);
  assert.equal(result.summary.failedDeploys, 1);
  assert.equal(result.summary.deployFailurePercent, 50);
  assert.equal(result.summary.leadTimeHours, 2);
  assert.deepEqual(result.environments.map(item => [item.name, item.source, item.latest.state, item.deploys]), [['production', 'deployment', 'failure', 2]]);
  assert.equal(result.environments[0].latest.url, 'https://github.com/acme/api/commit/b', 'only links to GitHub');
});

test('without deployments, deploy-named workflows stand in and say so; never when deployments could not be read', async () => {
  const runs = [run(6, 'success', { name: 'Deploy' }), run(5, 'success', { name: 'Deploy', event: 'pull_request' }), run(4, 'success')];
  const result = await read(fakeClient({ runs }));
  assert.equal(result.summary.deploys, 1);
  assert.equal(result.environments[0].source, 'workflow');
  const broken = await read(fakeClient({ runs, failing: ['deployments'] }));
  assert.equal(broken.summary.deploys, null);
  assert.deepEqual(broken.withoutDeploys, []);
  assert.equal(broken.errors[0].section, 'deploys');
  assert.equal(broken.summary.workflowRuns, 3, 'the other parts are still shown');
});

test('workflows: success rate, duration, order of the recent runs and Dependabot as one', async () => {
  const path = 'dynamic/dependabot/dependabot-updates';
  const result = await read(fakeClient({ runs: [run(6, null), run(5, 'failure'), run(4, 'success'), run(3, 'cancelled'), run(2, 'success', { name: 'npm - Update #1', path }), run(1, 'success', { name: 'npm - Update #2', path })] }));
  const [ci, dependabot] = result.workflows;
  assert.deepEqual([ci.runs, ci.successPercent, ci.medianMinutes, ci.last.state], [4, 50, 10, 'running']);
  assert.deepEqual(ci.recent.map(item => item.number), [3, 4, 5, 6]);
  assert.deepEqual([dependabot.name, dependabot.runs], ['Dependabot updates', 2]);
});

test('pull requests: a review is by another person, and people are counted once per pull request', async () => {
  const result = await read(fakeClient({ parts: {
    openPullRequests: { pullRequests: { totalCount: 120, nodes: [pull(3, { state: 'OPEN', mergedAt: null, author: { login: 'dependabot', __typename: 'Bot' } })] } },
    finishedPullRequests: { pullRequests: { nodes: [
      pull(1, { reviews: { nodes: [review('ana', 'COMMENTED', '2026-12-05T01:00:00Z'), review('scan', 'COMMENTED', '2026-12-05T01:00:00Z', 'Bot'), review('bob', 'COMMENTED', '2026-12-05T04:00:00Z'), review('bob', 'APPROVED', '2026-12-05T05:00:00Z')] } }),
      pull(2, { reviews: { nodes: [review('ana', 'COMMENTED', '2026-12-05T01:00:00Z')] } }),
    ] } },
  } }));
  assert.equal(result.summary.openPullRequests, 120);
  assert.equal(result.summary.mergedPullRequests, 2);
  assert.equal(result.summary.reviewedPercent, 50);
  assert.equal(result.summary.firstReviewHours, 4);
  assert.equal(result.summary.mergeHours, 24);
  const reviewed = result.pullRequests.merged.find(item => item.number === 1);
  assert.deepEqual([reviewed.reviewers, reviewed.approvals, reviewed.checks], [['bob'], 1, 'success']);
  const people = Object.fromEntries(result.people.map(item => [item.login, item]));
  assert.deepEqual([people.ana.opened, people.ana.merged, people.ana.reviewed], [2, 2, 0]);
  assert.equal(people.bob.reviewed, 1);
  assert.equal(people.dependabot.bot, true);
});

test('coverage is the total published on the default branch, or missing', async () => {
  assert.equal(coveragePercent('85.2% (+0.1%) compared to abc'), 85.2);
  assert.equal(coveragePercent('Coverage increased (+0.1%) to 85.2%'), 85.2);
  assert.equal(coveragePercent('No report'), null);
  const commit = contexts => ({ oid: 'c'.repeat(40), committedDate: '2026-12-10T00:00:00Z', statusCheckRollup: { contexts: { nodes: contexts } } });
  const branch = history => ({ coverage: { defaultBranchRef: { name: 'main', target: { history: { nodes: history } } } } });
  const found = await read(fakeClient({ parts: branch([commit([{ name: 'tests', title: '100% passed' }]), commit([{ context: 'codecov/patch', description: '12%' }, { context: 'codecov/project', description: '81.5% (-1%)', targetUrl: 'https://codecov.io/x' }])]) }));
  assert.deepEqual([found.coverage[0].percent, found.coverage[0].source, found.coverage[0].url], [81.5, 'codecov/project', 'https://codecov.io/x']);
  assert.equal((await read(fakeClient())).coverage[0].percent, null);
});

test('code scanning: severities, not enabled and unreadable are different answers', async () => {
  const alerts = [{ rule: { security_severity_level: 'high' } }, { rule: {} }];
  assert.deepEqual((await read(fakeClient({ alerts }))).scanning[0].counts, { critical: 0, high: 1, medium: 0, low: 0, other: 1 });
  assert.equal((await read(fakeClient({ alerts: 'GITHUB_NOT_ENABLED' }))).scanning[0].state, 'not_enabled');
  assert.equal((await read(fakeClient({ alerts: 'GITHUB_FORBIDDEN' }))).scanning[0].state, 'unavailable');
});

test('reads once for concurrent and repeated requests, retries a total failure and checks its input', async () => {
  const client = fakeClient();
  const delivery = createGithubDelivery({ client, now: () => NOW });
  const options = { enabled: true, repositories: ['acme/api', 'acme/web'], days: 30 };
  await Promise.all([delivery('app', options), delivery('app', options)]);
  await delivery('app', { ...options, repository: 'acme/web' });
  assert.equal(client.reads, 2, 'one read per repository');
  await delivery('app', { ...options, refresh: true });
  assert.equal(client.reads, 4);
  await assert.rejects(delivery('app', { ...options, days: 90 }), { code: 'INVALID_WINDOW' });
  await assert.rejects(delivery('app', { ...options, repository: 'acme/other' }), { code: 'REPOSITORY_NOT_SYNCED' });
  assert.equal((await delivery('off', { enabled: false, repositories: ['acme/api'] })).summary, undefined);
  assert.equal(client.reads, 4, 'nothing is read while the sync is off');

  const broken = fakeClient({ failing: ['runs', 'openPullRequests', 'finishedPullRequests', 'deployments', 'coverage'] });
  const retry = createGithubDelivery({ client: broken, now: () => NOW });
  const failed = await retry('app', { enabled: true, repositories: ['acme/api'] });
  assert.deepEqual([failed.summary.deploys, failed.summary.workflowRuns, failed.summary.openPullRequests, failed.errors.length], [null, null, null, 5]);
  await retry('app', { enabled: true, repositories: ['acme/api'] });
  assert.equal(broken.reads, 4, 'each read tries twice');

  const slow = fakeClient({ runs: [run(1, 'success')], failing: ['runsOnce'] });
  const recovered = await createGithubDelivery({ client: slow, now: () => NOW })('app', { enabled: true, repositories: ['acme/api'], days: 30 });
  assert.deepEqual([recovered.summary.workflowRuns, recovered.errors.length], [1, 0]);
});

test('one week unless asked for more, up to 30 days', async () => {
  const client = fakeClient({ runs: [run(9, 'success'), run(2, 'success')] });
  const delivery = createGithubDelivery({ client, now: () => NOW });
  const week = await delivery('app', { enabled: true, repositories: ['acme/api'] });
  assert.deepEqual([week.days, week.summary.workflowRuns], [7, 1]);
  assert.equal((await delivery('app', { enabled: true, repositories: ['acme/api'], days: 14 })).summary.workflowRuns, 2);
});

test('keeps the history: later reads cover a week and what GitHub no longer returns stays', async () => {
  const { createGithubHistory } = require('./githubHistory');
  const history = createGithubHistory();
  let now = NOW;
  const dates = [];
  let runs = [run(2, 'success', { id: 2 }), run(9, 'failure', { id: 9 })];
  const client = fakeClient();
  client.runsSince = async (_repository, date) => { dates.push(date); return { workflow_runs: runs }; };
  let merged = [pull(1, { mergedAt: '2026-12-03T00:00:00Z', updatedAt: '2026-12-03T00:00:00Z' })];
  client.finishedPulls = async () => ({ nodes: merged, pageInfo: { hasNextPage: false } });
  const delivery = days => createGithubDelivery({ client, history, now: () => now })('app', { enabled: true, repositories: ['acme/api'], days });

  await delivery(30);
  assert.equal(dates.at(-1), '>=2026-11-11T12:00:00Z', 'the first read covers the whole period');
  runs = [run(9, 'success', { id: 9 })];
  merged = [];
  now += DAY_MS;
  const later = await delivery(30);
  assert.equal(dates.at(-1), '>=2026-12-05T12:00:00Z', 'then only the last week');
  assert.deepEqual(later.workflows[0].recent.map(item => [item.number, item.state]), [[2, 'success'], [9, 'success']], 'a run read again is updated');
  assert.equal(later.summary.mergedPullRequests, 1, 'merged pull requests stay in the history');
  assert.equal((await delivery(7)).summary.workflowRuns, 1);

  now += 20 * DAY_MS;
  await delivery(30);
  assert.equal(dates.at(-1), '>=2026-12-12T11:00:00Z', 'after a gap it reads since the last read');
  history.close();
});

test('a period with more runs than one read takes fills in the older part on the next read', async () => {
  const { createGithubHistory } = require('./githubHistory');
  const history = createGithubHistory();
  const asked = [];
  const page = (from, count) => Array.from({ length: count }, (_, index) => run(1, 'success', {
    id: from + index, run_number: from + index, run_started_at: new Date(NOW - (from + index) * 3600000).toISOString(),
    updated_at: new Date(NOW - (from + index) * 3600000).toISOString(),
  }));
  const client = fakeClient();
  client.runsSince = async (_repository, created, number) => {
    asked.push([created, number]);
    if (created.includes('..')) return { workflow_runs: number === 1 ? page(300, 40) : [] };
    // 340 runs, one an hour: those since the date, newest first, 100 a page.
    const since = Date.parse(created.slice(2));
    const all = page(0, 340).filter(item => Date.parse(item.run_started_at) >= since);
    return { workflow_runs: all.slice((number - 1) * 100, number * 100) };
  };
  const delivery = () => createGithubDelivery({ client, history, now: () => NOW })('app', { enabled: true, repositories: ['acme/api'], days: 30, refresh: true });
  const first = await delivery();
  assert.equal(first.truncated[0].section, 'workflows');
  assert.equal(history.reads('acme/api', 'runs').since, NOW - 299 * 3600000, 'complete from the oldest run read');
  asked.length = 0;
  const second = await delivery();
  assert.equal(asked[0][0], '>=2026-12-04T12:00:00Z');
  assert.equal(asked.at(-1)[0], `2026-11-11T12:00:00Z..${new Date(NOW - 299 * 3600000).toISOString().replace('.000', '')}`);
  assert.deepEqual(second.truncated, []);
  assert.equal(second.summary.workflowRuns, 340);
  assert.equal(history.reads('acme/api', 'runs').since, NOW - 30 * 24 * 3600000);
  history.close();
});

test('finished pull requests: a week at a time, with the older part of the period filled in like the runs', async () => {
  const { createGithubHistory } = require('./githubHistory');
  const history = createGithubHistory();
  const asked = [];
  // 400 merged pull requests, one every 2 hours (360 in 30 days), newest first.
  const all = Array.from({ length: 400 }, (_, index) => {
    const at = new Date(NOW - (index + 1) * 2 * 3600000).toISOString();
    return pull(index + 1, { createdAt: at, mergedAt: at, updatedAt: at });
  });
  const client = fakeClient();
  client.finishedPulls = async (_repository, updated, after) => {
    asked.push([updated, after]);
    const [from, to] = updated.startsWith('>=') ? [Date.parse(updated.slice(2)), Infinity] : updated.split('..').map(Date.parse);
    const matching = all.filter(item => Date.parse(item.updatedAt) >= from && Date.parse(item.updatedAt) <= to);
    // Pages of 50: one read takes 300 at most.
    const start = after ? Number(after) : 0;
    return { nodes: matching.slice(start, start + 50), pageInfo: { hasNextPage: start + 50 < matching.length, endCursor: String(start + 50) } };
  };
  const delivery = () => createGithubDelivery({ client, history, now: () => NOW })('app', { enabled: true, repositories: ['acme/api'], days: 30, refresh: true });

  const first = await delivery();
  assert.deepEqual(first.truncated.map(item => item.section), ['pullRequests']);
  assert.equal(first.summary.mergedPullRequests, 300, 'the first read takes what fits');
  assert.deepEqual(asked.map(item => item[1]), [null, '50', '100', '150', '200', '250'], 'it follows the pages');
  asked.length = 0;
  const second = await delivery();
  assert.equal(asked[0][0], '>=2026-12-04T12:00:00Z', 'then the last week');
  assert.match(asked.at(-1)[0], /^2026-11-11T12:00:00Z\.\./, 'and the part of the period still missing');
  assert.deepEqual(second.truncated, []);
  assert.equal(second.summary.mergedPullRequests, 360);
  assert.equal(history.reads('acme/api', 'pulls').since, NOW - 30 * DAY_MS);
  asked.length = 0;
  await delivery();
  assert.deepEqual([...new Set(asked.map(item => item[0]))], ['>=2026-12-04T12:00:00Z'], 'once complete, only the last week (in two pages)');
  history.close();
});

test('a zero is unknown when a repository could not be read', async () => {
  const client = fakeClient();
  const base = client.finishedPulls;
  client.finishedPulls = async (repository, ...rest) => (repository === 'acme/web' ? fail('GITHUB_FORBIDDEN') : base(repository, ...rest));
  const result = await createGithubDelivery({ client, now: () => NOW })('app', { enabled: true, repositories: ['acme/api', 'acme/web'] });
  assert.equal(result.summary.mergedPullRequests, null);
  assert.equal(result.summary.openPullRequests, 0, 'open pull requests were read in both');
});

test('the client only sends queries', async () => {
  const seen = [];
  const client = createGithubClient({ exec: async args => {
    seen.push(args);
    return '{"data":{"repository":{"deployments":{"nodes":[]}}}}';
  } });
  assert.deepEqual(await client.repositoryPart('acme/api', 'deployments'), { deployments: { nodes: [] } });
  assert.equal(seen.length, 1);
  assert.ok(seen[0].includes('owner=acme') && seen[0].includes('name=api'));
  assert.match(seen[0].find(arg => arg.startsWith('query=')), /^query=query\(/);
  const scanning = createGithubClient({ exec: async () => { throw Object.assign(new Error('x'), { stderr: 'gh: Code scanning is not enabled for this repository. (HTTP 403)' }); } });
  await assert.rejects(scanning.codeAlerts('acme/api'), { code: 'GITHUB_NOT_ENABLED' });
});
