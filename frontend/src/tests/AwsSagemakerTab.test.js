import { beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import AwsSagemakerTab from '../components/cloud/sagemaker/AwsSagemakerTab.vue'
import SagemakerEndpointDetail from '../components/cloud/sagemaker/SagemakerEndpointDetail.vue'
import { allRows, inServiceCount, scalingOf, sectionRows, statusClass } from '../components/cloud/sagemaker/inventory'
import { estimateCost } from '../components/cloud/sagemaker/pricing'
import { useAwsStore } from '../stores/useAwsStore'
import { settings } from '../composables/useSettings'

const ACCESS = { failedAction: 'sagemaker:ListApps', actions: ['sagemaker:ListApps', 'sagemaker:DescribeApp'], source: 'error', policy: {} }
const EMPTY = {
  endpoints: [], inferenceComponents: [], autoscaling: [], notebooks: [], apps: [], spaces: [], domains: [],
  trainingJobs: [], processingJobs: [], transformJobs: [], models: [], modelPackages: [],
}
const VARIANT = { modelName: null, instanceType: null, currentCount: null, desiredCount: null, serverless: null, managedScaling: null }

function inventory(resources = {}, extra = {}) {
  return { region: 'us-east-1', resources: { ...EMPTY, ...resources }, truncated: [], unavailable: [], requests: 12, ...extra }
}

const CHAT = {
  name: 'chat', status: 'InService', createdAt: '2026-01-02T03:04:05.000Z', updatedAt: null, detail: 'loaded',
  configName: 'chat-config', dataCapture: true, asyncInference: false, kmsKeyId: null,
  instances: [{ group: 'main', type: 'ml.g5.xlarge', count: 2 }],
  variants: [
    { ...VARIANT, name: 'main', modelName: 'llm', instanceType: 'ml.g5.xlarge', currentCount: 2, desiredCount: 3 },
    { ...VARIANT, name: 'burst', serverless: { memoryMb: 2048, maxConcurrency: 5, provisionedConcurrency: 1 } },
  ],
  shadowVariants: [],
}
const TARGET = {
  resourceId: 'endpoint/chat/variant/main', endpointName: 'chat', variantName: 'main', inferenceComponentName: null, dimension: 'd', min: 0, max: 4, suspended: null,
  policies: [{ name: 'invocations', metric: 'SageMakerVariantInvocationsPerInstance', targetValue: 70 }],
}

const LAB = { name: 'lab', status: 'InService', detail: 'loaded', instances: [{ group: null, type: 'ml.t3.medium', count: 1 }] }
// Synthetic prices: uses that cost the same in AWS differ here, to tell them apart.
const PRICES = {
  region: 'us-east-1', publishedAt: '2026-12-29T12:00:00.000Z',
  rates: {
    host: { 'ml.g5.xlarge': 1.408 }, asyncInference: { 'ml.g5.xlarge': 1.5 }, notebook: { 'ml.t3.medium': 0.05 },
    jupyterLab: { 'ml.t3.medium': 0.05 }, codeEditor: { 'ml.t3.medium': 0.06 }, kernelGateway: { 'ml.g5.xlarge': 1.41 },
  },
}
const json = (status, body) => ({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: async () => body, text: async () => JSON.stringify(body) })

const ModalStub = { name: 'AwsAccessRequestModal', props: ['show', 'access', 'message', 'identity'], template: '<div v-if="show" data-test="access-modal">{{ access.failedAction }}</div>' }
let store
const render = (props = {}) => mount(AwsSagemakerTab, { props, global: { stubs: { AwsAccessRequestModal: ModalStub } } })
const section = (wrapper, source) => wrapper.find(`[data-test="sagemaker-${source}"]`)
const openGroup = (wrapper, id) => wrapper.find(`[data-test="sagemaker-group-${id}"]`).trigger('click')

beforeEach(() => {
  setActivePinia(createPinia())
  settings.lang = 'en'
  store = useAwsStore()
  store.activeProfileId = 'p1'
})

describe('SageMaker endpoint in an application', () => {
  const ARN = 'arn:aws:sagemaker:us-east-1:123456789012:endpoint/chat'
  const SCOPE = { applicationId: 'app-1', profileId: 'p1', region: 'us-east-1' }
  const detail = (endpoint, props = {}) => mount(SagemakerEndpointDetail, { props: { endpoint, data: inventory({ endpoints: [endpoint] }), ...SCOPE, ...props } })

  it('shows the CloudWatch cost and asks to accept it before adding', async () => {
    const endpoint = { ...CHAT, arn: ARN }
    const wrapper = detail(endpoint)
    const add = wrapper.get('[data-test="sagemaker-apm-add"]')
    expect(wrapper.get('[data-test="sagemaker-apm-cost"]').text()).toContain('22 metrics per collection')
    expect(add.element.disabled).toBe(true)
    await wrapper.get('[data-test="sagemaker-apm-consent"]').setValue(true)
    await add.trigger('click')
    expect(wrapper.emitted('add-to-application')).toEqual([[{
      endpoint,
      consent: { applicationId: 'app-1', arn: ARN, region: 'us-east-1', variants: ['main', 'burst'], metricsPerCollection: 22 },
    }]])

    // Another variant is another cost.
    await wrapper.setProps({ endpoint: { ...endpoint, variants: [...CHAT.variants, { ...VARIANT, name: 'canary' }] } })
    expect(wrapper.get('[data-test="sagemaker-apm-add"]').element.disabled).toBe(true)
  })

  it('asks again when the scope or the variants change, even at the same cost', async () => {
    const endpoint = { ...CHAT, arn: ARN }
    const renamed = { ...endpoint, variants: [CHAT.variants[0], { ...CHAT.variants[1], name: 'canary' }] }
    for (const change of [{ applicationId: 'app-2' }, { profileId: 'p2' }, { region: 'eu-west-1' }, { endpoint: renamed }]) {
      const wrapper = detail(endpoint)
      await wrapper.get('[data-test="sagemaker-apm-consent"]').setValue(true)
      // The same inventory read again is the same consent.
      await wrapper.setProps({ endpoint: { ...endpoint, variants: CHAT.variants.map(variant => ({ ...variant })) } })
      expect(wrapper.get('[data-test="sagemaker-apm-add"]').element.disabled).toBe(false)
      await wrapper.setProps(change)
      expect(wrapper.get('[data-test="sagemaker-apm-cost"]').text()).toContain('22 metrics per collection')
      expect(wrapper.get('[data-test="sagemaker-apm-add"]').element.disabled).toBe(true)
    }
  })

  it('has no cost to accept while the endpoint was not read in full', () => {
    for (const state of ['partial', 'unavailable', 'not_read', undefined]) {
      const wrapper = detail({ ...CHAT, arn: ARN, detail: state })
      expect(wrapper.find('[data-test="sagemaker-apm-cost"]').exists()).toBe(false)
      expect(wrapper.find('[data-test="sagemaker-apm-add"]').exists()).toBe(false)
    }
  })

  it('gets its scope from the tab', async () => {
    store.sagemaker = inventory({ endpoints: [{ ...CHAT, arn: ARN }] })
    const wrapper = render({ applicationId: 'app-1', profileId: 'p1' })
    await wrapper.findAll('button').find(button => button.text() === 'Details').trigger('click')
    expect(wrapper.getComponent(SagemakerEndpointDetail).props()).toMatchObject(SCOPE)
  })

  it('offers nothing without an application or without known variants', () => {
    expect(detail({ ...CHAT, arn: ARN }, { applicationId: '' }).find('[data-test="sagemaker-apm"]').exists()).toBe(false)
    const unknown = detail({ ...CHAT, arn: ARN, variants: [] })
    expect(unknown.find('[data-test="sagemaker-apm-add"]').exists()).toBe(false)
    expect(unknown.get('[data-test="sagemaker-apm"]').text()).toContain('not known')
  })
})

describe('SageMaker inventory helpers', () => {
  it('keeps a source that could not be read apart from an empty one', () => {
    const data = inventory({ endpoints: null, notebooks: [{ name: 'a', status: 'Stopped' }] })
    expect(sectionRows(data, 'endpoints')).toBeNull()
    expect(inServiceCount(data, 'endpoints')).toBeNull()
    expect(sectionRows(data, 'apps')).toEqual([])
    expect(inServiceCount(data, 'notebooks')).toBe(0)
    expect(allRows(null)).toEqual([])
  })

  it('puts what is in service first and searches nested values', () => {
    const data = inventory({ notebooks: [{ name: 'off', status: 'Stopped' }, { name: 'on', status: 'InService', instances: [{ type: 'ml.t3.medium' }] }] })
    expect(sectionRows(data, 'notebooks').map(row => row.name)).toEqual(['on', 'off'])
    expect(allRows(data, 'T3.medium').map(row => row.name)).toEqual(['on'])
    // Neither the field names nor what is missing are searched.
    expect(allRows(inventory({ notebooks: [{ name: 'a', arn: null, instances: [{ type: null }] }] }), 'null')).toEqual([])
    expect(allRows(data, 'instances')).toEqual([])
  })

  it('says "none" about auto scaling only when every target was read', () => {
    const none = () => false
    expect(scalingOf(inventory(), none).state).toBe('none')
    expect(scalingOf(inventory({ autoscaling: null }), none).state).toBe('unknown')
    expect(scalingOf(inventory({}, { truncated: ['autoscaling'] }), none).state).toBe('unknown')
  })

  it('does not colour a status it does not know', () => {
    expect([statusClass('InService'), statusClass('Failed'), statusClass('constructor'), statusClass(null)]).toEqual(['status-ok', 'status-err', 'text-dim', 'text-dim'])
  })
})

describe('SageMaker cost estimate', () => {
  const costOf = (source, row, more = []) => {
    const data = inventory({ [source]: [row, ...more] })
    return estimateCost(data, PRICES.rates).rows.get(row)
  }
  const endpoint = (extra, variant = {}) => ({ ...CHAT, variants: [{ ...VARIANT, instanceType: 'ml.g5.xlarge', currentCount: 1, ...variant }], ...extra })
  const UNKNOWN = { usd: 0, known: 0, unknown: 1 }

  it('uses the asynchronous price only for asynchronous endpoints', () => {
    expect(costOf('endpoints', endpoint()).usd).toBe(1.408)
    expect(costOf('endpoints', endpoint({ asyncInference: true })).usd).toBe(1.5)
    expect(costOf('endpoints', endpoint({ asyncInference: null }))).toEqual(UNKNOWN)
  })

  it('adds shadow variants, and zero instances cost zero', () => {
    const shadowVariants = [{ ...VARIANT, instanceType: 'ml.g5.xlarge', currentCount: 2 }]
    expect(costOf('endpoints', endpoint({ shadowVariants })).usd).toBeCloseTo(4.224)
    expect(costOf('endpoints', endpoint({}, { currentCount: 0 }))).toEqual({ usd: 0, known: 1, unknown: 0 })
  })

  it('leaves as unknown what has no price, count, variants or clear state', () => {
    expect(costOf('endpoints', endpoint({}, { currentCount: null, desiredCount: 3 }))).toEqual(UNKNOWN)
    expect(costOf('endpoints', endpoint({}, { instanceType: 'ml.other.large' }))).toEqual(UNKNOWN)
    expect(costOf('endpoints', endpoint({}, { instanceType: 'constructor' }))).toEqual(UNKNOWN)
    expect(costOf('endpoints', endpoint({ status: 'Updating' }))).toEqual(UNKNOWN)
    expect(costOf('endpoints', { name: 'late', status: 'InService', detail: 'not_read', instances: null })).toEqual(UNKNOWN)
    expect(costOf('notebooks', { ...LAB, status: 'Pending' })).toEqual(UNKNOWN)
    expect(costOf('notebooks', { ...LAB, status: 'Stopped' })).toBeNull()
  })

  it('prices each Studio app with its own use', () => {
    const app = (type, extra) => ({ name: 'default', type, status: 'InService', domainId: 'd', userProfile: 'u', instances: [{ type: 'ml.t3.medium', count: 1 }], ...extra })
    expect(costOf('apps', app('JupyterLab')).usd).toBe(0.05)
    expect(costOf('apps', app('CodeEditor')).usd).toBe(0.06)
    expect(costOf('apps', app('JupyterServer'))).toEqual(UNKNOWN)
    expect(costOf('apps', app('JupyterLab', { instances: null }))).toEqual(UNKNOWN)
    expect(costOf('apps', app('JupyterLab', { status: 'Deleted' }))).toBeNull()

    // Two kernels that may share an instance are not added twice.
    const kernel = name => app('KernelGateway', { name, instances: [{ type: 'ml.g5.xlarge', count: 1 }] })
    const shared = estimateCost(inventory({ apps: [kernel('a'), kernel('b')] }), PRICES.rates)
    expect([shared.usd, shared.known, shared.unknown, shared.incomplete]).toEqual([1.41, 1, 1, true])
    const apart = estimateCost(inventory({ apps: [kernel('a'), { ...kernel('b'), userProfile: 'other' }] }), PRICES.rates)
    expect([apart.usd, apart.incomplete]).toEqual([2.82, false])
  })

  it('is incomplete when a list is cut or could not be read', () => {
    expect(estimateCost(inventory(), PRICES.rates).incomplete).toBe(false)
    expect(estimateCost(inventory({}, { truncated: ['apps'] }), PRICES.rates).incomplete).toBe(true)
    expect(estimateCost(inventory({ notebooks: null }), PRICES.rates).incomplete).toBe(true)
  })
})

describe('AwsSagemakerTab', () => {
  it('shows loading before the first answer', () => {
    store.loading = true
    expect(render().find('[role="status"]').text()).toContain('Loading')
  })

  it('shows an endpoint with its variants, serverless capacity, scaling and data capture', async () => {
    store.sagemaker = inventory({ endpoints: [CHAT], autoscaling: [TARGET] })
    const wrapper = render()
    const endpoints = section(wrapper, 'endpoints')
    expect(endpoints.text()).toContain('2 × ml.g5.xlarge, Serverless')
    expect(endpoints.text()).toContain('From 0 to 4')

    const button = endpoints.find('button[aria-expanded]')
    expect(button.attributes('aria-expanded')).toBe('false')
    await button.trigger('click')
    expect(button.attributes('aria-expanded')).toBe('true')
    const detail = wrapper.find('[data-test="sagemaker-endpoint-detail"]')
    expect(wrapper.find(`#${button.attributes('aria-controls')}`).exists()).toBe(true)
    expect(detail.text()).toContain('chat-config')
    expect(detail.text()).toContain('ml.g5.xlarge · 2 current, 3 desired')
    expect(detail.text()).toContain('Serverless · 2048 MB · maximum concurrency 5 · provisioned concurrency 1')
    // By name: inside the outer table, 'tbody tr' also matches the header row of the variants.
    const rows = detail.findAll('[data-test="sagemaker-variant"]')
    expect(rows).toHaveLength(2)
    const scalingCell = name => rows.find(row => row.find('td').text() === name).findAll('td')[3].text()
    expect(scalingCell('main')).toContain('From 0 to 4')
    expect(scalingCell('main')).toContain('invocations · SageMakerVariantInvocationsPerInstance · 70')
    expect(scalingCell('burst')).toBe('Not set')
  })

  it('shows what was not reported as unknown, not as zero or "No"', async () => {
    store.sagemaker = inventory({
      endpoints: [
        { name: 'partial', status: 'InService', detail: 'partial', instances: [{ type: null, count: null }], variants: [{ ...VARIANT, name: 'main' }], dataCapture: null, asyncInference: null },
        { name: 'late', status: 'InService', detail: 'not_read', instances: null },
      ],
      autoscaling: null,
    })
    const wrapper = render()
    const [partial, late] = section(wrapper, 'endpoints').findAll('tbody tr')
    expect(partial.text()).toContain('? × unknown type')
    expect(partial.text()).toContain('Unknown')
    expect(late.text()).toContain('Not read')
    expect(wrapper.find('[data-test="section-not-read"]').text()).toContain('1')
    await partial.find('button').trigger('click')
    expect(wrapper.find('[data-test="sagemaker-endpoint-detail"]').text()).toContain('unknown type · Unknown current, Unknown desired')
  })

  it('a section without permission says so and offers its access request; the others stay', async () => {
    store.sagemaker = inventory(
      { apps: null, notebooks: [{ name: 'lab', status: 'InService', detail: 'loaded', instances: [{ type: 'ml.t3.medium', count: 1 }], directInternetAccess: true, rootAccess: false }] },
      { unavailable: [{ source: 'apps', stage: 'list', affected: null, error: { kind: 'denied', message: 'raw AWS text' }, access: ACCESS }] },
    )
    const wrapper = render()
    expect(wrapper.find('[data-test="sagemaker-in-service"]').text()).toContain('1 notebooks · ? Studio apps')
    expect(wrapper.find('[data-test="sagemaker-group-studio"]').text()).toContain('incomplete')
    await openGroup(wrapper, 'studio')
    expect(section(wrapper, 'notebooks').text()).toContain('1 × ml.t3.medium')
    const apps = section(wrapper, 'apps')
    expect(apps.text()).toContain('no permission to list them')
    expect(apps.text()).not.toContain('None in this region')
    expect(apps.find('table').exists()).toBe(false)

    await apps.find('[data-test="section-issue"] button').trigger('click')
    expect(wrapper.find('[data-test="access-modal"]').text()).toBe('sagemaker:ListApps')
    store.activeProfileId = 'p2'
    await flushPromises()
    expect(wrapper.find('[data-test="access-modal"]').exists()).toBe(false)
  })

  it('a failure to read auto scaling is told with the endpoints', () => {
    store.sagemaker = inventory({ autoscaling: null }, { unavailable: [{ source: 'autoscaling', stage: 'list', error: { kind: 'error', message: 'Rate exceeded' }, access: null }] })
    const issue = section(render(), 'endpoints').find('[data-test="section-issue"]')
    expect(issue.text()).toContain('Auto scaling: could not be read. Rate exceeded')
    expect(issue.find('button').exists()).toBe(false)
  })

  it('labels dates for what they are and never as time on', async () => {
    store.sagemaker = inventory({ apps: [{ name: 'default', type: 'JupyterLab', space: 'research', status: 'InService', createdAt: '2026-01-02T12:00:00.000Z', lastUserActivityAt: null, instances: null, detail: 'loaded' }] })
    const wrapper = render()
    await openGroup(wrapper, 'studio')
    const headers = section(wrapper, 'apps').findAll('th')
    const text = headers.map(th => th.text()).join('|')
    expect(text).toContain('Created')
    expect(text).toContain('Last user activity')
    expect(text).not.toMatch(/uptime|running|started/i)
    expect(headers.find(th => th.text().includes('Created')).attributes('title')).toContain('does not report since when it has been on')
  })

  it('says that the cost is not available, and asks for no price by itself', async () => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    store.sagemaker = inventory({ endpoints: [CHAT] })
    const wrapper = render()
    await flushPromises()
    expect(wrapper.find('[data-test="sagemaker-cost"]').text()).toContain('Cost per hour: not available')
    expect(wrapper.text()).not.toMatch(/\$\s?\d/)
    expect(section(wrapper, 'endpoints').text()).not.toContain('Cost per hour')
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('estimates the cost when asked, with its source and what is unknown', async () => {
    let answer
    const fetchMock = vi.fn(() => new Promise(done => { answer = done }))
    vi.stubGlobal('fetch', fetchMock)
    store.sagemaker = inventory({
      endpoints: [CHAT],
      notebooks: [LAB, { ...LAB, name: 'off', status: 'Stopped' }, { ...LAB, name: 'rare', instances: [{ type: 'ml.rare.large', count: 1 }] }],
    })
    const wrapper = render()
    const button = wrapper.find('[data-test="sagemaker-prices"]')
    await button.trigger('click')
    expect(button.attributes('disabled')).toBeDefined()
    expect(button.text()).toBe('Looking up prices…')
    const [path, options] = fetchMock.mock.calls[0]
    expect(path).toBe('/api/cloud/aws/sagemaker/prices?region=us-east-1')
    expect(options.headers).not.toHaveProperty('X-Profile-Id')

    answer(json(200, PRICES))
    await flushPromises()
    expect(wrapper.find('[data-test="sagemaker-cost-total"]').text()).toContain('Known part of the compute cost: $2.866 per hour')
    expect(wrapper.find('[data-test="sagemaker-cost"]').text()).toContain('public AWS price list for us-east-1, published Dec 29, 2026')
    expect(wrapper.find('[data-test="sagemaker-prices"]').exists()).toBe(false)
    expect(section(wrapper, 'endpoints').text()).toContain('$2.816 plus an unknown part')
    expect(section(wrapper, 'inferenceComponents').text()).not.toContain('Cost per hour')

    await openGroup(wrapper, 'studio')
    const rows = section(wrapper, 'notebooks').findAll('tbody tr')
    const cost = name => rows.find(row => row.find('td').text() === name).findAll('td')[3].text()
    expect([cost('lab'), cost('off'), cost('rare')]).toEqual(['$0.05', '—', 'Unknown'])
  })

  it('shows a complete total only when everything is known', () => {
    store.sagemaker = inventory({ notebooks: [LAB] })
    store.sagemakerPrices = PRICES
    expect(render().find('[data-test="sagemaker-cost-total"]').text()).toBe('Estimated compute cost: $0.05 per hour.')
  })

  it('does not show a zero when nothing is known', () => {
    store.sagemaker = inventory({ endpoints: null })
    store.sagemakerPrices = PRICES
    const text = render().find('[data-test="sagemaker-cost-total"]').text()
    expect(text).toContain('unknown')
    expect(text).not.toContain('$')
  })

  it('tells a failure to read the prices and lets the user try again', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => json(504, { error: 'took too long' })))
    store.sagemaker = inventory({ endpoints: [CHAT] })
    const wrapper = render()
    await wrapper.find('[data-test="sagemaker-prices"]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-test="sagemaker-prices-error"]').text()).toContain('took too long')
    expect(wrapper.find('[data-test="sagemaker-prices"]').attributes('disabled')).toBeUndefined()
    expect(store.error).toBeNull()
  })

  it('does not use the prices of another region', () => {
    store.sagemaker = inventory({ endpoints: [CHAT] }, { region: 'eu-west-1' })
    store.sagemakerPrices = PRICES
    expect(render().find('[data-test="sagemaker-cost"]').text()).toContain('Cost per hour: not available')
  })

  it('shows the cut lists, jobs, inference components and model packages', async () => {
    store.sagemaker = inventory({
      trainingJobs: [{ name: 'train', status: 'Failed', hasFailureReason: true, spot: true, instances: [{ type: 'ml.trn1.32xlarge', count: 2 }], detail: 'loaded' }],
      inferenceComponents: [{ name: 'adapter', status: 'InService', endpointName: 'chat', currentCopies: 0, desiredCopies: 2, acceleratorsPerCopy: null, detail: 'loaded' }],
      modelPackages: [{ name: null, group: 'llm', version: 3, status: 'Completed', approval: 'PendingManualApproval' }],
    }, { truncated: ['trainingJobs'] })
    const wrapper = render()
    expect(section(wrapper, 'inferenceComponents').text()).toContain('0 current, 2 desired')
    await openGroup(wrapper, 'jobs')
    const training = section(wrapper, 'trainingJobs')
    expect(training.find('[data-test="section-truncated"]').text()).toContain('shows 1')
    expect(training.text()).toContain('AWS reports a failure reason')
    expect(section(wrapper, 'processingJobs').text()).toContain('None in this region')
    await openGroup(wrapper, 'models')
    expect(section(wrapper, 'modelPackages').find('tbody tr').text()).toContain('llm')
  })

  it('filters with the search of the toolbar and sorts by date', async () => {
    store.sagemaker = inventory({ endpoints: [CHAT, { ...CHAT, name: 'older', createdAt: '2026-01-01T00:00:00.000Z' }] })
    const wrapper = render()
    const names = () => section(wrapper, 'endpoints').findAll('tbody tr').map(row => row.find('td').text())
    await section(wrapper, 'endpoints').findAll('.th-sort').find(button => button.text().includes('Created')).trigger('click')
    expect(names()).toEqual(['older', 'chat'])
    await wrapper.setProps({ search: 'older' })
    expect(names()).toEqual(['older'])
    await wrapper.setProps({ search: 'nothing-like-this' })
    expect(section(wrapper, 'endpoints').text()).toContain('No matches')
  })

  it('has Spanish text', () => {
    settings.lang = 'es'
    store.sagemaker = inventory()
    expect(render().text()).toContain('Costo por hora: no disponible')
  })
})

describe('SageMaker in the AWS store and navigation', () => {
  it('clears the prices with the profile and drops the ones that arrive late', async () => {
    let answer
    vi.stubGlobal('fetch', vi.fn(() => new Promise(done => { answer = done })))
    store.sagemakerPrices = PRICES
    const pending = store.fetchSagemakerPrices('us-east-1')
    await flushPromises()
    store.setActiveProfile('p2')
    expect([store.sagemakerPrices, store.sagemakerPricesLoading]).toEqual([null, false])
    answer(json(200, PRICES))
    await pending
    expect([store.sagemakerPrices, store.sagemakerPricesLoading]).toEqual([null, false])
  })

  it('loads the inventory of the profile and clears it when the profile changes', async () => {
    const fetchMock = vi.fn(async () => json(200, inventory({ endpoints: [CHAT] })))
    vi.stubGlobal('fetch', fetchMock)
    await store.fetchSagemaker()
    expect(String(fetchMock.mock.calls[0][0])).toContain('/api/cloud/aws/sagemaker')
    expect(store.sagemaker.resources.endpoints[0].name).toBe('chat')
    store.setActiveProfile('p2')
    expect(store.sagemaker).toBeNull()
  })

  it('drops the answer of a profile that is no longer selected', async () => {
    let answer
    vi.stubGlobal('fetch', vi.fn(() => new Promise(done => { answer = done })))
    const pending = store.fetchSagemaker()
    await flushPromises()
    store.setActiveProfile('p2')
    answer(json(200, inventory({ endpoints: [CHAT] })))
    await pending
    expect(store.sagemaker).toBeNull()
  })

  it('is in the AI group of the sidebar and in the AWS view', () => {
    const read = file => readFileSync(resolve(__dirname, '..', file), 'utf8')
    expect(read('App.vue')).toMatch(/ai:\s+\[[^\]]*id: 'sagemaker'/)
    expect(read('components/cloud/AwsView.vue')).toContain('awsStore.fetchSagemaker()')
  })
})
