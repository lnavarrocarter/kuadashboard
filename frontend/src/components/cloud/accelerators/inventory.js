// What the accelerators tab reads from GET /accelerators (lib/awsAcceleratedInventory.js):
// { region, sources: { name: { status, readAt, truncated, items | null, excluded, summary } },
//   instanceTypes, unavailable: [...] }. The sources overlap, so nothing here adds one to another.
import { statusClass } from '../sagemaker/inventory'

export const SOURCES = ['ec2', 'reservations', 'eks', 'sagemaker']
/** Value of the filters for what KUA or AWS could not tell. */
export const UNKNOWN = 'unknown'
// Keys, not quoted names: lucideIcons.test.js reads a quoted icon name as an icon to bundle.
const KIND_ORDER = Object.keys({ gpu: 0, trainium: 0, inferentia: 0, other: 0, unknown: 0 })

/** Accelerators of a row, one per instance type it has or declares. */
export function acceleratorsOf(source, row) {
  if (source === 'eks') return row.accelerators || []
  if (source === 'sagemaker') return (row.instances || []).map(instance => instance.accelerator)
  return row.accelerator ? [row.accelerator] : []
}

/** Kinds of accelerator of a row. 'unknown' goes next to the known ones when a type could not be told. */
export function kindsOf(source, row) {
  const list = acceleratorsOf(source, row)
  const kinds = new Set(list.filter(item => item.status === 'accelerated').map(item => item.kind || UNKNOWN))
  if (row.acceleratorStatus === UNKNOWN || list.some(item => item.status === UNKNOWN)) kinds.add(UNKNOWN)
  return [...kinds]
}

/** State as AWS names it, or 'unknown'. */
export const stateOf = row => row.state || row.status || UNKNOWN

function textsOf(source, row) {
  return [
    row.id, row.name, row.arn, row.instanceType, ...(row.instanceTypes || []), ...(row.instances || []).map(instance => instance.type),
    row.state, row.status, row.availabilityZone, row.lifecycle, row.capacityReservationId, row.ownerId, row.type, row.capacityType,
    row.cluster, ...(row.clusters || []), row.nodegroup, row.resource,
    ...acceleratorsOf(source, row).flatMap(item => [item.vendor, item.model, item.kind]),
  ].filter(Boolean)
}

/** Rows of a source that match the filters; null when the source could not be read. */
export function filteredRows(data, source, { query = '', kind = '', state = '' } = {}) {
  const rows = data?.sources?.[source]?.items
  if (!rows) return null
  const text = query.trim().toLowerCase()
  return rows.filter(row => (!kind || kindsOf(source, row).includes(kind))
    && (!state || stateOf(row) === state)
    && (!text || textsOf(source, row).some(value => String(value).toLowerCase().includes(text))))
}

const everyRow = data => SOURCES.flatMap(source => (data?.sources?.[source]?.items || []).map(row => [source, row]))

/** Only what the reading has, so that a filter never offers something that is not there. */
export function kindOptions(data) {
  const present = new Set(everyRow(data).flatMap(([source, row]) => kindsOf(source, row)))
  return KIND_ORDER.filter(kind => present.has(kind))
}
export const stateOptions = data => [...new Set(everyRow(data).map(([, row]) => stateOf(row)))].sort((a, b) => a.localeCompare(b))

export const issuesOf = (data, source) => (data?.unavailable || []).filter(issue => issue.source === source)
export const expiringCount = rows => (rows || []).filter(row => row.expiration?.alert === 'expires_soon').length

const STATE_CLASS = {
  running: 'status-ok', active: 'status-ok', ACTIVE: 'status-ok',
  pending: 'status-warn', stopping: 'status-warn', scheduled: 'status-warn', delayed: 'status-warn', CREATING: 'status-warn', UPDATING: 'status-warn', DELETING: 'status-warn',
  DEGRADED: 'status-err', CREATE_FAILED: 'status-err', DELETE_FAILED: 'status-err',
}
export const stateClass = state => (Object.hasOwn(STATE_CLASS, state ?? '') ? STATE_CLASS[state] : statusClass(state))

/** Names repeat between Studio users and between clusters. */
export function rowKey(row) {
  return [row.arn, row.id, row.resource, row.cluster, row.name, row.createdAt].map(value => value ?? '').join('|')
}
