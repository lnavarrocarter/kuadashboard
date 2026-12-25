'use strict';
/**
 * lib/databases/awsCa.js
 * Amazon's RDS certificate bundle (#551): RDS, Aurora and DocumentDB certificates are signed by
 * Amazon's own CAs, which are not in the system's list, so "verify" would fail without them. A
 * connection to one of their host names that has no CA of its own uses this bundle, downloaded
 * from https://truststore.pki.rds.amazonaws.com/global/global-bundle.pem (114 certificates, all
 * "Amazon Web Services, Inc."; refresh it when AWS publishes new CAs). It covers the commercial
 * regions; China and GovCloud have their own bundles, which the person pastes as the CA.
 */

const fs = require('fs');
const path = require('path');

const BUNDLE = path.join(__dirname, 'certs', 'rds-global-bundle.pem');
const AWS_DATABASE_HOST = /\.(rds|docdb)\.amazonaws\.com$/i;
let bundle = null;

/** Whether a host name is an RDS, Aurora or DocumentDB endpoint the global bundle covers. */
const isAwsDatabaseHost = host => AWS_DATABASE_HOST.test(String(host || '')) && !/\.(us-gov|cn)-/i.test(String(host || ''));

/** The bundle for such a host, or null. */
function awsCaFor(host) {
  if (!isAwsDatabaseHost(host)) return null;
  bundle ||= fs.readFileSync(BUNDLE, 'utf8');
  return bundle;
}

module.exports = { BUNDLE, awsCaFor, isAwsDatabaseHost };
