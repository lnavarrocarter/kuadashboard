'use strict';
/**
 * lib/databases/rdsIam.js
 * Sign-in to RDS and Aurora (MySQL, MariaDB, PostgreSQL) with IAM (#551): instead of a stored
 * password, each session signs a token with an AWS profile KUA already has. The token lasts 15
 * minutes; KUA keeps one per profile, host, port and user for 10, so a burst of sessions signs
 * once. Signing is local (SigV4) and costs nothing; the server checks the profile may
 * `rds-db:connect` as that user.
 *
 * The token travels as a clear-text password, so an IAM connection always uses TLS
 * (routes/mysql.js refuses tls off). It is never stored, logged or returned.
 */

const { resolveAwsConfig: defaultResolveAwsConfig } = require('../awsProfileResolver');

const REUSE_MS = 10 * 60 * 1000;
const cache = new Map();

/** The AWS region of an RDS host name (<id>.<hash>.<region>.rds.amazonaws.com), or null. */
function regionOfHost(host) {
  const match = /\.([a-z]{2}(?:-gov|-iso[a-z]?)?-[a-z]+-\d)\.rds\.amazonaws\.com(?:\.cn)?$/.exec(String(host || ''));
  return match ? match[1] : null;
}

async function defaultSign({ hostname, port, username, region, credentials }) {
  const { Signer } = require('@aws-sdk/rds-signer');
  return new Signer({ hostname, port, username, region, credentials }).getAuthToken();
}

/**
 * A token for user on host:port, signed with the connection's AWS profile (profile.iam).
 * `profile.iam` is { profile, region }; the region defaults to the host's, then the profile's.
 */
async function rdsAuthToken({ iam, host, port, user }, { resolveAwsConfig = defaultResolveAwsConfig, sign = defaultSign, now = Date.now } = {}) {
  if (!iam?.profile) throw Object.assign(new Error('IAM sign-in needs the AWS profile that signs the token'), { kind: 'invalid_profile' });
  const key = [iam.profile, iam.region || '', host, port, user].join('\n');
  const kept = cache.get(key);
  if (kept && now() - kept.at < REUSE_MS) return kept.token;
  let config;
  try { config = await resolveAwsConfig(iam.profile); } catch (error) {
    throw Object.assign(new Error(`The AWS profile that signs the IAM token: ${error.message}`), { kind: 'invalid_profile' });
  }
  const region = iam.region || regionOfHost(host) || config.region;
  if (!region) throw Object.assign(new Error('IAM sign-in needs the region of the database: set it on the connection'), { kind: 'invalid_profile' });
  let token;
  try {
    token = await sign({ hostname: host, port: Number(port), username: user, region, credentials: config.credentials });
  } catch (error) {
    throw Object.assign(new Error(`KUA could not sign the IAM token with that AWS profile: ${error.message}`), { kind: 'invalid_credentials' });
  }
  cache.set(key, { token, at: now() });
  return token;
}

/** Forgets the tokens of a connection, so a refused one is not reused (and in tests). */
function forgetRdsTokens() { cache.clear(); }

/**
 * A credentials error of an IAM connection says what to check: the server refused the token, so
 * the profile lacks rds-db:connect for the user, the user is not set up for IAM, or the clock is off.
 */
function iamCredentialsError(error, { user, engine }) {
  if (error?.kind !== 'invalid_credentials') return error;
  forgetRdsTokens();
  const setup = engine === 'postgres' ? `GRANT rds_iam TO ${user}` : `CREATE USER ${user} IDENTIFIED WITH AWSAuthenticationPlugin AS 'RDS'`;
  return Object.assign(new Error(`The database refused the IAM token for ${user}: the AWS profile needs rds-db:connect on this database user, and the user must be set up for IAM (${setup})`), {
    kind: 'invalid_credentials',
    iam: true,
  });
}

module.exports = { REUSE_MS, forgetRdsTokens, iamCredentialsError, rdsAuthToken, regionOfHost };
