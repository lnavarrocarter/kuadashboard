'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createAgentPlanGuard } = require('./agentPlanGuard');
const { PLANS } = require('./plans');

function run(guard, { actor, url = '/api/kua-apps/applications', method = 'GET' }) {
  const res = { statusCode: 200, body: null, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; return this; } };
  let passed = false;
  guard({ method, originalUrl: url, headers: actor ? { 'x-kua-actor': actor } : {} }, res, () => { passed = true; });
  return { passed, res };
}

test('agents need Pro or Team; the UI is never affected', () => {
  const free = createAgentPlanGuard({ plan: () => PLANS.free });
  const refused = run(free, { actor: 'mcp' });
  assert.equal(refused.passed, false);
  assert.equal(refused.res.statusCode, 403);
  assert.deepEqual([refused.res.body.code, refused.res.body.required, refused.res.body.feature], ['PLAN_REQUIRED', 'pro', 'agents']);
  assert.equal(run(free, {}).passed, true, 'requests from the UI pass');
  assert.equal(run(free, { actor: 'mcp', url: '/api/health' }).passed, true, 'discovery stays open');
  assert.equal(run(createAgentPlanGuard({ plan: () => PLANS.pro }), { actor: 'mcp' }).passed, true);
});

test('agents turned off on this computer are refused, discovery stays open', () => {
  const { createAgentAccess } = require('./kua/agentAccess');
  const agentAccess = createAgentAccess({ dataDir: null });
  const guard = createAgentPlanGuard({ plan: () => PLANS.pro, agentAccess });
  assert.equal(run(guard, { actor: 'mcp' }).passed, true);
  assert.ok(agentAccess.get().lastRequestAt, 'the last agent request is recorded');

  agentAccess.set({ enabled: false });
  const refused = run(guard, { actor: 'mcp' });
  assert.equal(refused.passed, false);
  assert.equal(refused.res.statusCode, 403);
  assert.equal(refused.res.body.code, 'AGENTS_DISABLED');
  assert.equal(run(guard, { actor: 'mcp', url: '/api/health' }).passed, true, 'discovery stays open');
  assert.equal(run(guard, {}).passed, true, 'requests from the UI pass');
});

test('proposing a MySQL change is an agent request with or without the header (#534)', () => {
  const { createAgentAccess } = require('./kua/agentAccess');
  const agentAccess = createAgentAccess({ dataDir: null });
  agentAccess.set({ enabled: false });
  const guard = createAgentPlanGuard({ plan: () => PLANS.pro, agentAccess });
  assert.equal(run(guard, { method: 'POST', url: '/api/cloud/mysql/changes' }).res.body?.code, 'AGENTS_DISABLED');
  assert.equal(run(createAgentPlanGuard({ plan: () => PLANS.free }), { method: 'POST', url: '/api/cloud/mysql/changes' }).res.body?.code, 'PLAN_REQUIRED');
  assert.equal(run(guard, { url: '/api/cloud/mysql/changes' }).passed, true, 'the UI reads the requests');
});

test('Free keeps the database agent at level 1: structure and health, never rows or changes (#558)', () => {
  const free = createAgentPlanGuard({ plan: () => PLANS.free });
  for (const url of ['/api/cloud/mysql/connections', '/api/cloud/mysql/overview?refresh=1', '/api/cloud/mysql/schemas/shop', '/api/cloud/mysql/health', '/api/cloud/mysql/advisor?hours=24', '/api/cloud/mysql/workload']) {
    assert.equal(run(free, { actor: 'mcp', url }).passed, true, url);
  }
  for (const [method, url] of [['POST', '/api/cloud/mysql/query'], ['POST', '/api/cloud/mysql/explain'], ['POST', '/api/cloud/mysql/changes'], ['GET', '/api/cloud/mysql/changes/abc'], ['POST', '/api/cloud/mysql/workload/sample'], ['GET', '/api/cloud/mysql/schemas/shop/extra']]) {
    const refused = run(free, { actor: 'mcp', method, url });
    assert.equal(refused.passed, false, `${method} ${url}`);
    assert.equal(refused.res.body.code, 'PLAN_REQUIRED');
    assert.match(refused.res.body.error, /structure and health only \(level 1\)/);
  }
  // Other providers stay in Pro and Team, with the general message.
  assert.match(run(free, { actor: 'mcp', url: '/api/cloud/aws/advisor' }).res.body.error, /part of the Pro and Team plans/);
  // Pro is unchanged.
  assert.equal(run(createAgentPlanGuard({ plan: () => PLANS.pro }), { actor: 'mcp', method: 'POST', url: '/api/cloud/mysql/query' }).passed, true);
});
