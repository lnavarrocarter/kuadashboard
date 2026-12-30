// What the SageMaker tab reads from GET /sagemaker (lib/awsSagemaker.js):
// { resources: { source: rows | null }, truncated: [source], unavailable: [...] }.
// A source that could not be read is null, and stays apart from an empty one.

/** Groups of the tab and the sources each one shows. Auto scaling is shown inside its endpoint. */
export const GROUPS = [
  { id: 'inference', sources: ['endpoints', 'inferenceComponents'] },
  { id: 'studio', sources: ['notebooks', 'apps', 'spaces', 'domains'] },
  { id: 'jobs', sources: ['trainingJobs', 'processingJobs', 'transformJobs'] },
  { id: 'models', sources: ['models', 'modelPackages'] },
]

/** Sources whose failures are told in a section: the endpoints also need the auto scaling. */
export const relatedSources = source => (source === 'endpoints' ? ['endpoints', 'autoscaling'] : [source])

export const isInService = row => row?.status === 'InService'

/** True when a value of the row, at any depth, has the text. Field names and nulls do not count. */
function matches(value, query) {
  const text = String(query || '').trim().toLowerCase()
  if (!text) return true
  if (value === null || value === undefined) return false
  if (typeof value === 'object') return Object.values(value).some(item => matches(item, text))
  return String(value).toLowerCase().includes(text)
}

/** Rows of a source that match the search; null when the source could not be read. */
export function sectionRows(data, source, query = '') {
  const rows = data?.resources?.[source]
  if (!rows) return null
  const found = rows.filter(row => matches(row, query))
  // What is on goes first; AWS already sends the newest first.
  if (source === 'notebooks' || source === 'apps') {
    return [...found.filter(isInService), ...found.filter(row => !isInService(row))]
  }
  return found
}

/** Every row the tab can show, for the counter of the toolbar. */
export function allRows(data, query = '') {
  return GROUPS.flatMap(group => group.sources).flatMap(source => sectionRows(data, source, query) || [])
}

export function issuesOf(data, source) {
  return (data?.unavailable || []).filter(issue => relatedSources(source).includes(issue.source))
}

/** Resources in service: a number, "100+" when the list is cut, null when it could not be read. */
export function inServiceCount(data, source) {
  const rows = data?.resources?.[source]
  if (!rows) return null
  const count = rows.filter(isInService).length
  return data.truncated?.includes(source) ? `${count}+` : count
}

/**
 * Auto scaling of what `match` selects: 'set' with its targets, 'none', or
 * 'unknown' when the targets could not be read or the list is cut.
 */
export function scalingOf(data, match) {
  const targets = data?.resources?.autoscaling
  if (!targets) return { state: 'unknown', targets: [] }
  const found = targets.filter(match)
  if (found.length) return { state: 'set', targets: found }
  return { state: data.truncated?.includes('autoscaling') ? 'unknown' : 'none', targets: [] }
}

const STATUS_CLASS = {
  InService: 'status-ok', Completed: 'status-ok', Approved: 'status-ok',
  Failed: 'status-err', OutOfService: 'status-err', Rejected: 'status-err', UpdateRollbackFailed: 'status-err',
  Delete_Failed: 'status-err', Update_Failed: 'status-err',
  Creating: 'status-warn', Updating: 'status-warn', SystemUpdating: 'status-warn', RollingBack: 'status-warn', Deleting: 'status-warn',
  Pending: 'status-warn', InProgress: 'status-warn', Stopping: 'status-warn', PendingManualApproval: 'status-warn',
}
export const statusClass = status => (Object.hasOwn(STATUS_CLASS, status ?? '') ? STATUS_CLASS[status] : 'text-dim')

/** Stable key: names repeat between Studio spaces, and versions of a model group may have no name. */
export function rowKey(row) {
  return [row.domainId, row.space, row.userProfile, row.type, row.group, row.version, row.id, row.name].map(value => value ?? '').join('|')
}
