'use strict';
/**
 * lib/firestore/client.js
 * Firestore databases of a GCP profile KUA already has (#550), as a Databases connection: the
 * profile (DB_GCP_PROFILE, a stored profile id or local:<gcloud config>), its project or another
 * one (DB_GCP_PROJECT), the database ((default) unless DB_FIRESTORE_DATABASE names another) and, to
 * try it locally, the Firestore emulator on this computer (DB_FIRESTORE_EMULATOR). No new
 * credentials: KUA asks the profile for an access token per session.
 *
 * It speaks Firestore's REST API (firestore.googleapis.com/v1). A session may only send the calls
 * of its level:
 *   level 1   the Admin API reads (the database, its composite indexes and TTL policies), which
 *             Google's pricing does not list as billed, and listCollectionIds, which Firestore
 *             bills as one document read per request (KUA counts it in `cost`).
 *   level 2   documentSession adds the document reads of lib/firestore/documents.js: getDocument,
 *             runQuery, runAggregationQuery and the subcollections of a document. Each is billed
 *             (one read per document returned, at least one), and the caller counts what it read.
 *   level 3   writeSession, with the connection's write profile (DB_FIRESTORE_WRITE_PROFILE), for a
 *             change a person approved (lib/firestore/changes.js): getDocument and one commit
 *             holding exactly one write, always with a precondition on the document.
 * Documents are never read at level 1.
 *
 * A database in Datastore mode refuses Firestore's API. Its kinds (level 1, keys-only metadata
 * queries) and entities (documentSession, for the person's viewer) are read with Datastore's own
 * runQuery (datastore.googleapis.com/v1), with the same token; the refusal carries datastoreMode.
 *
 * The emulator takes no credentials ("Bearer owner") and has no Admin API: those reads say
 * not_supported there.
 */

const CALL_TIMEOUT_MS = 15 * 1000;
const API = 'https://firestore.googleapis.com/v1';
const DATASTORE_API = 'https://datastore.googleapis.com/v1';
const DATASTORE_MODE = 'This database is in Datastore mode: its entities are shown in the data viewer; the query editor and AI agents read documents of Firestore native databases only';
// USD per 100,000 document reads (Standard edition, on demand, us-central1; firestore/pricing).
const READ_USD_PER_100K = 0.03;
const GCP_PROFILE = /^[\w:.@-]{1,200}$/;
const PROJECT = /^[a-z][a-z0-9-]{4,61}[a-z0-9]$|^[\w.:-]{3,100}$/;
// A database id: (default), or 4–63 lowercase letters, digits and hyphens.
const DATABASE = /^\(default\)$|^[a-z][a-z0-9-]{2,61}[a-z0-9]$/;

// The calls of a level-1 session, by name: method, path under the database and whether billed.
const READ_CALLS = Object.freeze({
  getDatabase: { method: 'GET', admin: true, path: () => '' },
  listIndexes: { method: 'GET', admin: true, path: ({ group = '-', pageToken } = {}) => `/collectionGroups/${encodeURIComponent(group)}/indexes${query({ pageSize: 300, pageToken })}` },
  listTtlFields: { method: 'GET', admin: true, path: ({ group = '-', pageToken } = {}) => `/collectionGroups/${encodeURIComponent(group)}/fields${query({ filter: 'ttlConfig:*', pageSize: 300, pageToken })}` },
  listCollectionIds: { method: 'POST', billed: true, path: () => '/documents:listCollectionIds', body: ({ pageToken } = {}) => ({ pageSize: 300, ...(pageToken ? { pageToken } : {}) }) },
  // Datastore mode: the names of namespaces and kinds, never an entity. A keys-only query is one read.
  listDatastoreNames: {
    method: 'POST', billed: true, datastore: true,
    body: ({ of, namespace, cursor }) => {
      if (!['namespace', 'kind'].includes(of)) throw Object.assign(new Error('KUA lists namespaces and kinds'), { kind: 'policy' });
      return { namespace, query: { kind: [{ name: `__${of}__` }], projection: [{ property: { name: '__key__' } }], limit: 300, ...(cursor ? { startCursor: cursor } : {}) } };
    },
  },
});

// Document paths are encoded segment by segment; the parent of a root collection is empty.
const docPath = path => String(path || '').split('/').filter(Boolean).map(encodeURIComponent).join('/');
const under = path => (path ? `/documents/${docPath(path)}` : '/documents');

// The calls of a level-2 session: reads of documents, all billed. "manual" ones are counted by
// the caller (call.bill), from the documents Firestore returned.
const DOCUMENT_CALLS = Object.freeze({
  ...READ_CALLS,
  getDocument: { method: 'GET', billed: true, path: ({ path, select }) => `${under(path)}${select?.length ? `?${select.map(field => `mask.fieldPaths=${encodeURIComponent(field)}`).join('&')}` : ''}` },
  runQuery: { method: 'POST', billed: 'manual', path: ({ parent }) => `${under(parent)}:runQuery`, body: ({ body }) => body },
  runAggregationQuery: { method: 'POST', billed: 'manual', path: ({ parent }) => `${under(parent)}:runAggregationQuery`, body: ({ body }) => body },
  listDocumentCollections: { method: 'POST', billed: true, path: ({ path }) => `${under(path)}:listCollectionIds`, body: () => ({ pageSize: 300 }) },
  // Datastore mode: entities of one kind, for the person's viewer (lib/firestore/datastore.js).
  queryEntities: { method: 'POST', billed: 'manual', datastore: true, body: ({ namespace, query: entities }) => ({ namespace, query: entities }) },
});

// The calls of a write session: read the document, then one commit of one preconditioned write.
const WRITE_CALLS = Object.freeze({
  getDocument: DOCUMENT_CALLS.getDocument,
  commit: {
    method: 'POST', billed: false, path: () => '/documents:commit',
    body: ({ write }) => {
      if (!write || typeof write !== 'object' || !write.currentDocument) throw Object.assign(new Error('KUA writes one document with a precondition'), { kind: 'policy' });
      return { writes: [write] };
    },
  },
});

const refuse = (message, kind = 'invalid_profile') => Object.assign(new Error(message), { kind });

function query(params) {
  const entries = Object.entries(params).filter(([, value]) => value !== undefined && value !== null && value !== '');
  return entries.length ? `?${new URLSearchParams(entries).toString()}` : '';
}

/** The emulator on this computer, or null. Anything else could collect the profile's token. */
function checkEmulator(emulator) {
  if (!emulator) return null;
  let url;
  try { url = new URL(/^https?:\/\//.test(emulator) ? emulator : `http://${emulator}`); } catch { throw refuse('DB_FIRESTORE_EMULATOR is not a host and port'); }
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) throw refuse('DB_FIRESTORE_EMULATOR is a host and port only');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || !url.port) throw refuse('DB_FIRESTORE_EMULATOR must be the Firestore emulator on this computer (localhost:<port>)');
  return `http://${url.host}`;
}

function checkTarget({ profile, project, database, emulator }) {
  if (!emulator && (!profile || !GCP_PROFILE.test(profile))) throw refuse('Choose the GCP profile of this connection');
  if (project && !PROJECT.test(project)) throw refuse('That is not a GCP project id');
  if (!DATABASE.test(database || '(default)')) throw refuse('That is not a Firestore database id');
}

/** A Firestore error as KUA's kinds; Google's messages name the call, never a document value. */
function firestoreError(error) {
  if (error?.kind) return error;
  const status = Number(error?.status) || 0;
  const google = String(error?.googleStatus || '');
  const message = String(error?.message || 'Firestore failed').slice(0, 300);
  if (status === 401 || google === 'UNAUTHENTICATED') return Object.assign(new Error(`Google refused the profile's credentials: ${message}`), { kind: 'invalid_credentials' });
  if (status === 403 || google === 'PERMISSION_DENIED') return Object.assign(new Error(`The GCP profile may not read this Firestore database: ${message}`), { kind: 'forbidden' });
  if (status === 404 || google === 'NOT_FOUND') return Object.assign(new Error(message), { kind: 'not_found' });
  if (status === 429 || google === 'RESOURCE_EXHAUSTED') return Object.assign(new Error('Firestore is limiting calls for this project; try again in a moment'), { kind: 'busy' });
  // A query that needs a composite index: Firestore's link to create it, kept whole (#626).
  const indexUrl = /requires an index/i.test(String(error?.message || '')) ? (/https:\/\/console\.(?:firebase|cloud)\.google\.com\/\S+/.exec(String(error.message)) || [])[0] : null;
  if (indexUrl) return Object.assign(new Error('This query needs a composite index Firestore does not have'), { kind: 'invalid_argument', googleStatus: google, indexUrl });
  // The emulator says it its own way: "Database mode not set to Firestore Mode".
  if (/not set to Firestore Mode/i.test(message) || (google === 'FAILED_PRECONDITION' && /datastore mode/i.test(message))) return Object.assign(new Error(DATASTORE_MODE), { kind: 'unsupported', datastoreMode: true });
  // A write whose precondition no longer holds: the document was written, created or deleted.
  if (['FAILED_PRECONDITION', 'ALREADY_EXISTS', 'ABORTED'].includes(google) || status === 409) return Object.assign(new Error(message), { kind: 'conflict', googleStatus: google });
  if (google === 'INVALID_ARGUMENT') return Object.assign(new Error(message), { kind: 'invalid_argument' });
  if (error?.name === 'AbortError' || error?.name === 'TimeoutError') return Object.assign(new Error('Firestore did not answer in time'), { kind: 'timeout' });
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ECONNRESET|fetch failed/.test(String(error?.cause?.code || error?.code || message))) return Object.assign(new Error(`Firestore is not reachable: ${message}`), { kind: 'unreachable' });
  return Object.assign(new Error(message), { kind: 'failed' });
}

/** The GCP routes' auth, loaded only when a Firestore connection is used. */
const defaultResolveGcpAuth = profile => require('../../routes/gcp').resolveGcpAuth(profile);

async function tokenOf(profileId, resolveGcpAuth) {
  let auth;
  try { auth = await resolveGcpAuth(profileId); } catch (error) {
    throw refuse(`The GCP profile of this connection: ${error.message}`, Number(error?.code) === 404 ? 'not_found' : 'invalid_profile');
  }
  try {
    if (auth.accessToken) return { token: auth.accessToken, projectId: auth.projectId || null };
    const client = await auth.auth.getClient();
    const { token } = await client.getAccessToken();
    if (!token) throw new Error('no access token');
    return { token, projectId: auth.projectId || (await auth.auth.getProjectId?.().catch(() => null)) || null };
  } catch (error) {
    throw refuse(`KUA could not get an access token from the GCP profile: ${error.message}`, 'invalid_credentials');
  }
}

/** The cost of billed reads: { reads, usd }. */
const costOf = reads => ({ reads, usd: Math.round(reads * (READ_USD_PER_100K / 100000) * 1e9) / 1e9 });

function createFirestoreClient(profile, { resolveGcpAuth = defaultResolveGcpAuth, fetchImpl = (...args) => fetch(...args), timeoutMs = CALL_TIMEOUT_MS } = {}) {
  const target = profile.gcp || {};

  async function open(fn, { calls = READ_CALLS, gcpProfile = target.profile } = {}) {
    checkTarget(target);
    const emulator = checkEmulator(target.emulator);
    let token = 'owner';
    let project = target.project || null;
    if (!emulator) {
      const auth = await tokenOf(gcpProfile, resolveGcpAuth);
      token = auth.token;
      project ||= auth.projectId;
    }
    if (!project) throw refuse('The GCP profile has no project: type the project id');
    const database = target.database || '(default)';
    const base = `${emulator ? `${emulator}/v1` : API}/projects/${encodeURIComponent(project)}/databases/${encodeURIComponent(database)}`;
    const cost = { reads: 0 };
    const databaseId = database === '(default)' ? '' : database;
    const datastoreUrl = `${emulator ? `${emulator}/v1` : DATASTORE_API}/projects/${encodeURIComponent(project)}:runQuery`;
    // A Datastore request names its database in the body, and in a header Google routes by.
    const datastoreBody = ({ namespace, query: entities }) => ({ databaseId, partitionId: { projectId: project, databaseId, namespaceId: namespace || '' }, query: entities });

    const call = async (name, input = {}) => {
      const spec = calls[name];
      if (!spec) throw refuse(`${String(name).slice(0, 40)} is not a call KUA makes for this connection`, 'policy');
      // The emulator has no Admin API: say so instead of a confusing 404.
      if (spec.admin && emulator) throw Object.assign(new Error('The Firestore emulator has no Admin API'), { kind: 'unsupported' });
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const sent = spec.body ? spec.body(input) : null;
        const response = await fetchImpl(spec.datastore ? datastoreUrl : `${base}${spec.path(input)}`, {
          method: spec.method,
          headers: { authorization: `Bearer ${token}`, ...(sent ? { 'content-type': 'application/json' } : {}), ...(spec.datastore && databaseId ? { 'x-goog-request-params': new URLSearchParams({ project_id: project, database_id: databaseId }).toString() } : {}) },
          ...(sent ? { body: JSON.stringify(spec.datastore ? datastoreBody(sent) : sent) } : {}),
          signal: controller.signal,
        });
        // A billed call costs its read once Firestore answered, even with an error.
        if (spec.billed === true) cost.reads += 1;
        const text = await response.text();
        let body = {};
        try { body = text ? JSON.parse(text) : {}; } catch { body = { error: { message: text.slice(0, 200) } }; }
        if (!response.ok) throw Object.assign(new Error(body.error?.message || `Firestore answered ${response.status}`), { status: response.status, googleStatus: body.error?.status });
        return body;
      } catch (error) {
        throw firestoreError(error);
      } finally {
        clearTimeout(timer);
      }
    };
    // Reads the caller counts itself: documents a query returned, index entries a count read.
    call.bill = reads => { cost.reads += Math.max(0, Number(reads) || 0); };
    const server = { engine: 'firestore', version: 'Firestore', project, database, emulator: Boolean(emulator), endpoint: emulator || null };
    const result = await fn(call, server);
    return { result, cost: costOf(cost.reads) };
  }

  /** A level-1 session: fn(call, server); the answer carries the billed reads it made. */
  async function session(fn) {
    const { result, cost } = await open(fn);
    return result && typeof result === 'object' && !Array.isArray(result) ? { ...result, cost } : result;
  }

  /** A level-2 session (lib/firestore/documents.js): the document reads, each billed and counted. */
  async function documentSession(fn) {
    const { result, cost } = await open(fn, { calls: DOCUMENT_CALLS });
    return { ...result, cost };
  }

  /** A write session (level 3) with the connection's write profile; the emulator takes none. */
  async function writeSession(fn) {
    if (!profile.writer?.user) throw refuse('This Firestore connection has no write profile', 'no_writer');
    const { result } = await open(fn, { calls: WRITE_CALLS, gcpProfile: profile.writer.gcpProfile || target.profile });
    return result;
  }

  return {
    engine: 'firestore',
    session,
    documentSession,
    writeSession,
    testConnection: () => session(async (call, server) => {
      // listCollectionIds answers on the emulator and in the cloud alike: one billed read.
      try {
        const page = await call('listCollectionIds');
        return { version: server.version, engine: 'firestore', server, collections: (page.collectionIds || []).length };
      } catch (error) {
        if (!error.datastoreMode) throw error;
        const names = await call('listDatastoreNames', { of: 'kind' });
        return { version: 'Firestore (Datastore mode)', engine: 'firestore', server, collections: (names.batch?.entityResults || []).length };
      }
    }),
  };
}

module.exports = { CALL_TIMEOUT_MS, DATABASE, DOCUMENT_CALLS, READ_CALLS, WRITE_CALLS, READ_USD_PER_100K, checkEmulator, checkTarget, costOf, createFirestoreClient, firestoreError };
