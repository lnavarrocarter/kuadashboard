import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

import DocumentViewer from '../components/cloud/DocumentViewer.vue'
import { settings } from '../composables/useSettings'
import { cellText, columnPath, jsonParts, toCsv } from '../utils/documents'

const DYNAMO = {
  mode: 'dynamodb', collection: 'orders', operation: 'scan', sortable: [], ops: ['eq', 'gt', 'missing'], keys: { partition: 'pk', sort: 'at' },
  indexes: [{ name: 'byStatus', partition: 'status', sort: null }], columns: [{ name: 'pk', type: 'text', key: true }, { name: 'address', type: 'map', key: false }],
  documents: [{ id: 'c1', fields: { pk: 'c1', address: { city: 'Lima' } } }, { id: 'c2', fields: { pk: 'c2' } }], scanned: 2, cursor: 'next-1', cost: { readUnits: 0.5, usd: 6.25e-8, billing: 'on-demand' },
}
const FIRE = {
  mode: 'native', collection: 'orders', operation: 'query', sortable: ['total', 'a.b'], ops: ['eq', 'isNull'], columns: [{ name: 'total', type: 'number' }, { name: 'a.b', type: 'text' }],
  documents: [{ id: 'o1', path: 'orders/o1', fields: { total: 5, 'a.b': 'x' } }], scanned: 1, cursor: null, cost: { reads: 1, usd: 3e-7, billing: 'on-demand' },
}

function respond(answers) {
  const bodies = []
  global.fetch = vi.fn((url, options = {}) => {
    const sent = JSON.parse(options.body)
    bodies.push(sent)
    const [status, body] = answers(sent, bodies.length)
    return Promise.resolve({ ok: status < 400, status, headers: { get: () => 'application/json' }, json: () => Promise.resolve(body), text: () => Promise.resolve(JSON.stringify(body)) })
  })
  return bodies
}
let wrapper
const open = async props => { wrapper = mount(DocumentViewer, { props: { profileId: 'p', ...props } }); await flushPromises(); return wrapper }
const click = async test => { await wrapper.get(`[data-test="${test}"]`).trigger('click'); await flushPromises() }

describe('DocumentViewer', () => {
  beforeEach(() => { setActivePinia(createPinia()); settings.lang = 'en' })
  afterEach(() => wrapper?.unmount())

  it('DynamoDB: opens on the data as a grid, with JSON of all or of one item, and what it cost', async () => {
    const bodies = respond(() => [200, DYNAMO])
    await open({ engine: 'dynamodb', collection: 'orders' })
    expect(bodies[0]).toEqual({ collection: 'orders', limit: 50, filters: [] })
    expect(wrapper.get('[data-test="doc-row-0"]').text()).toContain('{"city":"Lima"}')
    expect(wrapper.get('[data-test="doc-cost"]').text()).toContain('0.5 read units')
    await click('doc-row-0')
    expect(JSON.parse(wrapper.get('[data-test="doc-detail-json"]').text())).toEqual(DYNAMO.documents[0].fields)
    expect(wrapper.find('[data-test="doc-subcollections"]').exists()).toBe(false)
    await click('doc-view-json')
    expect(JSON.parse(wrapper.get('[data-test="doc-json-1"] pre').text())).toEqual({ pk: 'c2' })
    expect(bodies).toHaveLength(1)
  })

  it('pages with the cursor and what was read, and a page already read is not billed again', async () => {
    const bodies = respond((sent, n) => [200, n === 1 ? DYNAMO : { ...DYNAMO, documents: [{ id: 'c3', fields: { pk: 'c3' } }], cursor: null }])
    await open({ engine: 'dynamodb', collection: 'orders' })
    await click('doc-add-filter')
    await click('doc-next')
    expect(bodies[1]).toEqual({ collection: 'orders', limit: 50, filters: [], mode: 'dynamodb', cursor: 'next-1' })
    expect(wrapper.get('[data-test="doc-range"]').text()).toBe('3–3')
    expect(wrapper.get('[data-test="doc-next"]').element.disabled).toBe(true)
    await click('doc-prev')
    await click('doc-next')
    expect(bodies).toHaveLength(2)
  })

  it('filters and index go to the read, and an empty filtered page says it can go on', async () => {
    const bodies = respond((sent, n) => [200, n === 1 ? DYNAMO : { ...DYNAMO, documents: [], scanned: 900 }])
    await open({ engine: 'dynamodb', collection: 'orders' })
    await click('doc-add-filter')
    expect(wrapper.get('[data-test="doc-filter-field-0"]').element.value).toBe('pk')
    await wrapper.get('[data-test="doc-filter-field-0"]').setValue('total')
    await wrapper.get('[data-test="doc-filter-op-0"]').setValue('gt')
    await wrapper.get('[data-test="doc-filter-value-0"]').setValue('9')
    await wrapper.get('[data-test="doc-filters"]').trigger('submit')
    await flushPromises()
    expect(bodies[1].filters).toEqual([{ field: 'total', op: 'gt', value: '9' }])
    expect(wrapper.get('[data-test="doc-empty"]').text()).toContain('900')
    await wrapper.get('[data-test="doc-index"]').setValue('byStatus')
    await flushPromises()
    expect(bodies[2].index).toBe('byStatus')
  })

  it('Firestore: orders by a field, goes down to a subcollection and back up', async () => {
    const bodies = respond(sent => [200, sent.operation === 'collections' ? { collections: ['lines'], cost: { reads: 1 } } : FIRE])
    await open({ engine: 'firestore', collection: 'orders', mode: 'native' })
    await click('doc-sort-a.b')
    expect(bodies[1].sort).toEqual({ field: '`a.b`', dir: 'asc' })
    await click('doc-row-0')
    await click('doc-subcollections')
    await click('doc-sub-lines')
    expect(bodies.at(-1)).toMatchObject({ collection: 'orders/o1/lines', filters: [] })
    expect(bodies.at(-1).sort).toBeUndefined()
    await wrapper.get('.doc-crumb').trigger('click')
    await flushPromises()
    expect(bodies.at(-1).collection).toBe('orders')
  })

  it('Datastore mode sends the kind and namespace; a missing index shows its link; the browser asks for the desktop app', async () => {
    const link = 'https://console.firebase.google.com/x'
    let bodies = respond(() => [200, { ...FIRE, mode: 'datastore', documents: [], needsIndex: link }])
    await open({ engine: 'firestore', collection: 'Order', namespace: 'eu', mode: 'datastore', title: 'Order (eu)' })
    expect(bodies[0]).toMatchObject({ collection: 'Order', namespace: 'eu', mode: 'datastore' })
    expect(wrapper.get('[data-test="doc-path"]').text()).toBe('Order (eu)')
    expect(wrapper.get('[data-test="doc-needs-index"] a').attributes('href')).toBe(link)
    wrapper.unmount()
    bodies = respond(() => [403, { error: 'no', code: 'DESKTOP_REQUIRED' }])
    await open({ engine: 'dynamodb', collection: 'orders' })
    expect(wrapper.find('[data-test="doc-desktop"]').exists()).toBe(true)
  })

  it('cells, CSV, JSON parts and quoted paths', () => {
    expect([cellText(undefined), cellText(null), cellText({ $timestamp: 'T' }), cellText([1])]).toEqual(['', 'null', 'T', '[1]'])
    expect(toCsv([{ name: 'a' }], [{ id: '1', fields: { a: 'x,"y"' } }, { id: '2', fields: { a: null } }])).toBe('id,a\n1,"x,""y"""\n2,')
    const value = { a: 'te"xt: 5', n: -1.5e3, t: true, z: null, l: [] }
    expect(JSON.parse(jsonParts(value).map(part => part.text).join(''))).toEqual(value)
    expect([columnPath('a.b', 'native'), columnPath('a.b', 'datastore'), columnPath('ab', 'native')]).toEqual(['`a.b`', 'a.b', 'ab'])
  })
})
