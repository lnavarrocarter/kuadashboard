'use strict';
/**
 * lib/agentPlanGuard.js
 * AI agents use KUA through MCP (lib/mcp/kuaMcp.mjs), which marks every request
 * with X-KUA-Actor: mcp. That use is part of the Pro and Team plans (lib/plans.js
 * `agents`): on Free the request is refused with PLAN_REQUIRED, which the MCP
 * server turns into a message for the user. The user can also turn agents off
 * on this computer (lib/kua/agentAccess.js): then every agent request is refused
 * with AGENTS_DISABLED. The UI itself is never affected.
 *
 * Databases (#558): Free keeps the database agent's level 1, structure and health, never values:
 * the connections, their structure, health, advisor and recorded workload. Reading rows, EXPLAIN
 * and requesting changes (levels 2 and 3) stay in Pro and Team. Each connection's own level still
 * applies on every plan.
 */

const { getPlan } = require('./plans');

// Discovery stays open so the MCP server can find KUA and report the plan.
const OPEN_PATHS = new Set(['/api/health', '/api/system/plan']);
// Requests only agents make, with or without the header: the KUA UI never proposes a MySQL change.
const AGENT_ONLY = [['POST', '/api/cloud/mysql/changes'], ['POST', '/api/cloud/docker/actions']];
// Level 1 of the database agent, open on Free: GET only.
const FREE_DATABASE_READS = [/^\/api\/cloud\/mysql\/(?:connections|overview|health|advisor|workload|keys)$/, /^\/api\/cloud\/mysql\/schemas\/[^/]+$/];
const DATABASE_PATH = /^\/api\/cloud\/mysql(?:\/|$)/;

/** True when the request is a level-1 database read that Free allows to agents. */
const freeDatabaseRead = (method, pathname) => method === 'GET' && FREE_DATABASE_READS.some(pattern => pattern.test(pathname));

function createAgentPlanGuard({ plan = getPlan, agentAccess = null } = {}) {
  return function agentPlanGuard(req, res, next) {
    const pathname = new URL(req.originalUrl, 'http://localhost').pathname;
    const marked = String(req.get?.('X-KUA-Actor') || req.headers?.['x-kua-actor'] || '').toLowerCase() === 'mcp';
    if (!marked && !AGENT_ONLY.some(([method, path]) => req.method === method && pathname === path)) return next();
    agentAccess?.recordRequest();
    if (OPEN_PATHS.has(pathname)) return next();
    if (agentAccess && !agentAccess.enabled()) {
      return res.status(403).json({
        error: 'AI agent access (MCP) is turned off in KUA on this computer',
        code: 'AGENTS_DISABLED',
      });
    }
    if (plan().features.agents) return next();
    if (freeDatabaseRead(req.method, pathname)) {
      req.agentLevelLimit = 1;
      return next();
    }
    if (DATABASE_PATH.test(pathname)) {
      return res.status(403).json({
        error: 'On the Free plan, AI agents see database structure and health only (level 1). Reading rows, EXPLAIN and requesting changes (levels 2 and 3) are part of the Pro and Team plans',
        code: 'PLAN_REQUIRED',
        required: 'pro',
        feature: 'agents',
      });
    }
    return res.status(403).json({
      error: 'Using KUA from an AI agent (MCP) is part of the Pro and Team plans',
      code: 'PLAN_REQUIRED',
      required: 'pro',
      feature: 'agents',
    });
  };
}

module.exports = { createAgentPlanGuard, freeDatabaseRead };
