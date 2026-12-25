'use strict';
/**
 * lib/databases/cacheImport.js
 * "Import from AWS/GCP" for managed caches (#551): ElastiCache (Redis OSS and Valkey, node-based
 * and serverless) and MemoryDB from an AWS profile, Memorystore for Redis from a GCP profile,
 * with what a Redis connection needs: endpoint, port, cluster mode, TLS and how clients sign in.
 * Only Describe/list calls, which neither provider bills. Nothing is created and no secret is
 * read: an AUTH token or an ACL user's password is typed by the person.
 */

const { resolveAwsConfig: defaultResolveAwsConfig } = require('../awsProfileResolver');

const MAX_ITEMS = 500;
const REGION = /^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/;
const defaultResolveGcpAuth = profile => require('../../routes/gcp').resolveGcpAuth(profile);
const defaultGcpFetch = (url, auth) => require('../../routes/gcp').gcpFetch(url, auth);

function providerError(error, what) {
  if (error?.kind) return error;
  const name = String(error?.name || '');
  const status = Number(error?.$metadata?.httpStatusCode || error?.statusCode || error?.code) || 0;
  let message = String(error?.message || `${what} failed`);
  try { message = JSON.parse(message).error?.message || message; } catch { /* not JSON */ }
  if (/AccessDenied|UnauthorizedOperation/.test(name) || status === 403) return Object.assign(new Error(`The profile may not list ${what}: ${message}`), { kind: 'forbidden' });
  if (/InvalidClientTokenId|SignatureDoesNotMatch|ExpiredToken|UnrecognizedClient/.test(name) || status === 401) return Object.assign(new Error(`The provider refused the profile's credentials: ${message}`), { kind: 'invalid_credentials' });
  return Object.assign(new Error(message.slice(0, 300)), { kind: 'failed' });
}

async function paged(client, Command, key, input = {}, tokenIn = 'Marker', tokenOut = 'Marker') {
  const items = [];
  let token;
  do {
    const answer = await client.send(new Command({ ...input, ...(token ? { [tokenIn]: token } : {}) }));
    items.push(...(answer[key] || []));
    token = answer[tokenOut];
  } while (token && items.length < MAX_ITEMS);
  return items;
}

const flavorOf = engine => (String(engine || '').toLowerCase() === 'valkey' ? 'valkey' : 'redis');

/** ElastiCache replication groups, serverless caches and MemoryDB clusters of an AWS profile. */
async function listAwsCaches({ profile, region }, {
  resolveAwsConfig = defaultResolveAwsConfig,
  elasticache = () => require('@aws-sdk/client-elasticache'),
  memorydb = () => require('@aws-sdk/client-memorydb'),
} = {}) {
  if (!profile) throw Object.assign(new Error('Choose the AWS profile to import from'), { kind: 'invalid_profile' });
  if (region && !REGION.test(region)) throw Object.assign(new Error('That is not an AWS region'), { kind: 'invalid_profile' });
  let config;
  try { config = await resolveAwsConfig(profile); } catch (error) {
    throw Object.assign(new Error(`The AWS profile: ${error.message}`), { kind: 'invalid_profile' });
  }
  const usedRegion = region || config.region || 'us-east-1';
  const ec = elasticache();
  const md = memorydb();
  const ecClient = new ec.ElastiCacheClient({ ...config, region: usedRegion, maxAttempts: 2 });
  const mdClient = new md.MemoryDBClient({ ...config, region: usedRegion, maxAttempts: 2 });
  const skipped = [];
  // Each service is listed on its own: MemoryDB is not in every region, and a profile may see one only.
  const guarded = (service, read) => read().catch(error => { skipped.push({ service, reason: providerError(error, service).kind }); return []; });
  try {
    const [groups, serverless, clusters] = await Promise.all([
      guarded('elasticache', () => paged(ecClient, ec.DescribeReplicationGroupsCommand, 'ReplicationGroups')),
      guarded('elasticache-serverless', () => paged(ecClient, ec.DescribeServerlessCachesCommand, 'ServerlessCaches', {}, 'NextToken', 'NextToken')),
      guarded('memorydb', () => paged(mdClient, md.DescribeClustersCommand, 'Clusters', { ShowShardDetails: false }, 'NextToken', 'NextToken')),
    ]);
    if (skipped.length === 3) throw Object.assign(new Error(`The AWS profile could not list ElastiCache or MemoryDB in ${usedRegion}`), { kind: skipped.every(item => item.reason === 'forbidden') ? 'forbidden' : 'failed' });
    const items = [
      ...groups.map(group => {
        const cluster = group.ClusterEnabled || Boolean(group.ConfigurationEndpoint);
        const endpoint = cluster ? group.ConfigurationEndpoint : group.NodeGroups?.[0]?.PrimaryEndpoint;
        return {
          kind: 'elasticache', id: group.ReplicationGroupId, arn: group.ARN || null, engine: 'redis', flavor: flavorOf(group.Engine), version: null,
          status: group.Status || null, host: endpoint?.Address || null, port: endpoint?.Port || 6379,
          mode: cluster ? 'cluster' : 'standalone', tls: Boolean(group.TransitEncryptionEnabled),
          auth: group.AuthTokenEnabled ? 'token' : (group.UserGroupIds || []).length ? 'acl' : 'none', public: false,
        };
      }),
      ...serverless.map(cache => ({
        kind: 'serverless', id: cache.ServerlessCacheName, arn: cache.ARN || null, engine: 'redis', flavor: flavorOf(cache.Engine), version: cache.FullEngineVersion || cache.MajorEngineVersion || null,
        status: cache.Status || null, host: cache.Endpoint?.Address || null, port: cache.Endpoint?.Port || 6379,
        // Serverless caches speak the cluster protocol and always use TLS.
        mode: 'cluster', tls: true, auth: cache.UserGroupId ? 'acl' : 'none', public: false,
      })),
      ...clusters.map(cluster => ({
        kind: 'memorydb', id: cluster.Name, arn: cluster.ARN || null, engine: 'redis', flavor: flavorOf(cluster.Engine), version: cluster.EngineVersion || null,
        status: cluster.Status || null, host: cluster.ClusterEndpoint?.Address || null, port: cluster.ClusterEndpoint?.Port || 6379,
        mode: 'cluster', tls: cluster.TLSEnabled !== false, auth: cluster.ACLName && cluster.ACLName !== 'open-access' ? 'acl' : 'none', public: false,
      })),
    ];
    return { region: usedRegion, items, skipped };
  } finally {
    ecClient.destroy();
    mdClient.destroy();
  }
}

/** Memorystore for Redis instances of a GCP profile's project, with their server CA. */
async function listGcpCaches({ profile, project }, { resolveGcpAuth = defaultResolveGcpAuth, gcpFetch = defaultGcpFetch } = {}) {
  if (!profile || !/^[\w:.@-]{1,200}$/.test(profile)) throw Object.assign(new Error('Choose the GCP profile to import from'), { kind: 'invalid_profile' });
  let auth;
  try { auth = await resolveGcpAuth(profile); } catch (error) {
    throw Object.assign(new Error(`The GCP profile: ${error.message}`), { kind: 'invalid_profile' });
  }
  const projectId = project || auth.projectId;
  if (!projectId) throw Object.assign(new Error('The GCP profile has no project: type the project id'), { kind: 'invalid_profile' });
  const instances = [];
  let pageToken = '';
  try {
    do {
      const page = await gcpFetch(`https://redis.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/locations/-/instances?pageSize=500${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`, auth);
      instances.push(...(page.instances || []));
      pageToken = page.nextPageToken || '';
    } while (pageToken && instances.length < MAX_ITEMS);
  } catch (error) { throw providerError(error, 'Memorystore instances (redis.instances.list)'); }
  return {
    project: projectId,
    items: instances.map(instance => {
      const tls = instance.transitEncryptionMode === 'SERVER_AUTHENTICATION';
      return {
        kind: 'memorystore', id: String(instance.name || '').split('/').pop(), resourceKey: instance.name || null, engine: 'redis', flavor: 'redis',
        version: instance.redisVersion || null, status: instance.state || null, region: instance.locationId || null,
        host: instance.host || null, port: instance.port || 6379, mode: 'standalone', tls,
        auth: instance.authEnabled ? 'token' : 'none', public: false,
        // TLS certificates name the instance, not its private IP: KUA verifies the chain (verify-ca).
        ca: tls ? instance.serverCaCerts?.[0]?.cert || null : null,
      };
    }),
  };
}

module.exports = { listAwsCaches, listGcpCaches };
