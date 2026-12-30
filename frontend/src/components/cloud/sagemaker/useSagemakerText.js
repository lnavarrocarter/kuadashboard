import { useI18n } from '../../../composables/useI18n'
import { settings } from '../../../composables/useSettings'

/** Text of SageMaker values. What AWS did not report is "Unknown", never 0, "No" or a guess. */
export function useSagemakerText() {
  const { t } = useI18n()

  const orUnknown = value => (value ?? null) === null ? t('sagemaker.unknown') : String(value)

  function dateText(value) {
    return value ? new Date(value).toLocaleString(settings.lang === 'es' ? 'es-CL' : 'en-US', { dateStyle: 'medium', timeStyle: 'short' }) : '—'
  }

  /** A field that comes from the details of the row, which may be over the limit. */
  const missingText = row => t(row?.detail === 'not_read' ? 'sagemaker.notRead' : 'sagemaker.unknown')

  function flagText(value, row) {
    if (value === true) return t('ebs.yes')
    return value === false ? t('ebs.no') : missingText(row)
  }

  function instancesText(row) {
    if (!row.instances) return missingText(row)
    if (!row.instances.length) return t('sagemaker.serverless')
    const list = row.instances.map(item => `${item.count ?? '?'} × ${item.type || t('sagemaker.unknownType')}`)
    if (row.variants?.some(variant => variant.serverless)) list.push(t('sagemaker.serverless'))
    return list.join(', ')
  }

  function scalingText({ state, targets }) {
    if (state !== 'set') return t(state === 'none' ? 'sagemaker.scalingNone' : 'sagemaker.unknown')
    return targets.map(target => t('sagemaker.scalingRange', { min: orUnknown(target.min), max: orUnknown(target.max) })).join(', ')
  }

  const usdText = value => new Intl.NumberFormat(settings.lang === 'es' ? 'es-CL' : 'en-US', {
    style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 4,
  }).format(value)

  /** Cost of a row (pricing.js): null when it is off. */
  function costText(cost) {
    if (!cost) return '—'
    if (!cost.known) return t('sagemaker.unknown')
    return cost.unknown ? t('sagemaker.costPartial', { usd: usdText(cost.usd) }) : usdText(cost.usd)
  }

  return { costText, dateText, flagText, instancesText, orUnknown, scalingText, usdText }
}
