'use strict';
/**
 * lib/dynamodb/client.js
 * DynamoDB tables of an AWS profile KUA already has (#550), as a Databases connection: the profile
 * (DB_AWS_PROFILE, a stored profile id or local:<name>), a region and, for DynamoDB Local or a VPC
 * endpoint, an endpoint. No new credentials.
 *
 * Level 1 sends only the control-plane calls DynamoDB does not bill: ListTables, DescribeTable,
 * DescribeContinuousBackups, DescribeTimeToLive and DescribeLimits. GetItem, Query and Scan are
 * billed: only a session opened with itemReads (level 2, lib/dynamodb/items.js, which reports
 * their cost) may send them. Item writes (PutItem, UpdateItem, DeleteItem) go only through
 * writeSession, with the connection's write profile (DB_DYNAMODB_WRITE_PROFILE), for a change a
 * person approved (level 3, lib/dynamodb/changes.js). Each session builds one SDK client with a
 * time limit per call.
 */

const { resolveAwsConfig: defaultResolveAwsConfig } = require('../awsProfileResolver');

const CALL_TIMEOUT_MS = 15 * 1000;
const READ_COMMANDS = Object.freeze(['ListTables', 'DescribeTable', 'DescribeContinuousBackups', 'DescribeTimeToLive', 'DescribeLimits']);
// Billed reads of items (level 2).
const ITEM_READ_COMMANDS = Object.freeze(['GetItem', 'Query', 'Scan']);
// The person's PartiQL editor (#625, lib/dynamodb/console.js): ExecuteStatement with a SELECT only.
// It is never an agent's call: an agent's item reads go through GetItem, Query and Scan.
const PARTIQL_COMMANDS = Object.freeze(['ExecuteStatement']);
// Writes of one item, for an approved change (level 3).
const ITEM_WRITE_COMMANDS = Object.freeze(['PutItem', 'UpdateItem', 'DeleteItem']);
const REGION = /^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/;

/** Whether a statement's first word, after spaces and comments, is SELECT (linear: no regex backtracking). */
function startsWithSelect(statement) {
  const text = String(statement || '');
  let at = 0;
  for (;;) {
    while (at < text.length && /\s/.test(text[at])) at += 1;
    if (text.startsWith('--', at)) { const end = text.indexOf('\n', at); if (end < 0) return false; at = end + 1; continue; }
    if (text.startsWith('/*', at)) { const end = text.indexOf('*/', at + 2); if (end < 0) return false; at = end + 2; continue; }
    return text.slice(at, at + 6).toUpperCase() === 'SELECT' && !/[\w$]/.test(text[at + 6] || '');
  }
}

const refuse = (message, kind = 'invalid_profile') => Object.assign(new Error(message), { kind });

/**
 * An endpoint KUA may send the profile's credentials to: DynamoDB Local on this computer, or an
 * AWS endpoint (a VPC endpoint or a FIPS one). Anything else could collect the credentials.
 */
function checkEndpoint(endpoint) {
  if (!endpoint) return null;
  let url;
  try { url = new URL(endpoint); } catch { throw refuse('DB_DYNAMODB_ENDPOINT is not a URL'); }
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) throw refuse('DB_DYNAMODB_ENDPOINT is a scheme, host and port only');
  if (local && ['http:', 'https:'].includes(url.protocol)) return { url: url.origin, local: true };
  if (url.protocol === 'https:' && /(^|\.)amazonaws\.com(\.cn)?$/.test(url.hostname)) return { url: url.origin, local: false };
  throw refuse('DB_DYNAMODB_ENDPOINT must be DynamoDB Local on this computer or an amazonaws.com endpoint');
}

function checkRegion(region) {
  if (region && !REGION.test(region)) throw refuse(`${String(region).slice(0, 40)} is not an AWS region`);
  return region || null;
}

/** An AWS error as KUA's kinds; AWS messages name the call and the resource, never item values. */
function dynamoError(error) {
  if (error?.kind) return error;
  const name = String(error?.name || error?.Code || '');
  const status = error?.$metadata?.httpStatusCode;
  const message = String(error?.message || 'DynamoDB failed');
  if (/^(UnrecognizedClientException|InvalidSignatureException|ExpiredTokenException|InvalidClientTokenId|SignatureDoesNotMatch|ExpiredToken)$/.test(name) || /credential/i.test(message) && /could not|missing|load/i.test(message)) {
    return Object.assign(new Error(`AWS refused the profile's credentials (${name || 'credentials'}): ${message}`), { kind: 'invalid_credentials', awsCode: name });
  }
  if (name === 'AccessDeniedException' || status === 403) return Object.assign(new Error(`The profile may not call DynamoDB: ${message}`), { kind: 'forbidden', awsCode: name });
  if (name === 'ResourceNotFoundException' || status === 404) return Object.assign(new Error(message), { kind: 'not_found', awsCode: name });
  if (/Throttl|LimitExceeded|RequestLimitExceeded/.test(name)) return Object.assign(new Error('AWS is throttling DynamoDB calls for this account; try again in a moment'), { kind: 'busy', awsCode: name });
  if (name === 'TimeoutError' || error?.code === 'ETIMEDOUT' || name === 'AbortError') return Object.assign(new Error('DynamoDB did not answer in time'), { kind: 'timeout', awsCode: name });
  if (/ECONNREFUSED|ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ECONNRESET/.test(String(error?.code || message))) return Object.assign(new Error(`DynamoDB is not reachable: ${message}`), { kind: 'unreachable', awsCode: name });
  if (name === 'UnknownOperationException' || name === 'ValidationException') return Object.assign(new Error(message), { kind: 'unsupported', awsCode: name });
  return Object.assign(new Error(message), { kind: 'failed', awsCode: name || null });
}

function createDynamoClient(profile, { resolveAwsConfig = defaultResolveAwsConfig, sdk = () => require('@aws-sdk/client-dynamodb'), timeoutMs = CALL_TIMEOUT_MS } = {}) {
  async function open(fn, { itemReads = false, itemWrites = false, partiql = false, awsProfile = profile.aws?.profile } = {}) {
    if (!awsProfile) throw refuse('Choose the AWS profile of this connection');
    const endpoint = checkEndpoint(profile.aws.endpoint);
    const region = checkRegion(profile.aws.region);
    let config;
    try { config = await resolveAwsConfig(awsProfile); } catch (error) {
      throw refuse(`The AWS profile of this connection: ${error.message}`, error.$metadata?.httpStatusCode === 404 ? 'not_found' : 'invalid_profile');
    }
    const library = sdk();
    const client = new library.DynamoDBClient({
      ...config,
      region: region || config.region || 'us-east-1',
      ...(endpoint ? { endpoint: endpoint.url } : {}),
      maxAttempts: 2,
      requestHandler: { requestTimeout: timeoutMs, connectionTimeout: Math.min(timeoutMs, 5000) },
    });
    const call = async (name, input = {}) => {
      const allowed = READ_COMMANDS.includes(name) || (itemReads && ITEM_READ_COMMANDS.includes(name)) || (itemWrites && ITEM_WRITE_COMMANDS.includes(name)) || (partiql && PARTIQL_COMMANDS.includes(name));
      // PartiQL also writes (INSERT, UPDATE, DELETE): the editor sends a SELECT, checked again here.
      if (allowed && name === 'ExecuteStatement' && !startsWithSelect(input.Statement)) {
        throw refuse('The PartiQL editor runs SELECT only', 'invalid_query');
      }
      if (!allowed) throw refuse(`${String(name).slice(0, 40)} is not a call KUA makes ${ITEM_READ_COMMANDS.includes(name) ? 'outside a level 2 item read' : ITEM_WRITE_COMMANDS.includes(name) ? 'outside an approved change' : 'for agents'}`, 'policy');
      try {
        return await client.send(new library[`${name}Command`](input));
      } catch (error) { throw dynamoError(error); }
    };
    try {
      const server = { engine: 'dynamodb', version: 'DynamoDB', region: await client.config.region(), local: Boolean(endpoint?.local), endpoint: endpoint?.url || null };
      return await fn(call, server);
    } finally {
      client.destroy();
    }
  }

  const session = (fn, { itemReads = false, partiql = false } = {}) => open(fn, { itemReads, partiql });
  /** A session with the write profile, for an approved change: it reads and writes items. */
  function writeSession(fn) {
    if (!profile.writer?.awsProfile) throw refuse('This DynamoDB connection has no write profile', 'no_writer');
    return open(fn, { itemReads: true, itemWrites: true, awsProfile: profile.writer.awsProfile });
  }

  return {
    engine: 'dynamodb',
    session,
    // The person's PartiQL editor (#625): the read profile, DescribeTable and a SELECT.
    consoleSession: fn => open(fn, { partiql: true }),
    writeSession,
    testConnection: () => session(async (call, server) => {
      await call('ListTables', { Limit: 1 });
      return { version: server.version, engine: 'dynamodb' };
    }),
  };
}

module.exports = { CALL_TIMEOUT_MS, ITEM_READ_COMMANDS, ITEM_WRITE_COMMANDS, PARTIQL_COMMANDS, READ_COMMANDS, checkEndpoint, checkRegion, createDynamoClient, dynamoError };
