import { useI18n } from '../../../composables/useI18n'
import { useSagemakerText } from '../sagemaker/useSagemakerText'

/** Text of the accelerated inventory. What was not read is "Unknown" or "Not checked", never 0. */
export function useAcceleratorText() {
  const { t } = useI18n()
  const { dateText, orUnknown } = useSagemakerText()

  /** 0.125 → "1/8" */
  function fractionText(size) {
    const parts = 1 / size
    return Number.isInteger(parts) ? `1/${parts}` : String(size)
  }

  /** Accelerators of one instance: "4 × NVIDIA A10G · 96 GiB", or "1 × 1/8 of NVIDIA L4". */
  function acceleratorText(item) {
    if (!item || item.status === 'unknown') return t('accel.unknownAccelerator')
    if (item.status === 'none') return t('accel.noAccelerator')
    const chip = item.model ? [item.vendor, item.model].filter(Boolean).join(' ') : t(`accel.kind.${item.kind || 'other'}`)
    const amount = item.partitionSize != null
      ? t('accel.partition', { n: item.partitionCount ?? '?', size: fractionText(item.partitionSize), chip })
      : `${item.deviceCount ?? '?'} × ${chip}`
    const cores = item.coreCount ? t('accel.cores', { n: item.coreCount }) : null
    const memory = item.memoryMiB ? `${Number((item.memoryMiB / 1024).toFixed(1))} GiB` : null
    return [amount, cores, memory].filter(Boolean).join(' · ')
  }

  /** Whole devices and fractions of one kind, kept apart. */
  function kindTotal(kind, bucket) {
    const partitions = Object.entries(bucket.partitions || {}).map(([size, n]) => `${n} × ${fractionText(Number(size))}`)
    const whole = bucket.devices > 0 || (!partitions.length && bucket.complete) ? [String(bucket.devices)] : []
    const amount = [...whole, ...partitions].join(' + ') || t('sagemaker.unknown')
    // Instances of an unknown count are left out of the sum, so a 0 may not be one.
    const n = bucket.instances || bucket.complete ? bucket.instances : '?'
    return t('accel.kindTotal', { kind: t(`accel.kind.${kind}`), amount, n })
  }

  /** One line for the summary of a source. An incomplete one says so, and an empty incomplete one is unknown. */
  function summaryText(summary) {
    if (!summary) return null
    const parts = Object.entries(summary.byKind || {}).map(([kind, bucket]) => kindTotal(kind, bucket))
    if (summary.unknown?.instances) parts.push(t('accel.unknownInstances', { n: summary.unknown.instances }))
    const what = t(`accel.counts.${summary.counts}`)
    if (!parts.length) return t(summary.complete ? 'accel.summaryNone' : 'accel.summaryUnknown', { what })
    return t(summary.complete ? 'accel.summary' : 'accel.summaryIncomplete', { what, parts: parts.join(', ') })
  }

  /** EC2 instances of a node group or reservation; null when EC2 was not read in full with it. */
  const linkedText = linked => (linked ? t('accel.linked', { running: linked.running, total: linked.total }) : t('accel.notChecked'))

  /** Used capacity is only told for an active reservation: before it starts there is nothing to tell. */
  function usedText(row) {
    if (row.usedInstances != null) return String(row.usedInstances)
    return row.state === 'active' ? t('sagemaker.unknown') : '—'
  }

  function endText({ endsAt, endType } = {}) {
    if (endsAt) return dateText(endsAt)
    return t(endType === 'unlimited' ? 'accel.noEnd' : 'sagemaker.unknown')
  }

  function endAlert({ alert, daysLeft } = {}) {
    if (alert === 'ended') return t('accel.endPassed')
    if (alert !== 'expires_soon') return null
    return daysLeft ? t('accel.daysLeft', { n: daysLeft }) : t('accel.lessThanDay')
  }

  const instancesText = row => (row.instances
    ? row.instances.map(item => `${item.count ?? '?'} × ${item.type || t('sagemaker.unknownType')}`).join(', ')
    : t(row.detail === 'not_read' ? 'sagemaker.notRead' : 'sagemaker.unknown'))

  /** A failure to read. For a missing permission the raw AWS text goes only to the access request. */
  function issueText(issue) {
    const what = t(issue.resource ? `sagemaker.source.${issue.resource}` : `accel.source.${issue.source}`)
    const stage = ['nodegroups', 'detail'].includes(issue.stage) ? issue.stage : 'list'
    const outcome = issue.error?.kind === 'denied' ? 'Denied' : 'Failed'
    return t(`accel.issue.${stage}${outcome}`, { what, n: issue.affected ?? '?', message: issue.error?.message || '' })
  }

  return { acceleratorText, dateText, endAlert, endText, instancesText, issueText, linkedText, orUnknown, summaryText, usedText }
}
