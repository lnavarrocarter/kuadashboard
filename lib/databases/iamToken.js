'use strict';
/**
 * lib/databases/iamToken.js
 * The password of an IAM sign-in (#551), by provider: an RDS token signed with an AWS profile
 * (lib/databases/rdsIam.js) or a GCP profile's OAuth access token for Cloud SQL
 * (lib/databases/cloudSql.js). The MySQL and PostgreSQL clients call this per session.
 */

const rdsIam = require('./rdsIam');
const { cloudSqlToken } = require('./cloudSql');

function iamToken(args, options = {}) {
  return args.iam?.provider === 'gcp' ? cloudSqlToken(args, options) : rdsIam.rdsAuthToken(args, options);
}

function iamCredentialsError(error, { user, engine, provider }) {
  if (provider !== 'gcp') return rdsIam.iamCredentialsError(error, { user, engine });
  if (error?.kind !== 'invalid_credentials') return error;
  return Object.assign(new Error(`Cloud SQL refused the IAM sign-in for ${user}: the profile's account must be an IAM database user of the instance with roles/cloudsql.instanceUser, and the user name is its email (a service account without ".gserviceaccount.com")`), {
    kind: 'invalid_credentials',
    iam: true,
  });
}

module.exports = { iamCredentialsError, iamToken };
