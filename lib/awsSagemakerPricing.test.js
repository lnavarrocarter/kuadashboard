'use strict';

// Synthetic price list files and a fake fetch: nothing is downloaded.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPriceReader, parsePriceList } = require('./awsSagemakerPricing');

const REGION = 'us-east-1';

const dimension = (usd, extra = {}) => ({ unit: 'Hrs', beginRange: '0', endRange: 'Inf', pricePerUnit: { USD: usd }, ...extra });
const term = (...dimensions) => ({ priceDimensions: Object.fromEntries(dimensions.map((item, index) => [`d${index}`, item])) });

/** entries: [usagetype, price or terms, attributes, product fields] */
function priceList(entries, extra = {}) {
  const products = {};
  const OnDemand = {};
  entries.forEach(([usagetype, price, attributes = {}, product = {}], index) => {
    const sku = `SKU${index}`;
    products[sku] = {
      sku,
      productFamily: 'ML Instance',
      attributes: { servicecode: 'AmazonSageMaker', regionCode: REGION, operation: 'RunInstance', usagetype, ...attributes },
      ...product,
    };
    if (price !== undefined) OnDemand[sku] = typeof price === 'string' ? { t: term(dimension(price)) } : price;
  });
  return { offerCode: 'AmazonSageMaker', publicationDate: '2026-12-29T00:00:00Z', products, terms: { OnDemand }, ...extra };
}

const HOST_PRICE = ['USE1-Host:ml.g5.xlarge', '1.4080000000', { instanceType: 'ml.g5.xlarge-Hosting' }];
const ok = (file = priceList([HOST_PRICE])) => new Response(typeof file === 'string' ? file : JSON.stringify(file));

test('each use has its own price, matched by the usage type', () => {
  const { region, publishedAt, rates } = parsePriceList(priceList([
    HOST_PRICE,
    ['USE1-AsyncInf:ml.g5.xlarge', '1.4080000000'],
    ['USE1-Notebk:ml.t3.medium', '0.0500000000'],
    ['USE1-Studio:JupyterLab-ml.t3.medium', '0.0500000000'],
    ['USE1-Studio:CodeEditor-ml.t3.medium', '0.0500000000'],
    ['USE1-Studio:KernelGateway-ml.g5.xlarge', '1.4100000000'],
    ['USE1-Train:ml.g5.xlarge', '1.4080000000'],
    ['USE1-Processing:ml.m5.xlarge', '0.2300000000'],
    ['USE1-Tsform:ml.m5.xlarge', '0.2400000000'],
  ]), REGION);
  assert.equal(region, REGION);
  assert.equal(publishedAt, '2026-12-29T00:00:00.000Z');
  assert.deepEqual(rates, {
    host: { 'ml.g5.xlarge': 1.408 },
    asyncInference: { 'ml.g5.xlarge': 1.408 },
    notebook: { 'ml.t3.medium': 0.05 },
    jupyterLab: { 'ml.t3.medium': 0.05 },
    codeEditor: { 'ml.t3.medium': 0.05 },
    kernelGateway: { 'ml.g5.xlarge': 1.41 },
    training: { 'ml.g5.xlarge': 1.408 },
    processing: { 'ml.m5.xlarge': 0.23 },
    transform: { 'ml.m5.xlarge': 0.24 },
  });
});

test('products of other regions, families, operations or uses are ignored', () => {
  const { rates } = parsePriceList(priceList([
    HOST_PRICE,
    ['USE1-Host:ml.a.large', '1', { regionCode: 'us-east-2' }],
    ['USE1-Host:ml.b.large', '1', { operation: 'Other' }],
    ['USE1-Host:ml.c.large', '1', { servicecode: 'AmazonEC2' }],
    ['USE1-Host:ml.d.large', '1', {}, { productFamily: 'ML Storage' }],
    ['USE1-Reserved-Host:ml.e.large', '1'],
    ['USE1-Host:ml.f.large-Other', '1'],
    ['USE1-Host:ml.g.large.extra', '1'],
    [undefined, '1'],
  ]), REGION);
  assert.deepEqual(rates.host, { 'ml.g5.xlarge': 1.408 });
});

test('a price that is not a single flat hourly USD value stays unknown', () => {
  const bad = {
    'no terms': undefined,
    'two terms': { a: term(dimension('1')), b: term(dimension('1')) },
    'two dimensions': { a: term(dimension('1'), dimension('2')) },
    'other unit': { a: term(dimension('1', { unit: 'Seconds' })) },
    'tier start': { a: term(dimension('1', { beginRange: '10' })) },
    'tier end': { a: term(dimension('1', { endRange: '100' })) },
    'other currency': { a: term(dimension('1', { pricePerUnit: { CNY: '1' } })) },
    'two currencies': { a: term(dimension('1', { pricePerUnit: { USD: '1', CNY: '7' } })) },
    'empty price': { a: term(dimension('')) },
    'not a number': { a: term(dimension('Infinity')) },
    'negative': { a: term(dimension('-1')) },
  };
  for (const [name, terms] of Object.entries(bad)) {
    const { rates } = parsePriceList(priceList([HOST_PRICE, ['USE1-Host:ml.x.large', terms]]), REGION);
    assert.deepEqual(rates.host, { 'ml.g5.xlarge': 1.408 }, name);
  }
});

test('repeated products must agree, whatever their order', () => {
  const type = 'USE1-Host:ml.x.large';
  const hostOf = (...prices) => parsePriceList(priceList([HOST_PRICE, ...prices.map(price => [type, price])]), REGION).rates.host['ml.x.large'];
  assert.equal(hostOf('2', '2.0'), 2);
  assert.equal(hostOf('2', '3'), undefined);
  assert.equal(hostOf('2', '3', '2'), undefined);
  assert.equal(hostOf('2', undefined), undefined);
  assert.equal(hostOf(undefined, '2'), undefined);
});

test('a file of another offer, or without usable prices, is an error', () => {
  for (const file of [null, {}, priceList([HOST_PRICE], { offerCode: 'AmazonEC2' }), priceList([HOST_PRICE], { terms: {} }), priceList([])]) {
    assert.throws(() => parsePriceList(file, REGION), { status: 502 });
  }
  assert.equal(parsePriceList(priceList([HOST_PRICE], { publicationDate: 'soon' }), REGION).publishedAt, null);
});

test('only the region is sent, to a fixed address, without following redirects', async () => {
  const calls = [];
  const read = createPriceReader({ fetchImpl: async (...args) => { calls.push(args); return ok(); } });
  const { source } = await read(REGION);
  const [[url, options]] = calls;
  assert.equal(url, 'https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonSageMaker/current/us-east-1/index.json');
  assert.equal(source, url);
  assert.equal(options.redirect, 'error');
  assert.equal(options.credentials, 'omit');
  assert.deepEqual(options.headers, { Accept: 'application/json' });
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.body, undefined);
});

test('a region with another format is refused before any request', async () => {
  let calls = 0;
  const read = createPriceReader({ fetchImpl: async () => { calls += 1; return ok(); } });
  for (const region of [undefined, null, '', 'US-EAST-1', 'us-east-1/../..', '../us-east-1', 'us-east-1?x=1', 'us-east-1\n', '@evil.example', 'us-east', [REGION]]) {
    await assert.rejects(read(region), { status: 400 }, String(region));
  }
  assert.equal(calls, 0);
});

test('prices are kept for a day and simultaneous requests share one download', async () => {
  let calls = 0;
  let time = 1000;
  const read = createPriceReader({ fetchImpl: async () => { calls += 1; return ok(); }, now: () => time });
  await Promise.all([read(REGION), read(REGION)]);
  assert.equal(calls, 1);
  time += 23 * 60 * 60 * 1000;
  await read(REGION);
  assert.equal(calls, 1);
  time += 2 * 60 * 60 * 1000;
  await read(REGION);
  assert.equal(calls, 2);
});

test('the cache has a limit of regions', async () => {
  const calls = [];
  const read = createPriceReader({
    maxRegions: 1,
    fetchImpl: async url => {
      const region = url.split('/').at(-2);
      calls.push(region);
      return ok(priceList([['X-Host:ml.g5.xlarge', '1', { regionCode: region }]]));
    },
  });
  for (const region of [REGION, 'us-gov-west-1', 'us-gov-west-1', REGION]) await read(region);
  assert.deepEqual(calls, [REGION, 'us-gov-west-1', REGION]);
});

test('by default two regions download at a time; another one is refused until one ends', async () => {
  const answers = new Map();
  const calls = [];
  const read = createPriceReader({
    fetchImpl: url => new Promise((resolve, reject) => {
      const region = url.split('/').at(-2);
      calls.push(region);
      answers.set(region, { reject, resolve: () => resolve(ok(priceList([['X-Host:ml.g5.xlarge', '1', { regionCode: region }]]))) });
    }),
  });
  const first = read(REGION);
  const second = read('us-east-2');
  await assert.rejects(read('us-west-2'), { status: 429, message: /Try again/ });
  // A region that is already downloading is still shared at the limit.
  const shared = read(REGION);
  assert.deepEqual(calls, [REGION, 'us-east-2']);

  answers.get(REGION).resolve();
  assert.equal(await first, await shared);
  // The place is free again, and a region in the cache needs none.
  const third = read('us-west-2');
  assert.equal((await read(REGION)).region, REGION);
  await assert.rejects(read('eu-west-1'), { status: 429 });

  // A download that fails frees its place too.
  answers.get('us-east-2').reject(new TypeError('fetch failed'));
  await assert.rejects(second, { status: 502 });
  const fourth = read('eu-west-1');
  answers.get('us-west-2').resolve();
  answers.get('eu-west-1').resolve();
  assert.deepEqual([(await third).region, (await fourth).region], ['us-west-2', 'eu-west-1']);
  assert.deepEqual(calls, [REGION, 'us-east-2', 'us-west-2', 'eu-west-1']);
});

test('failures have a clear status and are not cached', async () => {
  const failures = [
    [() => new Response('', { status: 403 }), 404],
    [() => new Response('', { status: 404 }), 404],
    [() => new Response('', { status: 500 }), 502],
    [() => ok('<html>'), 502],
    [() => { throw new TypeError('fetch failed: redirect'); }, 502],
    [() => { throw new DOMException('late', 'TimeoutError'); }, 504],
  ];
  let answer;
  const read = createPriceReader({ fetchImpl: async () => answer() });
  for (const [failure, status] of failures) {
    answer = failure;
    await assert.rejects(read(REGION), { status });
  }
  answer = () => ok();
  assert.equal((await read(REGION)).rates.host['ml.g5.xlarge'], 1.408);
});

test('a download over the size limit is cut, declared or not', async () => {
  const declared = createPriceReader({ maxBytes: 10, fetchImpl: async () => new Response('x', { headers: { 'content-length': '11' } }) });
  await assert.rejects(declared(REGION), { status: 502, message: /larger/ });

  let cancelled = false;
  const endless = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(8)); },
    cancel() { cancelled = true; },
  });
  const undeclared = createPriceReader({ maxBytes: 10, fetchImpl: async () => new Response(endless) });
  await assert.rejects(undeclared(REGION), { status: 502, message: /larger/ });
  assert.equal(cancelled, true);
});

test('a server that does not answer is given up on', async () => {
  // Keeps the process alive: the timer of AbortSignal.timeout does not.
  const alive = setTimeout(() => {}, 5000);
  const read = createPriceReader({
    timeoutMs: 10,
    fetchImpl: (url, { signal }) => new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }),
  });
  try { await assert.rejects(read(REGION), { status: 504 }); } finally { clearTimeout(alive); }
});
