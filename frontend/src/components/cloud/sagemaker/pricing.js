// Compute cost per hour of what is in service, at the public on-demand prices of
// GET /sagemaker/prices (lib/awsSagemakerPricing.js): { rates: { use: { type: USD per hour } } }.
// What has no price, count or known state is counted as unknown, never as zero.
import { isInService } from './inventory'

/** Sources with an estimate. Jobs are left out: their state does not say whether they are billed yet. */
export const PRICED_SOURCES = ['endpoints', 'notebooks', 'apps']

const UNKNOWN = { usd: 0, known: 0, unknown: 1 }
const NO_RATES = {}

const add = (a, b) => ({ usd: a.usd + b.usd, known: a.known + b.known, unknown: a.unknown + b.unknown })

function instanceCost(prices, type, count) {
  if (!Number.isInteger(count) || count < 0) return UNKNOWN
  if (count === 0) return { usd: 0, known: 1, unknown: 0 }
  const price = Object.hasOwn(prices || NO_RATES, type ?? '') ? prices[type] : null
  return Number.isFinite(price) ? { usd: price * count, known: 1, unknown: 0 } : UNKNOWN
}

/** Its instances only: inference components run on them, and serverless has no price per hour on. */
function endpointCost(row, rates) {
  // Without knowing whether it is asynchronous, there is no telling which price applies.
  const prices = { true: rates.asyncInference, false: rates.host }[row.asyncInference]
  const variants = [...(row.variants || []), ...(row.shadowVariants || [])]
  if (!variants.length) return UNKNOWN
  return variants
    .map(variant => (variant.serverless ? UNKNOWN : instanceCost(prices, variant.instanceType, variant.currentCount)))
    .reduce(add)
}

const singleCost = (row, prices) => (row.instances?.length === 1 ? instanceCost(prices, row.instances[0].type, row.instances[0].count) : UNKNOWN)

function appPrices(type, rates) {
  if (type === 'JupyterLab') return rates.jupyterLab
  if (type === 'CodeEditor') return rates.codeEditor
  return type === 'KernelGateway' ? rates.kernelGateway : null
}

/**
 * Kernel apps (Studio Classic) of one user and instance type may share the instance: only the first
 * one is priced and the others are unknown, not zero, since they may also have their own.
 * https://docs.aws.amazon.com/sagemaker/latest/dg/notebooks-usage-metering.html
 * https://docs.aws.amazon.com/whitepapers/latest/sagemaker-studio-admin-best-practices/multiple-domains-and-shared-spaces.html
 */
function kernelInstance(row) {
  if (row.type !== 'KernelGateway') return null
  return JSON.stringify([row.domainId, row.space, row.userProfile, row.instances?.[0]?.type])
}

function rowCost(source, row, rates, seen) {
  // Off for certain: no compute cost to show.
  if ((source === 'notebooks' && row.status === 'Stopped') || (source === 'apps' && row.status === 'Deleted')) return null
  if (!isInService(row)) return UNKNOWN
  if (source === 'endpoints') return endpointCost(row, rates)
  if (source === 'notebooks') return singleCost(row, rates.notebook)
  const shared = kernelInstance(row)
  if (shared && seen.has(shared)) return UNKNOWN
  if (shared) seen.add(shared)
  return singleCost(row, appPrices(row.type, rates))
}

/**
 * { rows: Map(row → { usd, known, unknown } | null when off), usd, known, unknown, incomplete }.
 * `usd` adds only what is known; `incomplete` says that the real total may be higher.
 */
export function estimateCost(data, rates) {
  const rows = new Map()
  const seen = new Set()
  let total = { usd: 0, known: 0, unknown: 0 }
  let incomplete = false
  for (const source of PRICED_SOURCES) {
    const items = data?.resources?.[source]
    if (!items || data.truncated?.includes(source)) incomplete = true
    for (const row of items || []) {
      const cost = rowCost(source, row, rates || NO_RATES, seen)
      rows.set(row, cost)
      if (cost) total = add(total, cost)
    }
  }
  return { rows, ...total, incomplete: incomplete || total.unknown > 0 }
}
