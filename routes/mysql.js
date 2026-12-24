'use strict';
/**
 * routes/mysql.js
 * /api/cloud/mysql: MySQL / MariaDB structure and health, read-only (#531). Mounted behind the
 * MySQL plugin guard (server.js), so while the plugin is off every route answers PLUGIN_DISABLED.
 *
 *   GET /test                 X-Profile-Id → server version and engine, and the agent policy
 *   GET /overview             schemas and tables with sizes, 30 s cache, ?refresh=1 reads again
 *   GET /schemas/:schema      columns, indexes and foreign keys of one schema, 30 s cache
 *   GET /health               status, processes, lock waits and slowest digests, 10 s cache
 *   GET /connections          MySQL connections with their agent policy, without connecting
 *   POST /explain {sql}       the plan of a SELECT (EXPLAIN)
 *   POST /query {sql, limit}  one read statement with a row and byte limit and masked columns
 *   POST /changes {sql, reason}   preview a write an agent proposes (level 3) and store it as a plan
 *   GET /changes, /changes/:id    the plans, newest first (?status=pending)
 *   POST /changes/:id/reject      close a pending plan without running it
 *   POST /changes/:id/revert      propose the undo of an applied UPDATE/DELETE (desktop app only, #539)
 *
 * There is no route that applies a change: a person approves it in the KUA desktop app, which
 * asks the server through its IPC channel (server.js), out of reach of anything that speaks HTTP.
 *
 * Requests from an AI agent (X-KUA-Actor: mcp, lib/mcp/kuaMcp.mjs) need level 1 of the connection
 * for structure and health (lib/mysql/policy.js); people in the KUA interface read those at any
 * level. /explain and /query need level 2 from every caller, whatever its headers, and each call
 * and refusal goes to the audit log with the statement but never the values.
 *
 * Profile keys (Env Manager, provider "mysql"): MYSQL_HOST, MYSQL_PORT, MYSQL_USER,
 * MYSQL_PASSWORD, MYSQL_TLS ("verify" by default, "verify-ca" or "off"), MYSQL_CA_PEM, MYSQL_AI_LEVEL (0-3)
 * MYSQL_ENVIRONMENT, MYSQL_AGENT_SCHEMAS (schemas agents may read rows from, comma-separated) and
 * MYSQL_MASK_COLUMNS (more column-name fragments to mask), MYSQL_WRITE_USER and MYSQL_WRITE_PASSWORD
 * (the user approved changes run with) and MYSQL_ALLOW_DDL (DDL on a production connection). The password never leaves this module:
 * not in answers, logs or errors. Only /query reads the rows of a user table.
 */

const { desktopGate } = require('../lib/desktopGate');
const express = require('express');
const { getStore } = require('../lib/credentialStore');
const { createMysqlClient } = require('../lib/mysql/client');
const { connectionPolicy, requireLevel } = require('../lib/mysql/policy');
const { agentSchemas, lexerSafeSqlMode, maskFragments, parseReadStatement, shapeResult } = require('../lib/mysql/readQuery');
const { readHealth, readOverview, readSchema } = require('../lib/mysql/structure');
const { safeError } = require('../lib/mysql/safeError');
const { evaluateAdvisor, readAdvisorFacts } = require('../lib/mysql/advisor');
const { summarizeWorkload } = require('../lib/mysql/workload');
const { transportFromKeys } = require('../lib/databases/transport');
const { createPostgresClient } = require('../lib/postgres/client');
const postgresReads = require('../lib/postgres/structure');
const { readRows, tableFromSchema } = require('../lib/databases/rows');

// The engine of a connection (#546): MySQL and MariaDB share one client; PostgreSQL has its own.
const engineOf = keys => (String(keys.DB_ENGINE || '').toLowerCase() === 'postgres' ? 'postgres' : 'mysql');
const createDatabaseClient = (profile, options) => (profile.engine === 'postgres' ? createPostgresClient(profile, options) : createMysqlClient(profile, options));

/** What PostgreSQL does not do yet in KUA: reading rows, EXPLAIN, changes and the advisor (#546). */
function requireMysqlFamily(profile, what) {
  if (profile.engine === 'postgres') throw Object.assign(new Error(`${what} is not available for PostgreSQL connections yet (#546)`), { kind: 'unsupported_engine' });
}

const ADVISOR_CACHE_MS = 60 * 1000;
const MAX_WINDOW_HOURS = 30 * 24;

const STRUCTURE_CACHE_MS = 30 * 1000;
const HEALTH_CACHE_MS = 10 * 1000;
const STATUS_BY_KIND = {
  invalid_profile: 400, invalid_schema: 400, not_found: 404, invalid_credentials: 401, forbidden: 403,
  unsupported_engine: 400, invalid_request: 400,
  // The tunnel or proxy in front of the server (#545).
  ssh_auth: 401, proxy_auth: 401, host_key_unknown: 409, host_key_changed: 502, ssh_failed: 502, proxy_failed: 502,
  policy: 403, schema_not_allowed: 403, invalid_query: 400, no_writer: 409, busy: 429, tls: 502, unreachable: 502, timeout: 504, failed: 502,
};

async function resolveMysqlProfile(profileId, store = getStore()) {
  if (!profileId) throw Object.assign(new Error('X-Profile-Id header is required'), { kind: 'invalid_profile' });
  const keys = await store.getRawKeys(profileId);
  if (!keys) throw Object.assign(new Error('Credential profile not found'), { kind: 'not_found' });
  return profileFromKeys(keys);
}

/** A connection from its keys, stored or typed in the connect dialog and not yet saved (#544). */
function profileFromKeys(keys) {
  if ((!keys.MYSQL_HOST && !keys.MYSQL_SOCKET) || !keys.MYSQL_USER) {
    throw Object.assign(new Error('The profile needs MYSQL_HOST (or MYSQL_SOCKET) and MYSQL_USER'), { kind: 'invalid_profile' });
  }
  const tls = String(keys.MYSQL_TLS || 'verify').toLowerCase();
  if (!['verify', 'verify-ca', 'off'].includes(tls)) throw Object.assign(new Error('MYSQL_TLS must be "verify", "verify-ca" or "off"'), { kind: 'invalid_profile' });
  return {
    engine: engineOf(keys),
    host: keys.MYSQL_HOST || 'localhost',
    socket: keys.MYSQL_SOCKET || null,
    // An SSH tunnel or a proxy in front of the server (#545); null connects directly.
    transport: transportFromKeys(keys),
    database: keys.MYSQL_DATABASE || null,
    port: keys.MYSQL_PORT ? Number(keys.MYSQL_PORT) : undefined,
    user: keys.MYSQL_USER,
    password: keys.MYSQL_PASSWORD || '',
    tls,
    ca: keys.MYSQL_CA_PEM || null,
    policy: connectionPolicy(keys),
    agentSchemas: agentSchemas(keys.MYSQL_AGENT_SCHEMAS),
    maskColumns: maskFragments(keys.MYSQL_MASK_COLUMNS),
    // The write user runs only changes a person approved in KUA (#534); it is never used to read.
    writer: keys.MYSQL_WRITE_USER ? { user: keys.MYSQL_WRITE_USER, password: keys.MYSQL_WRITE_PASSWORD || '' } : null,
    allowDdl: ['1', 'true', 'yes'].includes(String(keys.MYSQL_ALLOW_DDL || '').toLowerCase()),
    // The person chooses to record the workload of a connection (#541); it is sampled while KUA runs.
    workload: ['1', 'true', 'yes', 'on'].includes(String(keys.MYSQL_WORKLOAD || '').toLowerCase()),
  };
}

/** The MySQL connections that record their workload (lib/mysql/workloadSampler.js). */
async function listWorkloadTargets(store = getStore()) {
  const profiles = (await store.listProfiles()).filter(profile => profile.provider === 'mysql');
  const targets = [];
  for (const profile of profiles) {
    const keys = (await store.getRawKeys(profile.id)) || {};
    // Workload sampling reads MySQL counters; PostgreSQL has its own sampler to come (#546).
    if (engineOf(keys) === 'mysql' && ['1', 'true', 'yes', 'on'].includes(String(keys.MYSQL_WORKLOAD || '').toLowerCase()) && (keys.MYSQL_HOST || keys.MYSQL_SOCKET) && keys.MYSQL_USER) targets.push(profile.id);
  }
  return targets;
}

/** The MySQL profiles and their agent policy, read from the store: no server is contacted. */
async function listMysqlConnections(store = getStore()) {
  const profiles = (await store.listProfiles()).filter(profile => profile.provider === 'mysql');
  return Promise.all(profiles.map(async profile => {
    const keys = (await store.getRawKeys(profile.id)) || {};
    return { id: profile.id, name: profile.name, engine: engineOf(keys), policy: connectionPolicy(keys), ...(keys.MYSQL_AGENT_SCHEMAS ? { agentSchemas: agentSchemas(keys.MYSQL_AGENT_SCHEMAS) } : {}) };
  }));
}

const isAgent = req => String(req.get('X-KUA-Actor') || '').toLowerCase() === 'mcp';

// A MySQL message that can carry a value is answered with its code only (lib/mysql/safeError.js).
const readError = safeError;
// Only the user, in KUA, changes the level: an agent is told so instead of retrying.
const POLICY_HINT = 'The user can change it in KUA → MySQL → Overview; do not retry until they do';

// What the connect dialog shows to edit a connection (#544): every setting but the passwords.
const DIALOG_KEYS = ['DB_ENGINE', 'MYSQL_HOST', 'MYSQL_PORT', 'MYSQL_USER', 'MYSQL_SOCKET', 'MYSQL_DATABASE', 'MYSQL_TLS', 'MYSQL_CA_PEM', 'MYSQL_ENVIRONMENT',
  'MYSQL_AI_LEVEL', 'MYSQL_AGENT_SCHEMAS', 'MYSQL_MASK_COLUMNS', 'MYSQL_WRITE_USER', 'MYSQL_ALLOW_DDL', 'MYSQL_WORKLOAD',
  'DB_TRANSPORT', 'DB_SSH_HOST', 'DB_SSH_PORT', 'DB_SSH_USER', 'DB_SSH_HOST_KEY', 'DB_PROXY_HOST', 'DB_PROXY_PORT', 'DB_PROXY_USER'];
const DIALOG_SECRETS = ['MYSQL_PASSWORD', 'MYSQL_WRITE_PASSWORD', 'DB_SSH_PASSWORD', 'DB_SSH_PRIVATE_KEY', 'DB_SSH_PASSPHRASE', 'DB_PROXY_PASSWORD'];

function createMysqlRouter({
  readKeys = profileId => getStore().getRawKeys(profileId),
  resolveProfile = resolveMysqlProfile,
  listConnections = listMysqlConnections,
  audit = require('../lib/auditLog'),
  changes = null,
  createClient = createDatabaseClient,
  overview = readOverview,
  schema = readSchema,
  health = readHealth,
  postgres = { overview: postgresReads.readOverview, schema: postgresReads.readSchema, health: postgresReads.readHealth },
  advisorFacts = readAdvisorFacts,
  workload = null,
  now = () => Date.now(),
} = {}) {
  const router = express.Router();
  const cache = new Map();

  const fail = (res, error) => res.status(STATUS_BY_KIND[error.kind] || 500).json({
    error: error.kind === 'policy' ? `${error.message}. ${POLICY_HINT}` : (error.message || 'MySQL request failed'),
    ...(error.kind ? { code: error.kind } : {}),
    ...(error.needed !== undefined ? { needed: error.needed, level: error.level } : {}),
  });

  /** The profile, checked against the agent level when an agent asks. */
  async function profileFor(req, needed) {
    const profile = await resolveProfile(req.get('X-Profile-Id') || '');
    if (isAgent(req)) requireLevel(profile.policy, needed);
    return profile;
  }

  function record(req, action, details, level = 'info') {
    try {
      audit?.log({ category: 'mysql', action, resource: req.get('X-Profile-Id') || '', context: 'mysql', level, details });
    } catch { /* the audit log never breaks a read */ }
  }

  // One cached read per profile and key; ?refresh=1 reads again.
  const cached = (key, ttl, read) => async (req, res) => {
    const profileId = req.get('X-Profile-Id') || '';
    const cacheKey = `${profileId}\u0000${key(req)}`;
    try {
      // The profile is read on every request, so a changed agent level shows at once.
      const profile = await profileFor(req, 1);
      const hit = cache.get(cacheKey);
      if (hit && req.query.refresh !== '1' && now() - hit.at < ttl) return res.json({ ...hit.body, policy: profile.policy, cached: true });
      const body = { ...(await read(createClient(profile), req)), readAt: new Date(now()).toISOString() };
      cache.set(cacheKey, { at: now(), body });
      res.json({ ...body, policy: profile.policy });
    } catch (error) { fail(res, error); }
  };

  router.get('/test', async (req, res) => {
    try {
      const profile = await profileFor(req, 1);
      res.json({ ...(await createClient(profile).testConnection()), tls: profile.tls, policy: profile.policy });
    } catch (error) { fail(res, error); }
  });

  // ── Connect dialog (#544): only the person, never an agent ────────────────────
  const personOnly = (req, res) => {
    if (!isAgent(req)) return true;
    res.status(403).json({ error: 'Only the person configures connections in KUA', code: 'forbidden' });
    return false;
  };

  /** The settings of a stored connection without its passwords, to edit it. */
  router.get('/connection', async (req, res) => {
    if (!personOnly(req, res)) return;
    try {
      const keys = await readKeys(req.get('X-Profile-Id') || '');
      if (!keys) return res.status(404).json({ error: 'Credential profile not found', code: 'not_found' });
      const settings = Object.fromEntries(DIALOG_KEYS.filter(key => keys[key] !== undefined).map(key => [key, String(keys[key])]));
      res.json({ settings, stored: Object.fromEntries(DIALOG_SECRETS.map(key => [key, Boolean(keys[key])])) });
    } catch (error) { fail(res, error); }
  });

  /**
   * Tests the keys typed in the dialog without saving them. With profileId, a blank password keeps
   * the stored one. Answers the version, the latency, the user's grants and whether
   * performance_schema is on; nothing is written and no key reaches the audit log.
   */
  router.post('/test', async (req, res) => {
    if (!personOnly(req, res)) return;
    const typed = Object.fromEntries(Object.entries(req.body?.keys || {}).filter(([key, value]) => /^(MYSQL|DB)_[A-Z_]+$/.test(key) && typeof value === 'string'));
    try {
      let keys = typed;
      if (req.body?.profileId) {
        const stored = await readKeys(String(req.body.profileId));
        if (!stored) return res.status(404).json({ error: 'Credential profile not found', code: 'not_found' });
        keys = { ...stored, ...Object.fromEntries(Object.entries(typed).filter(([key, value]) => !(DIALOG_SECRETS.includes(key) && value === ''))) };
      }
      const profile = profileFromKeys(keys);
      const started = now();
      const result = await createClient(profile).session(async (query, server) => {
        const latencyMs = now() - started;
        if (server.engine === 'postgres') {
          // A PostgreSQL user's "grants": the roles it belongs to (pg_monitor shows others' activity).
          const roles = (await query("SELECT rolname FROM pg_roles WHERE pg_has_role(current_user, oid, 'member') ORDER BY rolname").catch(() => [])).map(row => row.rolname);
          const [{ statements = null } = {}] = await query("SELECT EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements') AS statements").catch(() => [{}]);
          return { version: server.version, engine: server.engine, latencyMs, grants: roles.map(role => `member of ${role}`), statements, performanceSchema: null };
        }
        const grants = (await query('SHOW GRANTS').catch(() => [])).map(row => String(Object.values(row)[0] || ''));
        const [{ ps = null } = {}] = await query('SELECT @@performance_schema AS ps').catch(() => [{}]);
        return { version: server.version, engine: server.engine, latencyMs, grants, performanceSchema: ps === null ? null : Number(ps) === 1 };
      });
      let writer = null;
      if (profile.writer?.user) {
        writer = await createClient(profile).writeSession(async (query, server) => ({ ok: true, version: server.version }))
          .catch(error => ({ ok: false, error: error.message, code: error.kind || 'failed' }));
      }
      res.json({ ok: true, ...result, tls: profile.tls, transport: profile.transport?.kind || 'direct', writer });
    } catch (error) {
      // hop says which part failed (ssh, proxy or the database); an unknown SSH host key comes with
      // its fingerprint so the person can compare it and pin it.
      res.status(200).json({
        ok: false, error: error.message || 'Connection failed', code: error.kind || 'failed', hop: error.hop || 'database',
        ...(error.fingerprint ? { fingerprint: error.fingerprint } : {}),
      });
    }
  });

  router.get('/connections', async (_req, res) => {
    try { res.json({ connections: await listConnections() }); } catch (error) { fail(res, error); }
  });

  // Reads of rows and plans run with an sql_mode the statement checker reads the same way as the
  // server, and only after the schema qualifiers of the statement pass the connection's list.
  async function safeSession(profile, parsed, fn) {
    return createClient(profile).session(async (query, server) => {
      const [{ mode = '' } = {}] = await query('SELECT @@SESSION.sql_mode AS mode');
      await query('SET SESSION sql_mode = ?', [lexerSafeSqlMode(mode)]);
      if (profile.agentSchemas && parsed.schemas.length) {
        // No schema is selected, so every table is written with its schema: a qualifier that
        // names a visible schema outside the list means the statement reads it.
        const visible = (await query('SELECT SCHEMA_NAME AS name FROM information_schema.SCHEMATA')).map(row => String(row.name).toLowerCase());
        const outside = parsed.schemas.filter(name => visible.includes(name) && !profile.agentSchemas.includes(name));
        if (outside.length) {
          throw Object.assign(new Error(`The query reads schema ${outside.join(', ')}, outside the schemas this connection lets agents read (${profile.agentSchemas.join(', ')})`), { kind: 'schema_not_allowed' });
        }
      }
      return fn(query, server);
    });
  }

  /**
   * /explain and /query hold every caller to the connection's level, whatever headers it sends:
   * the UI does not use them, and an agent with a shell could call the API without the MCP server.
   */
  const readRoute = (action, read) => async (req, res) => {
    const sql = req.body?.sql;
    const statement = String(sql ?? '').slice(0, 2000);
    let profile;
    try {
      profile = await resolveProfile(req.get('X-Profile-Id') || '');
      requireMysqlFamily(profile, 'Reading rows and EXPLAIN');
      requireLevel(profile.policy, 2);
      const { answer, details } = await read(profile, req);
      record(req, action, { sql: statement, ...details });
      res.json({ ...answer, policy: profile.policy });
    } catch (error) {
      const safe = readError(error);
      record(req, 'MySQL query refused', { sql: statement, reason: safe.kind || 'failed', ...(safe.mysqlCode ? { mysqlCode: safe.mysqlCode } : {}), error: safe.message }, 'warning');
      fail(res, safe);
    }
  };

  router.post('/explain', readRoute('MySQL query explained', async (profile, req) => {
    const parsed = parseReadStatement(req.body?.sql, { mode: 'explain' });
    const answer = await safeSession(profile, parsed, async (query, server) => {
      // MariaDB has no FORMAT=TRADITIONAL.
      const prefix = server.engine === 'mariadb' ? 'EXPLAIN ' : 'EXPLAIN FORMAT=TRADITIONAL ';
      return { engine: server.engine, version: server.version, plan: await query(`${prefix}${parsed.sql}`, [], { dateStrings: true }) };
    });
    return { answer, details: { steps: answer.plan.length } };
  }));

  router.post('/query', readRoute('MySQL rows read', async (profile, req) => {
    const parsed = parseReadStatement(req.body?.sql, { mode: 'read', limit: req.body?.limit });
    const answer = await safeSession(profile, parsed, async (query, server) => {
      const result = await query(parsed.sql, [], {
        withFields: true, rowsAsArray: true, dateStrings: true, supportBigNumbers: true, bigNumberStrings: true,
      });
      return {
        engine: server.engine,
        statement: parsed.statement,
        limit: parsed.limit,
        ...shapeResult(result, { limit: parsed.limit, extraMask: profile.maskColumns, allowedSchemas: profile.agentSchemas }),
      };
    });
    return { answer, details: { statement: answer.statement, rows: answer.rowCount, truncated: answer.truncated, masked: answer.masked } };
  }));

  if (changes) {
    // The KUA UI never proposes changes: a request without the MCP header still comes from a
    // program using the KUA API, and is shown as one (lib/agentPlanGuard.js guards it as an agent).
    const requesterOf = req => (isAgent(req) ? 'mcp' : 'api');
    // An agent reads only the plans of connections that still allow it level 3.
    // An undo (revertOf) holds the table's real values and is the person's own: agents never see it.
    const agentMayRead = async plan => {
      if (plan.revertOf) return false;
      try { return (await resolveProfile(plan.profileId)).policy.level >= 3; } catch { return false; }
    };
    // Its statement is shown only to the desktop app (the browser build sees that it exists).
    const shown = (req, plan) => (plan.sealed && desktopGate.allows(req) ? changes.reveal(plan) : plan);
    router.post('/changes', async (req, res) => {
      try {
        requireMysqlFamily(await resolveProfile(req.get('X-Profile-Id') || ''), 'Requesting changes');
        res.json(await changes.preview({ profileId: req.get('X-Profile-Id') || '', sql: req.body?.sql, reason: req.body?.reason, actor: requesterOf(req) }));
      } catch (error) {
        const safe = readError(error);
        record(req, 'MySQL change refused', { sql: String(req.body?.sql ?? '').slice(0, 4000), reason: safe.kind || 'failed', error: safe.message }, 'warning');
        fail(res, safe);
      }
    });
    router.get('/changes', async (req, res) => {
      try {
        const profileId = req.get('X-Profile-Id');
        let plans = changes.list({ status: req.query.status || undefined }).filter(plan => !profileId || plan.profileId === profileId);
        if (isAgent(req)) {
          const allowed = await Promise.all(plans.map(agentMayRead));
          plans = plans.filter((_, index) => allowed[index]);
        }
        res.json({ changes: plans.map(plan => shown(req, plan)) });
      } catch (error) { fail(res, error); }
    });
    router.get('/changes/:id', async (req, res) => {
      try {
        const plan = changes.get(req.params.id);
        if (isAgent(req) && !(await agentMayRead(plan))) {
          if (plan.revertOf) throw Object.assign(new Error(`No MySQL change "${req.params.id}"`), { kind: 'not_found' });
          throw Object.assign(new Error(`This connection no longer lets agents request changes. ${POLICY_HINT}`), { kind: 'policy' });
        }
        res.json(shown(req, plan));
      } catch (error) { fail(res, error); }
    });
    // Rejecting is the person's decision too: from the KUA UI.
    router.post('/changes/:id/reject', (req, res) => {
      try {
        if (isAgent(req)) throw Object.assign(new Error('Only the user rejects a change, in KUA → MySQL → Requests'), { kind: 'policy' });
        res.json(changes.reject(req.params.id, { by: 'ui' }));
      } catch (error) { fail(res, error); }
    });
    // Undoing a change is the person's decision, in the desktop app: the undo carries the rows as
    // they were. It is a new plan, approved like any other.
    router.post('/changes/:id/revert', async (req, res) => {
      try {
        if (isAgent(req)) throw Object.assign(new Error('Only the user undoes a change, in KUA → MySQL → Requests'), { kind: 'policy' });
        if (!desktopGate.require(req, res, 'undo a MySQL change')) return;
        res.json(changes.reveal(await changes.revert(req.params.id)));
      } catch (error) { fail(res, readError(error)); }
    });
  }

  // Each engine reads its own catalogs into the same shapes.
  const readsOf = client => (client.engine === 'postgres' ? postgres : { overview, schema, health });
  router.get('/overview', cached(() => 'overview', STRUCTURE_CACHE_MS, client => readsOf(client).overview(client.session)));
  router.get('/schemas/:schema', cached(req => `schema:${req.params.schema}`, STRUCTURE_CACHE_MS, (client, req) => readsOf(client).schema(client.session, req.params.schema)));
  router.get('/health', cached(() => 'health', HEALTH_CACHE_MS, client => readsOf(client).health(client.session)));

  // ── Data viewer (#557): the rows of one table, for the person only ────────────
  // An agent with a shell could call the API without the MCP header, so rows are read only with
  // the desktop app's token; agents read rows through /query, held to the connection's level.
  router.post('/data/rows', async (req, res) => {
    if (!personOnly(req, res)) return;
    if (!desktopGate.require(req, res, 'read the rows of a table')) return;
    const { schema: schemaName, table: tableName } = req.body || {};
    try {
      if (typeof schemaName !== 'string' || typeof tableName !== 'string' || !tableName) throw Object.assign(new Error('Choose a schema and a table'), { kind: 'invalid_request' });
      const profile = await resolveProfile(req.get('X-Profile-Id') || '');
      const client = createClient(profile);
      // The catalog names the columns and the key: names in the request must be among them.
      const cacheKey = `${req.get('X-Profile-Id') || ''}\u0000schema:${schemaName}`;
      const hit = cache.get(cacheKey);
      const described = hit && now() - hit.at < STRUCTURE_CACHE_MS ? hit.body : await readsOf(client).schema(client.session, schemaName);
      const table = tableFromSchema(described, tableName);
      let page;
      try {
        page = await readRows(client.viewerSession || client.session, client.engine === 'postgres' ? 'postgres' : 'mysql', table, req.body);
      } catch (error) {
        // The read user is meant not to read rows: say which user lacks what, and how to fix it.
        if (error.kind !== 'forbidden') throw error;
        throw Object.assign(new Error(profile.writer?.user
          ? `The write user ${profile.writer.user} cannot read ${schemaName}.${tableName}: grant it SELECT on that table`
          : `The read user of this connection cannot read the rows of ${schemaName}.${tableName}, by design. Add a write user in the connection's AI agents tab, or grant the read user SELECT on the table`), { kind: 'forbidden' });
      }
      record(req, 'Database rows viewed', { schema: schemaName, table: tableName, rows: page.rows.length, offset: page.offset, filters: Array.isArray(req.body.filters) ? req.body.filters.length : 0 });
      res.set('Cache-Control', 'no-store');
      res.json({ ...page, keyKind: table.keyKind, readAt: new Date(now()).toISOString() });
    } catch (error) { fail(res, readError(error)); }
  });

  // ── Workload and advisor (#541): level 1, never values ──────────────────────────
  const windowOf = req => {
    const hours = Math.min(MAX_WINDOW_HOURS, Math.max(1, Number.parseInt(req.query.hours, 10) || 24));
    return { hours, from: now() - hours * 3600 * 1000, to: now() };
  };
  // An agent sees only the schemas its connection lets it use.
  const scopeFor = (req, profile) => (isAgent(req) && profile.agentSchemas ? profile.agentSchemas : null);
  const summaryFor = (profileId, window, schemas) => {
    if (!workload) return null;
    const summary = summarizeWorkload(workload.store.read(profileId, window));
    if (!schemas) return summary;
    return { ...summary, digests: summary.digests.filter(digest => !digest.schema || schemas.includes(String(digest.schema).toLowerCase())), tables: summary.tables.filter(table => schemas.includes(String(table.schema).toLowerCase())) };
  };
  const recordingOf = (profileId, profile) => ({
    recording: Boolean(profile.workload),
    everyMinutes: 5,
    ...(workload ? { coverage: workload.store.coverage(profileId), lastError: workload.sampler?.lastError(profileId) || null } : { available: false }),
  });

  router.get('/workload', async (req, res) => {
    try {
      const profileId = req.get('X-Profile-Id') || '';
      const profile = await profileFor(req, 1);
      const window = windowOf(req);
      const summary = summaryFor(profileId, window, scopeFor(req, profile));
      const { latest, ...rest } = summary || {};
      res.json({ ...recordingOf(profileId, profile), window: { hours: window.hours }, ...(summary ? { workload: { ...rest, latestAt: latest?.takenAt ?? null, digestsReason: latest?.digestsReason ?? null } } : {}), policy: profile.policy });
    } catch (error) { fail(res, readError(error)); }
  });

  const factsCache = new Map();
  router.get('/advisor', async (req, res) => {
    try {
      const profileId = req.get('X-Profile-Id') || '';
      const profile = await profileFor(req, 1);
      requireMysqlFamily(profile, 'The advisor');
      const hit = factsCache.get(profileId);
      let facts = hit && req.query.refresh !== '1' && now() - hit.at < ADVISOR_CACHE_MS ? hit.facts : null;
      if (!facts) {
        facts = await advisorFacts(createClient(profile).session);
        factsCache.set(profileId, { at: now(), facts });
      }
      const window = windowOf(req);
      const schemas = scopeFor(req, profile);
      const report = evaluateAdvisor({ facts, workload: summaryFor(profileId, window, schemas), production: profile.policy.production, schemas });
      if (isAgent(req)) record(req, 'MySQL advisor read', { findings: report.findings.length, hours: window.hours });
      res.json({ ...report, ...recordingOf(profileId, profile), window: { hours: window.hours }, readAt: new Date(now()).toISOString(), policy: profile.policy });
    } catch (error) { fail(res, readError(error)); }
  });

  // The person takes a sample now or forgets the history, from the MySQL view; agents only read.
  router.post('/workload/sample', async (req, res) => {
    try {
      if (isAgent(req)) throw Object.assign(new Error('Only the user records the workload, in KUA → MySQL → Advisor'), { kind: 'policy' });
      if (!workload?.sampler) throw Object.assign(new Error('Workload recording is not available'), { kind: 'not_found' });
      requireMysqlFamily(await resolveProfile(req.get('X-Profile-Id') || ''), 'Workload recording');
      res.json(await workload.sampler.sampleNow(req.get('X-Profile-Id')));
    } catch (error) { fail(res, readError(error)); }
  });
  router.delete('/workload', async (req, res) => {
    try {
      if (isAgent(req)) throw Object.assign(new Error('Only the user forgets the workload history, in KUA → MySQL → Advisor'), { kind: 'policy' });
      if (!workload) throw Object.assign(new Error('Workload recording is not available'), { kind: 'not_found' });
      await resolveProfile(req.get('X-Profile-Id') || '');
      workload.store.forget(req.get('X-Profile-Id'));
      res.json({ forgotten: true });
    } catch (error) { fail(res, readError(error)); }
  });

  return router;
}

module.exports = { createMysqlRouter, listMysqlConnections, listWorkloadTargets, profileFromKeys, resolveMysqlProfile };
