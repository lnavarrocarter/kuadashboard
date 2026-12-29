'use strict';
/**
 * lib/databases/cloudImport.js
 * "Import from AWS" in the connect dialog (#551): the RDS instances and Aurora/DocumentDB
 * clusters an AWS profile sees in a region, with what a connection needs (engine, host, port,
 * database, master user, IAM sign-in, public or private). Only DescribeDBInstances and
 * DescribeDBClusters, which AWS does not bill. Nothing is created here: the person picks one and
 * the dialog fills its fields.
 */

const { resolveAwsConfig: defaultResolveAwsConfig } = require('../awsProfileResolver');

const MAX_ITEMS = 500;

/** The KUA engine of an RDS engine name, or null when KUA has no connection for it yet. */
function kuaEngineOf(engine) {
  const name = String(engine || '').toLowerCase();
  if (name === 'mysql' || name === 'aurora-mysql' || name === 'aurora') return 'mysql';
  if (name === 'mariadb') return 'mariadb';
  if (name === 'postgres' || name === 'aurora-postgresql') return 'postgres';
  if (name === 'docdb') return 'mongo';
  // RDS for SQL Server (#627): Express, Web, Standard, Enterprise and Developer editions.
  if (/^sqlserver-(ex|web|se|ee|dev-ee)$/.test(name)) return 'mssql';
  return null;
}

function awsError(error) {
  const name = String(error?.name || '');
  if (/AccessDenied|UnauthorizedOperation/.test(name) || error?.$metadata?.httpStatusCode === 403) return Object.assign(new Error(`The AWS profile may not list databases: ${error.message}`), { kind: 'forbidden' });
  if (/InvalidClientTokenId|SignatureDoesNotMatch|ExpiredToken|UnrecognizedClient/.test(name)) return Object.assign(new Error(`AWS refused the profile's credentials (${name})`), { kind: 'invalid_credentials' });
  return Object.assign(new Error(String(error?.message || 'AWS failed')), { kind: error?.kind || 'failed' });
}

async function paged(client, Command, key, input = {}) {
  const items = [];
  let marker;
  do {
    const answer = await client.send(new Command({ ...input, ...(marker ? { Marker: marker } : {}) }));
    items.push(...(answer[key] || []));
    marker = answer.Marker;
  } while (marker && items.length < MAX_ITEMS);
  return items;
}

/**
 * The databases of an AWS profile in a region: clusters first (their members are reached through
 * the cluster's endpoints), then the instances that belong to no cluster.
 */
async function listAwsDatabases({ profile, region }, { resolveAwsConfig = defaultResolveAwsConfig, sdk = () => require('@aws-sdk/client-rds') } = {}) {
  if (!profile) throw Object.assign(new Error('Choose the AWS profile to import from'), { kind: 'invalid_profile' });
  if (region && !/^[a-z]{2}(-gov|-iso[a-z]?)?-[a-z]+-\d$/.test(region)) throw Object.assign(new Error('That is not an AWS region'), { kind: 'invalid_profile' });
  let config;
  try { config = await resolveAwsConfig(profile); } catch (error) {
    throw Object.assign(new Error(`The AWS profile: ${error.message}`), { kind: 'invalid_profile' });
  }
  const library = sdk();
  const client = new library.RDSClient({ ...config, region: region || config.region || 'us-east-1', maxAttempts: 2 });
  try {
    const [clusters, instances] = await Promise.all([
      paged(client, library.DescribeDBClustersCommand, 'DBClusters'),
      paged(client, library.DescribeDBInstancesCommand, 'DBInstances'),
    ]);
    const usedRegion = await client.config.region();
    const items = [
      ...clusters.map(cluster => ({
        kind: 'cluster',
        id: cluster.DBClusterIdentifier,
        // The ARN links the connection to the KUApps resource (#551).
        arn: cluster.DBClusterArn || null,
        // KUApps lists an Aurora cluster's instances, so their ARNs link to the connection too.
        memberArns: instances.filter(instance => instance.DBClusterIdentifier === cluster.DBClusterIdentifier).map(instance => instance.DBInstanceArn).filter(Boolean),
        engine: kuaEngineOf(cluster.Engine),
        rdsEngine: cluster.Engine,
        version: cluster.EngineVersion || null,
        status: cluster.Status || null,
        host: cluster.Endpoint || null,
        readerHost: cluster.ReaderEndpoint || null,
        port: cluster.Port || null,
        database: cluster.DatabaseName || null,
        masterUser: cluster.MasterUsername || null,
        iamAuth: Boolean(cluster.IAMDatabaseAuthenticationEnabled),
        public: (cluster.DBClusterMembers || []).length ? instances.some(instance => instance.DBClusterIdentifier === cluster.DBClusterIdentifier && instance.PubliclyAccessible) : Boolean(cluster.PubliclyAccessible),
        members: (cluster.DBClusterMembers || []).length,
        serverless: cluster.EngineMode === 'serverless' || Boolean(cluster.ServerlessV2ScalingConfiguration),
      })),
      ...instances.filter(instance => !instance.DBClusterIdentifier).map(instance => ({
        kind: 'instance',
        id: instance.DBInstanceIdentifier,
        arn: instance.DBInstanceArn || null,
        engine: kuaEngineOf(instance.Engine),
        rdsEngine: instance.Engine,
        version: instance.EngineVersion || null,
        status: instance.DBInstanceStatus || null,
        host: instance.Endpoint?.Address || null,
        readerHost: null,
        port: instance.Endpoint?.Port || null,
        database: instance.DBName || null,
        masterUser: instance.MasterUsername || null,
        iamAuth: Boolean(instance.IAMDatabaseAuthenticationEnabled),
        public: Boolean(instance.PubliclyAccessible),
        instanceClass: instance.DBInstanceClass || null,
      })),
    ];
    return { region: usedRegion, items, truncated: clusters.length >= MAX_ITEMS || instances.length >= MAX_ITEMS };
  } catch (error) {
    throw awsError(error);
  } finally {
    client.destroy();
  }
}

module.exports = { kuaEngineOf, listAwsDatabases };
