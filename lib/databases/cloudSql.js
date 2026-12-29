'use strict';
/**
 * lib/databases/cloudSql.js
 * Cloud SQL in the Databases tab (#551): "Import from GCP" lists a GCP profile's Cloud SQL
 * instances (sqladmin instances.list, which Google does not bill) with what a connection needs,
 * the instance's own server CA included; and IAM sign-in, where the profile's OAuth access token
 * is the password of an IAM database user (a service account or a Google account added to the
 * instance). The token lasts about an hour; KUA asks the profile for one per session, and the
 * GCP routes cache it. It travels as a clear-text password, so TLS stays on.
 */

const GCP_PROFILE = /^[\w:.@-]{1,200}$/;

/** The GCP routes' auth, loaded only when a Cloud SQL feature is used. */
const defaultResolveGcpAuth = profile => require('../../routes/gcp').resolveGcpAuth(profile);
const defaultGcpFetch = (url, auth) => require('../../routes/gcp').gcpFetch(url, auth);

function gcpError(error) {
  if (error?.kind) return error;
  const status = Number(error?.statusCode || error?.code) || 0;
  let message = String(error?.message || 'Google Cloud failed');
  try { message = JSON.parse(message).error?.message || message; } catch { /* not JSON */ }
  if (status === 401) return Object.assign(new Error(`Google refused the profile's credentials: ${message}`), { kind: 'invalid_credentials' });
  if (status === 403) return Object.assign(new Error(`The GCP profile may not list Cloud SQL instances (cloudsql.instances.list): ${message}`), { kind: 'forbidden' });
  if (status === 404) return Object.assign(new Error(message), { kind: 'not_found' });
  return Object.assign(new Error(message.slice(0, 300)), { kind: 'failed' });
}

/** The KUA engine of a Cloud SQL databaseVersion (MYSQL_8_0, POSTGRES_16…), or null. */
function engineOfVersion(version) {
  const name = String(version || '');
  if (name.startsWith('MYSQL_')) return 'mysql';
  if (name.startsWith('POSTGRES_')) return 'postgres';
  // Cloud SQL for SQL Server (#627): SQLSERVER_2019_STANDARD, SQLSERVER_2022_ENTERPRISE…
  if (name.startsWith('SQLSERVER_')) return 'mssql';
  return null;
}

/** Whether IAM database authentication is on (its flag differs per engine). */
function iamFlagOn(instance) {
  return (instance.settings?.databaseFlags || []).some(flag => ['cloudsql_iam_authentication', 'cloudsql.iam_authentication'].includes(flag.name) && String(flag.value).toLowerCase() === 'on');
}

/** The Cloud SQL instances of a GCP profile's project (or of `project`). */
async function listGcpDatabases({ profile, project }, { resolveGcpAuth = defaultResolveGcpAuth, gcpFetch = defaultGcpFetch } = {}) {
  if (!profile || !GCP_PROFILE.test(profile)) throw Object.assign(new Error('Choose the GCP profile to import from'), { kind: 'invalid_profile' });
  if (project && !/^[a-z][a-z0-9-]{4,61}[a-z0-9]$|^[\w.:-]{3,100}$/.test(project)) throw Object.assign(new Error('That is not a GCP project id'), { kind: 'invalid_profile' });
  let auth;
  try { auth = await resolveGcpAuth(profile); } catch (error) {
    throw Object.assign(new Error(`The GCP profile: ${error.message}`), { kind: 'invalid_profile' });
  }
  const projectId = project || auth.projectId;
  if (!projectId) throw Object.assign(new Error('The GCP profile has no project: type the project id'), { kind: 'invalid_profile' });
  const items = [];
  let pageToken = '';
  try {
    do {
      const page = await gcpFetch(`https://sqladmin.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/instances${pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : ''}`, auth);
      items.push(...(page.items || []));
      pageToken = page.nextPageToken || '';
    } while (pageToken && items.length < 500);
  } catch (error) { throw gcpError(error); }
  return {
    project: projectId,
    items: items.map(instance => {
      const ips = instance.ipAddresses || [];
      const publicIp = ips.find(ip => ip.type === 'PRIMARY')?.ipAddress || null;
      const privateIp = ips.find(ip => ip.type === 'PRIVATE')?.ipAddress || null;
      return {
        kind: instance.instanceType === 'READ_REPLICA_INSTANCE' ? 'replica' : 'instance',
        id: instance.name,
        engine: engineOfVersion(instance.databaseVersion),
        version: instance.databaseVersion || null,
        status: instance.state || null,
        region: instance.region || null,
        connectionName: instance.connectionName || null,
        // The key KUApps gives the instance (lib/kua/resourceCatalog/gcp.js), to link the connection.
        resourceKey: instance.name ? `projects/${instance.project || projectId}/instances/${instance.name}` : null,
        host: publicIp || privateIp,
        publicIp,
        privateIp,
        port: { postgres: 5432, mssql: 1433 }[engineOfVersion(instance.databaseVersion)] || 3306,
        public: Boolean(publicIp),
        iamAuth: iamFlagOn(instance),
        // The instance's own CA: certificates name the instance, not its IP, so KUA verifies the
        // chain only (verify-ca) when it connects by address.
        ca: instance.serverCaCert?.cert || null,
        dnsName: instance.dnsName || null,
      };
    }),
  };
}

/**
 * An OAuth access token of the GCP profile, the password of a Cloud SQL IAM database user.
 * Service accounts and gcloud accounts both work; the routes cache the token.
 */
async function cloudSqlToken({ iam }, { resolveGcpAuth = defaultResolveGcpAuth } = {}) {
  let auth;
  try { auth = await resolveGcpAuth(iam.profile); } catch (error) {
    throw Object.assign(new Error(`The GCP profile that signs in to Cloud SQL: ${error.message}`), { kind: 'invalid_profile' });
  }
  try {
    if (auth.accessToken) return auth.accessToken;
    const client = await auth.auth.getClient();
    const { token } = await client.getAccessToken();
    if (!token) throw new Error('no access token');
    return token;
  } catch (error) {
    throw Object.assign(new Error(`KUA could not get an access token from the GCP profile: ${error.message}`), { kind: 'invalid_credentials' });
  }
}

module.exports = { cloudSqlToken, engineOfVersion, iamFlagOn, listGcpDatabases };
