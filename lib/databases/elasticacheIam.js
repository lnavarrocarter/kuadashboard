'use strict';
/**
 * lib/databases/elasticacheIam.js
 * Sign-in to ElastiCache (Redis OSS 7+ and Valkey, node-based or serverless) and MemoryDB with IAM
 * (#551): instead of a stored password, each session signs a token with an AWS profile KUA already
 * has. The token is a SigV4 presigned request
 *
 *   GET http://<cache name>/?Action=connect&User=<user id>[&ResourceType=ServerlessCache]
 *
 * for the service elasticache (or memorydb), valid for 15 minutes, without its "http://". KUA keeps
 * one per profile, cache and user for 10 minutes. Signing is local and costs nothing; the cache
 * checks that the profile may elasticache:Connect (memorydb:Connect) as that user, and the user must
 * be an IAM-enabled user whose id and name are the same.
 *
 * The token travels as the password, so an IAM connection always uses TLS (routes/mysql.js refuses
 * tls off). It is never stored, logged or returned.
 */

const crypto = require('node:crypto');
const { resolveAwsConfig: defaultResolveAwsConfig } = require('../awsProfileResolver');

const EXPIRES_SECONDS = 900;
const REUSE_MS = 10 * 60 * 1000;
const KINDS = Object.freeze({ elasticache: 'elasticache', serverless: 'elasticache', memorydb: 'memorydb' });
// A replication group, serverless cache or MemoryDB cluster name: letters, digits and hyphens.
const CACHE_NAME = /^[A-Za-z][A-Za-z0-9-]{0,39}$/;
const cache = new Map();

const hmac = (key, text) => crypto.createHmac('sha256', key).update(text, 'utf8').digest();
const hash = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex');
// RFC 3986, as SigV4 wants it: encodeURIComponent leaves !'()* unescaped.
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/**
 * The presigned token: SigV4 query signing of a GET to the cache name. `at` is a Date; the token
 * has no host other than the cache name and no body.
 */
function presign({ cacheName, user, kind = 'elasticache', region, credentials, at = new Date() }) {
  const service = KINDS[kind];
  if (!service) throw Object.assign(new Error('The cache kind is elasticache, serverless or memorydb'), { kind: 'invalid_profile' });
  const stamp = at.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  const day = stamp.slice(0, 8);
  const scope = `${day}/${region}/${service}/aws4_request`;
  const params = {
    Action: 'connect',
    User: user,
    ...(kind === 'serverless' ? { ResourceType: 'ServerlessCache' } : {}),
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${credentials.accessKeyId}/${scope}`,
    'X-Amz-Date': stamp,
    'X-Amz-Expires': String(EXPIRES_SECONDS),
    ...(credentials.sessionToken ? { 'X-Amz-Security-Token': credentials.sessionToken } : {}),
    'X-Amz-SignedHeaders': 'host',
  };
  const query = Object.keys(params).sort().map(key => `${encode(key)}=${encode(params[key])}`).join('&');
  const request = ['GET', '/', query, `host:${cacheName}\n`, 'host', hash('')].join('\n');
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, hash(request)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), region), service), 'aws4_request');
  return `${cacheName}/?${query}&X-Amz-Signature=${hmac(key, toSign).toString('hex')}`;
}

/** The AWS region of a MemoryDB host name (…memorydb.<region>.amazonaws.com), or null. */
function regionOfHost(host) {
  const match = /\.memorydb\.([a-z]{2}(?:-gov)?-[a-z]+-\d)\.amazonaws\.com(?:\.cn)?$/.exec(String(host || ''));
  return match ? match[1] : null;
}

/**
 * A token for `user` on the connection's cache (profile.iam: { profile, region, cacheName, cacheKind }).
 * The region defaults to the host's (MemoryDB), then the profile's.
 */
async function elasticacheAuthToken({ iam, host, user }, { resolveAwsConfig = defaultResolveAwsConfig, now = Date.now } = {}) {
  if (!iam?.profile) throw Object.assign(new Error('IAM sign-in needs the AWS profile that signs the token'), { kind: 'invalid_profile' });
  if (!CACHE_NAME.test(String(iam.cacheName || ''))) throw Object.assign(new Error('IAM sign-in to ElastiCache needs the cache name: the replication group, serverless cache or MemoryDB cluster'), { kind: 'invalid_profile' });
  if (!user) throw Object.assign(new Error('IAM sign-in to ElastiCache needs the user: an IAM-enabled user whose id and name are the same'), { kind: 'invalid_profile' });
  const key = [iam.profile, iam.region || '', iam.cacheKind || 'elasticache', iam.cacheName, user].join('\n');
  const kept = cache.get(key);
  if (kept && now() - kept.at < REUSE_MS) return kept.token;
  let config;
  try { config = await resolveAwsConfig(iam.profile); } catch (error) {
    throw Object.assign(new Error(`The AWS profile that signs the IAM token: ${error.message}`), { kind: 'invalid_profile' });
  }
  const region = iam.region || regionOfHost(host) || config.region;
  if (!region) throw Object.assign(new Error('IAM sign-in needs the region of the cache: set it on the connection'), { kind: 'invalid_profile' });
  let credentials = config.credentials;
  try {
    if (typeof credentials === 'function') credentials = await credentials();
    if (!credentials?.accessKeyId || !credentials?.secretAccessKey) throw new Error('the profile has no access key');
  } catch (error) {
    throw Object.assign(new Error(`KUA could not sign the IAM token with that AWS profile: ${error.message}`), { kind: 'invalid_credentials' });
  }
  const token = presign({ cacheName: iam.cacheName.toLowerCase(), user, kind: iam.cacheKind || 'elasticache', region, credentials, at: new Date(now()) });
  cache.set(key, { token, at: now() });
  return token;
}

/** Forgets the kept tokens, so a refused one is not reused (and in tests). */
function forgetElasticacheTokens() { cache.clear(); }

/**
 * A refused IAM sign-in says what to check: the profile lacks elasticache:Connect (memorydb:Connect)
 * for the cache and the user, the user is not IAM-enabled (its id must equal its name), or the
 * clock is off.
 */
function elasticacheIamError(error, { user, iam }) {
  if (error?.kind !== 'invalid_credentials') return error;
  const action = iam?.cacheKind === 'memorydb' ? 'memorydb:Connect' : 'elasticache:Connect';
  return Object.assign(new Error(`The cache refused the IAM sign-in for ${user}: the AWS profile needs ${action} on the cache and on the user, the user must have IAM authentication (its user id and user name the same) and be in the cache's user group, and this computer's clock must be right`), {
    kind: 'invalid_credentials',
    iam: true,
  });
}

module.exports = { CACHE_NAME, EXPIRES_SECONDS, elasticacheAuthToken, elasticacheIamError, forgetElasticacheTokens, presign, regionOfHost };
