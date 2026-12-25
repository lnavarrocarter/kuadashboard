'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { listAwsCaches, listGcpCaches } = require('./cacheImport');

const command = name => class { constructor(input) { this.name = name; this.input = input; } };

test('AWS: ElastiCache groups, serverless caches and MemoryDB clusters, with cluster mode, TLS and sign-in', async () => {
  const destroyed = [];
  const answers = {
    DescribeReplicationGroups: { ReplicationGroups: [
      { ReplicationGroupId: 'sessions', ARN: 'arn:aws:elasticache:eu-west-1:123456789012:replicationgroup:sessions', Engine: 'valkey', Status: 'available', ClusterEnabled: false, NodeGroups: [{ PrimaryEndpoint: { Address: 'sessions.abc.ng.0001.euw1.cache.amazonaws.com', Port: 6379 } }], TransitEncryptionEnabled: true, AuthTokenEnabled: true },
      { ReplicationGroupId: 'carts', Engine: 'redis', ClusterEnabled: true, ConfigurationEndpoint: { Address: 'carts.abc.clustercfg.euw1.cache.amazonaws.com', Port: 6380 }, UserGroupIds: ['ug-1'] },
    ] },
    DescribeServerlessCaches: { ServerlessCaches: [{ ServerlessCacheName: 'fast', Engine: 'valkey', FullEngineVersion: '8.0', Endpoint: { Address: 'fast-abc.serverless.euw1.cache.amazonaws.com', Port: 6379 } }] },
  };
  class ElastiCacheClient { async send(c) { return answers[c.name]; } destroy() { destroyed.push('ec'); } }
  class MemoryDBClient { async send() { throw Object.assign(new Error('not in region'), { name: 'AccessDeniedException' }); } destroy() { destroyed.push('md'); } }
  const result = await listAwsCaches({ profile: 'p', region: 'eu-west-1' }, {
    resolveAwsConfig: async () => ({ region: 'us-east-1', credentials: {} }),
    elasticache: () => ({ ElastiCacheClient, DescribeReplicationGroupsCommand: command('DescribeReplicationGroups'), DescribeServerlessCachesCommand: command('DescribeServerlessCaches') }),
    memorydb: () => ({ MemoryDBClient, DescribeClustersCommand: command('DescribeClusters') }),
  });
  assert.deepEqual(result.items.map(item => [item.kind, item.id, item.flavor, item.host.split('.')[0], item.port, item.mode, item.tls, item.auth]), [
    ['elasticache', 'sessions', 'valkey', 'sessions', 6379, 'standalone', true, 'token'],
    ['elasticache', 'carts', 'redis', 'carts', 6380, 'cluster', false, 'acl'],
    ['serverless', 'fast', 'valkey', 'fast-abc', 6379, 'cluster', true, 'none'],
  ]);
  assert.equal(result.items[0].arn, 'arn:aws:elasticache:eu-west-1:123456789012:replicationgroup:sessions');
  // MemoryDB failing (not offered in the region, or not allowed) hides only MemoryDB.
  assert.deepEqual(result.skipped, [{ service: 'memorydb', reason: 'forbidden' }]);
  assert.deepEqual(destroyed.sort(), ['ec', 'md']);
});

test('GCP: Memorystore for Redis with its private IP, TLS mode, AUTH and server CA', async () => {
  const urls = [];
  const result = await listGcpCaches({ profile: 'local:dev' }, {
    resolveGcpAuth: async () => ({ projectId: 'acme' }),
    gcpFetch: async url => { urls.push(url); return { instances: [
      { name: 'projects/acme/locations/europe-west1/instances/cache', redisVersion: 'REDIS_7_2', state: 'READY', locationId: 'europe-west1-b', host: '10.1.0.3', port: 6378, transitEncryptionMode: 'SERVER_AUTHENTICATION', authEnabled: true, serverCaCerts: [{ cert: 'CA-PEM' }] },
      { name: 'projects/acme/locations/us-central1/instances/plain', host: '10.2.0.4', port: 6379 },
    ] }; },
  });
  assert.equal(urls[0], 'https://redis.googleapis.com/v1/projects/acme/locations/-/instances?pageSize=500');
  assert.deepEqual(result.items.map(item => [item.id, item.host, item.port, item.tls, item.auth, item.ca]), [
    ['cache', '10.1.0.3', 6378, true, 'token', 'CA-PEM'],
    ['plain', '10.2.0.4', 6379, false, 'none', null],
  ]);
  await assert.rejects(listGcpCaches({ profile: 'x' }, { resolveGcpAuth: async () => ({ projectId: 'acme' }), gcpFetch: async () => { throw Object.assign(new Error('no'), { statusCode: 403 }); } }), { kind: 'forbidden' });
});
