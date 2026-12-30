import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { flushPromises, mount } from '@vue/test-utils'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import * as Api from '../composables/useApi'
import AwsAcceleratorsTab from '../components/cloud/accelerators/AwsAcceleratorsTab.vue'
import { filteredRows, kindOptions, kindsOf, stateClass } from '../components/cloud/accelerators/inventory'
import { settings } from '../composables/useSettings'

// Synthetic data with the shape of lib/awsAcceleratedInventory.js.
const accelerator = (kind, vendor, model, deviceCount, extra = {}) => ({
  status: 'accelerated', kind, vendor, model, deviceCount, partitionSize: null, partitionCount: null, coreCount: null, memoryMiB: null, source: 'ec2', missing: [], ...extra,
})
const A10G = accelerator('gpu', 'NVIDIA', 'A10G', 4, { memoryMiB: 98304 })
const EIGHTH = accelerator('gpu', 'NVIDIA', 'L4', null, { partitionSize: 0.125, partitionCount: 1 })
const TRN = accelerator('trainium', 'AWS', 'Trainium', 16, { coreCount: 32 })
const INF = accelerator('inferentia', 'AWS', 'Inferentia2', 1)
const NONE = { status: 'none', kind: null, deviceCount: 0 }
const UNKNOWN = { status: 'unknown', kind: null, deviceCount: null, missing: ['accelerator'] }

const bucket = (devices, instances, extra = {}) => ({ devices, instances, partitions: {}, complete: true, ...extra })
const summary = (counts, byKind = {}, extra = {}) => ({ counts, byKind, none: { instances: 0, complete: true }, unknown: { instances: 0, complete: true }, complete: true, ...extra })
const view = (items, extra = {}) => ({
  status: 'ok', readAt: '2026-12-30T12:00:00.000Z', truncated: false, actions: [], items, excluded: { withoutAccelerators: 0, ended: 0 }, summary: null, ...extra,
})
const UNREAD = { status: 'unavailable', readAt: '2026-12-30T12:00:00.000Z', truncated: false, actions: [], items: null, excluded: null, summary: null }
const inventory = (sources, extra = {}) => ({ region: 'us-east-1', sources, instanceTypes: { described: 0, fromCatalog: [] }, unavailable: [], requests: 4, ...extra })

const instance = (id, extra = {}) => ({
  id, name: null, instanceType: 'g5.12xlarge', state: 'running', availabilityZone: 'us-east-1a', lifecycle: 'on-demand', capacityReservationId: null,
  launchedAt: null, clusters: [], nodegroup: null, acceleratorStatus: 'accelerated', accelerator: A10G, ...extra,
})
const reservation = (id, extra = {}) => ({
  id, arn: null, ownerId: '111122223333', type: 'default', instanceType: 'g5.12xlarge', state: 'active', availabilityZone: 'us-east-1a',
  totalInstances: 3, availableInstances: 1, usedInstances: 2, startsAt: null, expiration: { endsAt: null, endType: 'unlimited', daysLeft: null, alert: null },
  acceleratorStatus: 'accelerated', accelerator: A10G, ec2Instances: { total: 1, running: 1 }, ...extra,
})
const nodegroup = (name, extra = {}) => ({
  cluster: 'demo', name, arn: null, status: 'ACTIVE', capacityType: 'SPOT', amiType: null, instanceTypes: ['g5.12xlarge'], launchTemplate: false,
  desiredInstances: 3, minInstances: 0, maxInstances: 5, detail: 'loaded', acceleratorStatus: 'accelerated', accelerators: [A10G], ec2Instances: { total: 2, running: 1 }, ...extra,
})
const managed = (resource, name, extra = {}) => ({ resource, name, arn: null, status: 'InService', active: true, createdAt: null, detail: 'loaded', instances: [], acceleratorStatus: 'accelerated', ...extra })
const ACCESS = { failedAction: 'ec2:DescribeCapacityReservations', actions: ['ec2:DescribeCapacityReservations'], policy: {} }

const ModalStub = { name: 'AwsAccessRequestModal', props: ['show', 'access', 'message', 'identity'], template: '<div v-if="show" data-test="access-modal">{{ access.failedAction }}</div>' }
const PROPS = { profileId: 'p1', accountId: '111122223333', region: 'us-east-1', profileVersion: 'v1' }
let read
const render = (props = {}) => mount(AwsAcceleratorsTab, { props: { ...PROPS, ...props }, global: { stubs: { AwsAccessRequestModal: ModalStub } } })
const find = (wrapper, name) => wrapper.find(`[data-test="${name}"]`)
async function show(answer, props) {
  read.mockResolvedValue(answer)
  const wrapper = render(props)
  await find(wrapper, 'accel-read').trigger('click')
  await flushPromises()
  return wrapper
}
const rowsOf = (wrapper, source) => find(wrapper, `accel-${source}`).findAll('tbody tr')
const cell = (row, key) => row.find(`[data-test="cell-${key}"]`).text()

beforeEach(() => {
  settings.lang = 'en'
  read = vi.spyOn(Api, 'api')
})
afterEach(() => { vi.restoreAllMocks() })

describe('accelerated inventory helpers', () => {
  it('keeps an unread source apart from an empty one', () => {
    const data = inventory({ ec2: UNREAD, eks: view([]) })
    expect(filteredRows(data, 'ec2')).toBeNull()
    expect(filteredRows(data, 'eks')).toEqual([])
    expect(filteredRows(data, 'sagemaker')).toBeNull()
  })

  it('tells the kinds of a row, with what is unknown next to what is known', () => {
    expect(kindsOf('eks', { acceleratorStatus: 'possible', accelerators: [A10G, NONE] })).toEqual(['gpu'])
    expect(kindsOf('eks', { acceleratorStatus: 'accelerated', accelerators: [TRN, UNKNOWN] })).toEqual(['trainium', 'unknown'])
    expect(kindsOf('sagemaker', { acceleratorStatus: 'unknown', instances: null })).toEqual(['unknown'])
    expect(kindOptions(inventory({ ec2: view([instance('i-1', { accelerator: INF }), instance('i-2')]) }))).toEqual(['gpu', 'inferentia'])
  })

  it('searches values, not field names, and does not colour a state it does not know', () => {
    const data = inventory({ ec2: view([instance('i-1', { capacityReservationId: 'cr-9' }), instance('i-2')]) })
    expect(filteredRows(data, 'ec2', { query: 'CR-9' }).map(row => row.id)).toEqual(['i-1'])
    expect(filteredRows(data, 'ec2', { query: 'deviceCount' })).toEqual([])
    expect([stateClass('running'), stateClass('constructor'), stateClass(null)]).toEqual(['status-ok', 'text-dim', 'text-dim'])
  })
})

describe('AwsAcceleratorsTab: reading', () => {
  it('reads nothing until asked, and then only the chosen sources', async () => {
    read.mockResolvedValue(inventory({ ec2: view([]), eks: view([]) }))
    const wrapper = render()
    await flushPromises()
    expect(read).not.toHaveBeenCalled()
    expect(find(wrapper, 'accel-start').exists()).toBe(true)

    await find(wrapper, 'accel-pick-reservations').setValue(false)
    await find(wrapper, 'accel-pick-sagemaker').setValue(false)
    await find(wrapper, 'accel-read').trigger('click')
    await flushPromises()
    expect(read).toHaveBeenCalledOnce()
    expect(read).toHaveBeenCalledWith('GET', '/api/cloud/aws/accelerators?sources=ec2,eks', undefined, { headers: { 'X-Profile-Id': 'p1' } })
    expect(find(wrapper, 'accel-scope').text()).toContain('us-east-1')
    expect(find(wrapper, 'accel-not-read').text()).toBe('Not read: Capacity reservations, SageMaker AI.')
    expect(find(wrapper, 'accel-reservations').exists()).toBe(false)
  })

  it('needs at least one source', async () => {
    const wrapper = render()
    for (const source of ['ec2', 'reservations', 'eks', 'sagemaker']) await find(wrapper, `accel-pick-${source}`).setValue(false)
    expect(find(wrapper, 'accel-read').attributes('disabled')).toBeDefined()
  })

  it.each([['profile', { profileId: 'p2' }], ['edited profile', { profileVersion: 'v2' }], ['account', { accountId: '444455556666' }], ['region', { region: 'eu-west-1' }]])(
    'drops the reading when the %s changes, without reading again', async (_, change) => {
      const wrapper = await show(inventory({ ec2: view([instance('i-1')]) }))
      expect(wrapper.text()).toContain('i-1')
      await wrapper.setProps(change)
      expect(wrapper.text()).not.toContain('i-1')
      expect(find(wrapper, 'accel-discarded').exists()).toBe(true)
      expect(read).toHaveBeenCalledOnce()
    })

  it('drops an answer that arrives after the change', async () => {
    let answer
    read.mockImplementation(() => new Promise(done => { answer = done }))
    const wrapper = render()
    await find(wrapper, 'accel-read').trigger('click')
    expect(find(wrapper, 'accel-read').attributes('disabled')).toBeDefined()
    await wrapper.setProps({ profileId: 'p2' })
    answer(inventory({ ec2: view([instance('i-old')]) }))
    await flushPromises()
    expect(wrapper.text()).not.toContain('i-old')
    expect(find(wrapper, 'accel-read').attributes('disabled')).toBeUndefined()
  })

  it('keeps the reading when the account and region are known later, and tells a different region', async () => {
    const wrapper = await show(inventory({ ec2: view([instance('i-1')]) }), { accountId: '', region: '', profileVersion: '' })
    await wrapper.setProps({ accountId: '111122223333', region: 'us-east-1', profileVersion: 'v1' })
    expect(wrapper.text()).toContain('i-1')
    expect(find(wrapper, 'accel-other-region').exists()).toBe(false)

    const other = await show(inventory({ ec2: view([]) }, { region: 'eu-west-1' }))
    expect(find(other, 'accel-other-region').text()).toContain('eu-west-1')
  })

  it('tells a failure, offers the access request and keeps the previous reading', async () => {
    const wrapper = await show(inventory({ ec2: view([instance('i-1')]) }))
    read.mockRejectedValue(Object.assign(new Error('<b>denied</b>'), { details: { access: ACCESS } }))
    await find(wrapper, 'accel-read').trigger('click')
    await flushPromises()
    const error = find(wrapper, 'accel-error')
    expect(error.text()).toContain('<b>denied</b>')
    expect(error.find('b').exists()).toBe(false)
    expect(error.text()).toContain('previous reading')
    expect(wrapper.text()).toContain('i-1')
    await error.find('button').trigger('click')
    expect(find(wrapper, 'access-modal').text()).toBe('ec2:DescribeCapacityReservations')
  })

  it('does not take an answer without sources as an empty inventory', async () => {
    const wrapper = await show('<html></html>')
    expect(find(wrapper, 'accel-error').text()).toContain('valid inventory')
    expect(find(wrapper, 'accel-scope').exists()).toBe(false)
  })
})

describe('AwsAcceleratorsTab: sources', () => {
  it('EC2: whole devices, fractions and unknown types stay apart', async () => {
    const wrapper = await show(inventory({
      ec2: view([instance('i-1', { name: 'train', clusters: ['demo'], nodegroup: 'gpu' }), instance('i-2', { accelerator: EIGHTH }), instance('i-3', { accelerator: TRN }), instance('i-4', { accelerator: UNKNOWN, acceleratorStatus: 'unknown', state: null })], {
        excluded: { withoutAccelerators: 7, ended: 0 },
        summary: summary('running', { gpu: bucket(4, 2, { partitions: { 0.125: 1 } }), trainium: bucket(16, 1) }, { unknown: { instances: 1, complete: true }, complete: false }),
      }),
    }))
    const rows = rowsOf(wrapper, 'ec2')
    expect(rows.map(row => cell(row, 'accelerator'))).toEqual(['4 × NVIDIA A10G · 96 GiB', '1 × 1/8 of NVIDIA L4', '16 × AWS Trainium · 32 cores', 'Unknown'])
    expect(cell(rows[0], 'owner')).toContain('demo')
    expect(cell(rows[3], 'state')).toBe('Unknown')
    expect(find(wrapper, 'section-summary').text()).toBe('Running instances · known part: GPU: 4 + 1 × 1/8 (instances: 2), Trainium: 16 (instances: 1), instances of an unknown type: 1. The total may be higher.')
    expect(find(wrapper, 'section-footer').text()).toContain('no accelerator: 7')
  })

  it('reservations: held, used and real instances are three things, with the end told', async () => {
    const wrapper = await show(inventory({
      reservations: view([
        reservation('cr-1'),
        reservation('cr-block', { type: 'capacity-block', state: 'scheduled', availableInstances: 0, usedInstances: null, ec2Instances: null, expiration: { endsAt: '2027-01-02T12:00:00.000Z', endType: 'limited', daysLeft: 3, alert: 'expires_soon' } }),
        reservation('cr-odd', { type: null, availableInstances: null, usedInstances: null, expiration: { endsAt: null, endType: null, daysLeft: null, alert: null } }),
        reservation('cr-past', { expiration: { endsAt: '2026-12-30T11:00:00.000Z', endType: 'limited', daysLeft: 0, alert: 'ended' } }),
      ], { summary: summary('reserved', { gpu: bucket(36, 9) }) }),
    }))
    const [active, block, odd, past] = rowsOf(wrapper, 'reservations')
    expect(['totalInstances', 'usedInstances', 'availableInstances', 'linked', 'ends'].map(key => cell(active, key))).toEqual(['3', '2', '1', '1 running of 1', 'No end date'])
    expect(['kind', 'usedInstances', 'linked'].map(key => cell(block, key))).toEqual(['Capacity Block', '—', 'Not checked'])
    expect(block.find('[data-test="warning-ends"]').text()).toBe('Full days left: 3')
    expect(['kind', 'usedInstances', 'availableInstances', 'ends'].map(key => cell(odd, key))).toEqual(['Unknown', 'Unknown', 'Unknown', 'Unknown'])
    expect(past.find('[data-test="warning-ends"]').text()).toContain('has passed')
    expect(find(wrapper, 'section-expiring').text()).toContain('7 days: 1')
    expect(find(wrapper, 'section-summary').text()).toBe('Held by active reservations · GPU: 36 (instances: 9)')
    expect(find(wrapper, 'accel-reservations').find('[data-test="open-resource"]').exists()).toBe(false)
  })

  it('EKS: the desired size is not the real one, and nothing is added up', async () => {
    const wrapper = await show(inventory({
      eks: view([
        nodegroup('gpu'), nodegroup('mixed', { acceleratorStatus: 'possible', instanceTypes: ['g5.12xlarge', 'm5.large'], accelerators: [A10G, NONE] }),
        nodegroup('template', { acceleratorStatus: 'unknown', instanceTypes: [], accelerators: [], launchTemplate: true, desiredInstances: null, minInstances: null, maxInstances: null, ec2Instances: null }),
        nodegroup('late', { acceleratorStatus: 'unknown', instanceTypes: [], accelerators: [], detail: 'not_read', desiredInstances: null }),
      ], { status: 'partial', truncated: true, clusters: { total: null, read: 50 } }),
    }))
    const [gpu, mixed, template, late] = rowsOf(wrapper, 'eks')
    expect(cell(gpu, 'desiredInstances')).toContain('3')
    expect(cell(gpu, 'linked')).toBe('1 running of 2')
    expect(cell(mixed, 'accelerator')).toContain('Possible')
    expect([cell(template, 'instanceTypes'), cell(template, 'accelerator')]).toEqual(['Set by its launch template', 'Unknown'])
    expect(cell(template, 'desiredInstances')).toContain('From Unknown to Unknown')
    expect(cell(late, 'instanceTypes')).toBe('Not read')
    expect(find(wrapper, 'section-summary').exists()).toBe(false)
    expect(find(wrapper, 'section-clusters').text()).toBe('Clusters read: 50 of ?.')
    expect(find(wrapper, 'section-truncated').exists()).toBe(true)
  })

  it('SageMaker: unknown instances and state are not zero nor "No"', async () => {
    const wrapper = await show(inventory({
      sagemaker: view([
        managed('endpoints', 'chat', { instances: [{ type: 'ml.inf2.xlarge', count: null, accelerator: INF }] }),
        managed('notebooks', 'lab', { status: 'Pending', active: null, instances: null, acceleratorStatus: 'unknown' }),
      ], { status: 'partial', summary: summary('active', { inferentia: bucket(0, 0, { complete: false }) }, { complete: false }) }),
    }, { unavailable: [{ source: 'sagemaker', resource: 'notebooks', stage: 'detail', affected: 1, error: { kind: 'error', message: 'Rate exceeded' }, access: null }] }))
    const [chat, lab] = rowsOf(wrapper, 'sagemaker')
    expect([cell(chat, 'instances'), cell(chat, 'holds')]).toEqual(['? × ml.inf2.xlarge', 'Yes'])
    expect([cell(lab, 'instances'), cell(lab, 'holds'), cell(lab, 'accelerator')]).toEqual(['Unknown', 'Unknown', 'Unknown'])
    expect(find(wrapper, 'section-summary').text()).toContain('Inferentia: Unknown (instances: ?)')
    expect(find(wrapper, 'section-issue').text()).toContain('Notebook instances: some details could not be read (resources: 1). Rate exceeded')
  })

  it('a source without permission shows no zero and offers its access request', async () => {
    const wrapper = await show(inventory({ ec2: view([]), reservations: UNREAD, eks: view([], { status: 'partial' }) }, {
      unavailable: [
        { source: 'reservations', resource: null, stage: 'list', affected: null, error: { kind: 'denied', message: 'raw AWS text' }, access: ACCESS },
        { source: 'instanceTypes', resource: null, stage: 'detail', affected: 1, error: { kind: 'denied', message: 'raw AWS text' }, access: null },
      ],
    }))
    const section = find(wrapper, 'accel-reservations')
    expect(find(section, 'section-status').text()).toBe('Not available')
    expect(find(section, 'section-unread').text()).toContain('does not mean it is empty')
    expect([find(section, 'section-count').exists(), find(section, 'section-summary').exists(), section.find('table').exists()]).toEqual([false, false, false])
    expect(find(section, 'section-issue').text()).toContain('no permission to list them')
    expect(wrapper.text()).not.toContain('raw AWS text')
    expect(find(wrapper, 'accel-types-issue').text()).toContain('KUA table')
    expect(find(find(wrapper, 'accel-ec2'), 'section-empty').text()).toBe('Nothing with accelerators in this source.')
    expect(find(find(wrapper, 'accel-eks'), 'section-empty').text()).toContain('There may be more')
    await find(section, 'section-issue').find('button').trigger('click')
    expect(find(wrapper, 'access-modal').text()).toBe('ec2:DescribeCapacityReservations')
  })

  it('filters every source, counts apart and opens the resource in its tab', async () => {
    const wrapper = await show(inventory({
      ec2: view([instance('i-1', { capacityReservationId: 'cr-1' }), instance('i-2', { state: 'stopped' }), instance('i-3', { accelerator: TRN })]),
      reservations: view([reservation('cr-1')]), eks: view([nodegroup('gpu')]),
    }))
    const count = source => find(find(wrapper, `accel-${source}`), 'section-count').text()
    await find(wrapper, 'accel-kind').setValue('trainium')
    expect([count('ec2'), count('reservations')]).toEqual(['1 of 3', '0 of 1'])
    expect(find(find(wrapper, 'accel-reservations'), 'section-empty').text()).toBe('No matches.')
    await find(wrapper, 'accel-clear').trigger('click')
    await find(wrapper, 'accel-state').setValue('stopped')
    expect(rowsOf(wrapper, 'ec2').map(row => cell(row, 'name'))).toEqual(['i-2'])
    await find(wrapper, 'accel-clear').trigger('click')
    await find(wrapper, 'accel-search').setValue('cr-1')
    expect([count('ec2'), count('reservations'), count('eks')]).toEqual(['1 of 3', '1', '0 of 1'])
    await find(wrapper, 'accel-search').setValue('')
    await find(rowsOf(wrapper, 'ec2')[0], 'open-resource').trigger('click')
    await find(rowsOf(wrapper, 'eks')[0], 'open-resource').trigger('click')
    expect(wrapper.emitted('open-resource')).toEqual([[{ tab: 'ec2', name: 'i-1' }], [{ tab: 'eks', name: 'demo' }]])
  })

  it('shows no price and has Spanish text', async () => {
    settings.lang = 'es'
    const wrapper = await show(inventory({ ec2: view([instance('i-1')]) }))
    expect(wrapper.text()).toContain('no se suman')
    expect(wrapper.text()).not.toMatch(/\$|USD/)
  })
})

it('is in the sidebar and in the AWS view, which never loads it by itself', () => {
  const source = file => readFileSync(resolve(__dirname, '..', file), 'utf8')
  expect(source('App.vue')).toMatch(/compute:\s+\[.*id: 'accelerators'/)
  const aws = source('components/cloud/AwsView.vue')
  expect(aws).toMatch(/SELF_LOADING_TABS = new Set\(\[[^\]]*'accelerators'/)
  expect(aws).toContain('accelerators: () => {},')
  expect(aws).toContain('@open-resource="openResourceFromStack"')
})
