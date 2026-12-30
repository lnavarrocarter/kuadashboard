'use strict';

// Public on-demand prices of SageMaker instances (#215), from the price list
// files AWS publishes per region. Served by GET /sagemaker/prices, only when the
// user asks for them. Format of the files:
// https://docs.aws.amazon.com/awsaccountbilling/latest/aboutv2/using-the-aws-price-list-bulk-api-fetching-price-list-files-manually.html
//
// It is a plain download from a fixed host: no credentials, no AWS API and no
// Cost Explorer. The region is the only thing sent.
//
// A price is returned only when the file gives one clear value for that use and
// instance type. Anything missing or ambiguous is left out: there is no guess
// from other uses, other regions or EC2.

const HOST = 'https://pricing.us-east-1.amazonaws.com';
const OFFER = 'AmazonSageMaker';
const REGION = /^[a-z]{2}(?:-[a-z]+){1,3}-\d{1,2}$/;
const TIMEOUT_MS = 30_000;
const MAX_BYTES = 40 * 1024 * 1024; // us-east-1, one of the largest, was 5 MB in December 2026
const TTL_MS = 24 * 60 * 60 * 1000;
const MAX_REGIONS = 8; // in the cache
const MAX_DOWNLOADS = 2; // at a time, each of a different region: bounds the memory in use

/** What the usage type calls each use, between the region prefix and the instance type. */
const USES = {
  host: 'Host:',
  asyncInference: 'AsyncInf:',
  notebook: 'Notebk:',
  jupyterLab: 'Studio:JupyterLab-',
  codeEditor: 'Studio:CodeEditor-',
  kernelGateway: 'Studio:KernelGateway-',
  training: 'Train:',
  processing: 'Processing:',
  transform: 'Tsform:',
};
const USE_BY_LABEL = new Map(Object.entries(USES).map(([use, label]) => [label, use]));
// "USE1-Host:ml.g5.xlarge". The whole text must match, so variations of a use are not taken for it.
const USAGE_TYPE = new RegExp(`^[A-Za-z0-9]+-(${Object.values(USES).join('|')})(ml\\.[a-z0-9-]+\\.[a-z0-9-]+)$`);

function httpError(status, message) {
  return Object.assign(new Error(message), { status });
}

/** USD per hour of a product, or null unless it has a single flat hourly price. */
function hourlyPrice(offers) {
  const terms = Object.values(offers || {});
  if (terms.length !== 1) return null;
  const dimensions = Object.values(terms[0]?.priceDimensions || {});
  if (dimensions.length !== 1) return null;
  const { unit, beginRange, endRange, pricePerUnit } = dimensions[0] || {};
  if (unit !== 'Hrs' || beginRange !== '0' || endRange !== 'Inf') return null;
  const currencies = Object.keys(pricePerUnit || {});
  if (currencies.length !== 1 || currencies[0] !== 'USD') return null;
  const text = pricePerUnit.USD;
  if (typeof text !== 'string' || !/^\d+(\.\d+)?$/.test(text)) return null;
  const usd = Number(text);
  return Number.isFinite(usd) ? usd : null;
}

/** Reads a price list file: { region, publishedAt, rates: { use: { instanceType: USD per hour } } }. */
function parsePriceList(file, region) {
  if (file?.offerCode !== OFFER || !file.products || !file.terms?.OnDemand) {
    throw httpError(502, 'The AWS price list does not have the expected format');
  }
  const found = Object.fromEntries(Object.keys(USES).map(use => [use, new Map()]));
  for (const [sku, product] of Object.entries(file.products)) {
    const attributes = product?.attributes || {};
    if (product?.productFamily !== 'ML Instance' || attributes.servicecode !== OFFER) continue;
    if (attributes.regionCode !== region || attributes.operation !== 'RunInstance') continue;
    const [, label, type] = USAGE_TYPE.exec(attributes.usagetype || '') || [];
    if (!type) continue;
    const prices = found[USE_BY_LABEL.get(label)];
    const price = hourlyPrice(file.terms.OnDemand[sku]);
    // Two products for the same use and type must agree; if not, its price stays unknown.
    prices.set(type, prices.has(type) && prices.get(type) !== price ? null : price);
  }
  const rates = Object.fromEntries(Object.entries(found).map(([use, prices]) => [
    use, Object.fromEntries([...prices].filter(([, price]) => price !== null)),
  ]));
  if (!Object.values(rates).some(prices => Object.keys(prices).length)) {
    throw httpError(502, `The AWS price list has no recognizable SageMaker prices for ${region}`);
  }
  const published = new Date(file.publicationDate || NaN);
  return { region, publishedAt: Number.isNaN(published.getTime()) ? null : published.toISOString(), rates };
}

/** Body as text, giving up as soon as it goes over the limit. */
async function readLimited(response, maxBytes) {
  const tooLarge = () => httpError(502, 'The AWS price list is larger than expected');
  if (Number(response.headers.get('content-length')) > maxBytes) {
    await response.body?.cancel();
    throw tooLarge();
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body || []) {
    size += chunk.byteLength;
    if (size > maxBytes) throw tooLarge(); // leaving the loop cancels the download
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function download(region, { fetchImpl, timeoutMs, maxBytes }) {
  const source = `${HOST}/offers/v1.0/aws/${OFFER}/current/${region}/index.json`;
  let text;
  try {
    const response = await fetchImpl(source, {
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      await response.body?.cancel();
      // The file server answers 403 for a file that does not exist.
      if ([403, 404].includes(response.status)) throw httpError(404, `No public SageMaker price list was found for ${region}`);
      throw httpError(502, `The AWS price list answered ${response.status}`);
    }
    text = await readLimited(response, maxBytes);
  } catch (err) {
    if (err.status) throw err;
    if (err.name === 'TimeoutError' || err.name === 'AbortError') throw httpError(504, 'The AWS price list took too long to answer');
    throw httpError(502, 'The AWS price list could not be downloaded');
  }
  let file;
  try { file = JSON.parse(text); } catch { throw httpError(502, 'The AWS price list is not valid JSON'); }
  return { source, ...parsePriceList(file, region) };
}

/**
 * Reader with its own cache. Failures are not cached, and simultaneous requests for a region share one
 * download. Over `maxDownloads` regions at a time, the rest are refused (429) instead of waiting in line.
 */
function createPriceReader({
  fetchImpl = (...args) => fetch(...args), now = Date.now, ttlMs = TTL_MS, timeoutMs = TIMEOUT_MS, maxBytes = MAX_BYTES,
  maxRegions = MAX_REGIONS, maxDownloads = MAX_DOWNLOADS,
} = {}) {
  const cache = new Map();
  const pending = new Map();

  return async function sagemakerPrices(region) {
    if (typeof region !== 'string' || !REGION.test(region)) throw httpError(400, 'Invalid AWS region');
    const cached = cache.get(region);
    if (cached && cached.until > now()) return cached.value;
    cache.delete(region);
    if (!pending.has(region)) {
      if (pending.size >= maxDownloads) {
        throw httpError(429, 'KUA is already downloading the prices of other regions. Try again in a few seconds.');
      }
      pending.set(region, download(region, { fetchImpl, timeoutMs, maxBytes }).then(value => {
        cache.set(region, { value, until: now() + ttlMs });
        if (cache.size > maxRegions) cache.delete(cache.keys().next().value);
        return value;
      }).finally(() => pending.delete(region)));
    }
    return pending.get(region);
  };
}

module.exports = { createPriceReader, parsePriceList, sagemakerPrices: createPriceReader() };
