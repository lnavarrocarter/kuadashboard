/**
 * The engine of each database connection (mysql, postgres, redis), from the local API's list of
 * connections (no database call). MongoDB (#548) has databases and collections. The Databases sidebar, the view of a connection and the
 * workspace tree pick what to show by it: a Redis connection has keys, not schemas (#547).
 */
import { reactive } from 'vue'
import { api } from './useApi'

const engines = reactive({})
// The cloud resources each connection was imported from (#551): its id and name by ARN or GCP key.
const links = reactive({})
let pending = null

/** Reads the list again; concurrent callers share one request. */
export function refreshDatabaseEngines() {
  if (pending) return pending
  pending = api('GET', '/api/cloud/mysql/connections')
    .then(data => {
      const seen = new Set()
      for (const key of Object.keys(links)) delete links[key]
      for (const connection of data?.connections || []) {
        engines[connection.id] = connection.engine || 'mysql'
        seen.add(connection.id)
        for (const resource of connection.cloudResources || []) (links[resource] ||= []).push({ id: connection.id, name: connection.name })
      }
      for (const id of Object.keys(engines)) if (!seen.has(id)) delete engines[id]
    })
    .catch(() => {})
    .finally(() => { pending = null })
  return pending
}

/** The engine of a connection, or '' while it is not known yet. */
export const databaseEngineOf = id => engines[id] || ''

export const isRedisEngine = engine => engine === 'redis' || engine === 'valkey'
// MongoDB, Atlas and DocumentDB (#548): databases and collections, no SQL.
export const isMongoEngine = engine => engine === 'mongo'
// SQLite files (#549): SQL, one schema, read-only for now.
export const isSqliteEngine = engine => engine === 'sqlite'
// DynamoDB tables of an AWS profile (#550): tables and indexes, no SQL.
export const isDynamoEngine = engine => engine === 'dynamodb'
// Firestore databases of a GCP profile (#550): collections and indexes, no SQL.
export const isFirestoreEngine = engine => engine === 'firestore'
// SQL Server, Azure SQL and RDS for SQL Server (#627): SQL, schemas and T-SQL.
export const isMssqlEngine = engine => engine === 'mssql'

/**
 * The database connections linked to a KUApps resource (#551): those imported from its ARN (RDS
 * instance, Aurora cluster or member, ElastiCache, MemoryDB) or its GCP key (Cloud SQL).
 */
export function databaseConnectionsFor(resource = {}) {
  const found = new Map()
  for (const identifier of [resource.nativeIdentifier, resource.arn, resource.key, resource.discoveryKey]) {
    for (const connection of links[String(identifier || '')] || []) found.set(connection.id, connection)
  }
  return [...found.values()]
}

export function useDatabaseEngines() {
  return { engines, refresh: refreshDatabaseEngines, engineOf: databaseEngineOf }
}
