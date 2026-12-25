'use strict';
/**
 * lib/dynamodb/reads.js
 * Level 1 reads of a DynamoDB connection (#550): the region's tables with their keys, indexes,
 * capacity, TTL and point-in-time recovery, from calls DynamoDB does not bill (lib/dynamodb/client.js).
 * Never an item: item counts and sizes are the ones DynamoDB updates about every six hours.
 *
 * Each table's own calls are guarded, so a table the profile may not describe shows why without
 * hiding the others. DescribeTable runs a few at a time to stay under the control-plane limits.
 */

const MAX_TABLES = 500;
const CONCURRENCY = 4;

/** Runs fn over items, a few at a time, in order. */
async function mapLimited(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index], index);
    }
  });
  await Promise.all(workers);
  return out;
}

const reasonOf = error => (error?.kind === 'forbidden' ? 'forbidden' : error?.kind === 'unsupported' ? 'not_supported' : error?.kind === 'not_found' ? 'not_found' : 'failed');
const num = value => (value === undefined || value === null ? null : Number(value));

function keysOf(schema = [], definitions = []) {
  const types = new Map(definitions.map(item => [item.AttributeName, item.AttributeType]));
  const of = kind => schema.find(item => item.KeyType === kind);
  const shape = item => (item ? { name: item.AttributeName, type: types.get(item.AttributeName) || null } : null);
  return { partition: shape(of('HASH')), sort: shape(of('RANGE')) };
}

function capacityOf(throughput, billing) {
  if (billing === 'PAY_PER_REQUEST') return { mode: 'on-demand', read: null, write: null };
  return { mode: 'provisioned', read: num(throughput?.ReadCapacityUnits), write: num(throughput?.WriteCapacityUnits) };
}

function indexOf(index, kind, definitions, billing) {
  return {
    name: index.IndexName,
    kind,
    ...keysOf(index.KeySchema, definitions),
    projection: index.Projection?.ProjectionType || null,
    // INCLUDE lists the attribute names it copies; names, never values.
    ...(index.Projection?.NonKeyAttributes?.length ? { included: index.Projection.NonKeyAttributes.slice(0, 50) } : {}),
    status: index.IndexStatus || null,
    items: num(index.ItemCount),
    sizeBytes: num(index.IndexSizeBytes),
    ...(kind === 'global' ? { capacity: capacityOf(index.ProvisionedThroughput, billing) } : {}),
  };
}

/** One table as KUA shows it, from DescribeTable's answer. */
function tableOf(table) {
  const definitions = table.AttributeDefinitions || [];
  const billing = table.BillingModeSummary?.BillingMode || (table.ProvisionedThroughput?.ReadCapacityUnits ? 'PROVISIONED' : 'PAY_PER_REQUEST');
  return {
    name: table.TableName,
    status: table.TableStatus || null,
    items: num(table.ItemCount),
    sizeBytes: num(table.TableSizeBytes),
    createdAt: table.CreationDateTime ? new Date(table.CreationDateTime).toISOString() : null,
    ...keysOf(table.KeySchema, definitions),
    capacity: capacityOf(table.ProvisionedThroughput, billing),
    tableClass: table.TableClassSummary?.TableClass || 'STANDARD',
    deletionProtection: Boolean(table.DeletionProtectionEnabled),
    stream: table.StreamSpecification?.StreamEnabled ? table.StreamSpecification.StreamViewType || 'enabled' : null,
    encryption: table.SSEDescription?.SSEType || 'AWS_OWNED',
    replicas: (table.Replicas || []).map(replica => replica.RegionName).filter(Boolean),
    globalIndexes: (table.GlobalSecondaryIndexes || []).map(index => indexOf(index, 'global', definitions, billing)),
    localIndexes: (table.LocalSecondaryIndexes || []).map(index => indexOf(index, 'local', definitions, billing)),
  };
}

async function listTableNames(call) {
  const names = [];
  let start;
  do {
    const page = await call('ListTables', { Limit: 100, ...(start ? { ExclusiveStartTableName: start } : {}) });
    names.push(...(page.TableNames || []));
    start = page.LastEvaluatedTableName;
  } while (start && names.length <= MAX_TABLES);
  return { names: names.slice(0, MAX_TABLES), truncated: names.length > MAX_TABLES || Boolean(start) };
}

/** Backups and TTL of a table: { pitr, ttl } with null when the call is not available. */
async function protectionOf(call, name) {
  const pitr = await call('DescribeContinuousBackups', { TableName: name })
    .then(answer => ({ available: true, enabled: answer.ContinuousBackupsDescription?.PointInTimeRecoveryDescription?.PointInTimeRecoveryStatus === 'ENABLED', days: num(answer.ContinuousBackupsDescription?.PointInTimeRecoveryDescription?.RecoveryPeriodInDays) }))
    .catch(error => ({ available: false, reason: reasonOf(error) }));
  const ttl = await call('DescribeTimeToLive', { TableName: name })
    .then(answer => ({ available: true, enabled: answer.TimeToLiveDescription?.TimeToLiveStatus === 'ENABLED', attribute: answer.TimeToLiveDescription?.AttributeName || null }))
    .catch(error => ({ available: false, reason: reasonOf(error) }));
  return { pitr, ttl };
}

async function readOverview(session) {
  return session(async (call, server) => {
    const { names, truncated } = await listTableNames(call);
    const tables = await mapLimited(names, CONCURRENCY, async name => {
      try {
        const { Table } = await call('DescribeTable', { TableName: name });
        return { ...tableOf(Table), ...(await protectionOf(call, name)) };
      } catch (error) {
        return { name, available: false, reason: reasonOf(error), error: error.message };
      }
    });
    const described = tables.filter(table => table.available !== false);
    return {
      server,
      tables: { available: true, truncated, items: tables },
      totals: {
        tables: tables.length,
        items: described.reduce((sum, table) => sum + (table.items || 0), 0),
        sizeBytes: described.reduce((sum, table) => sum + (table.sizeBytes || 0), 0),
        onDemand: described.filter(table => table.capacity.mode === 'on-demand').length,
      },
    };
  });
}

/** One table in full: its keys, attribute definitions, indexes, capacity and protection. */
async function readTable(session, name) {
  if (typeof name !== 'string' || !/^[\w.-]{3,255}$/.test(name)) throw Object.assign(new Error('That is not a DynamoDB table name'), { kind: 'invalid_schema' });
  return session(async (call, server) => {
    const { Table } = await call('DescribeTable', { TableName: name });
    return {
      server,
      schema: name,
      table: {
        ...tableOf(Table),
        attributes: (Table.AttributeDefinitions || []).map(item => ({ name: item.AttributeName, type: item.AttributeType })),
        ...(await protectionOf(call, name)),
      },
    };
  });
}

/** The account's capacity limits in the region and the tables that are not ACTIVE. */
async function readHealth(session) {
  return session(async (call, server) => {
    const limits = await call('DescribeLimits', {})
      .then(answer => ({
        available: true,
        accountRead: num(answer.AccountMaxReadCapacityUnits),
        accountWrite: num(answer.AccountMaxWriteCapacityUnits),
        tableRead: num(answer.TableMaxReadCapacityUnits),
        tableWrite: num(answer.TableMaxWriteCapacityUnits),
      }))
      .catch(error => ({ available: false, reason: reasonOf(error), error: error.message }));
    return { server, limits };
  });
}

module.exports = { MAX_TABLES, mapLimited, readHealth, readOverview, readTable, tableOf };
