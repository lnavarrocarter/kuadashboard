import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ArchitectureCanvas from '../components/architecture/ArchitectureCanvas.vue'
import { providerLaneLayout, providerResourceLayout, requestFlowLayout, resourceTypeLayout, systemDomainForNode, systemDomainLayout } from '../lib/architectureLayout'
import { architectureResourcePresentation } from '../lib/architectureResourcePresentation'

vi.mock('lucide', () => ({ createIcons: vi.fn(), icons: {} }))

const graph = {
  revision: 2,
  document: {
    nodes: [{ id: 'manual:node:api', name: 'Orders API', resourceType: 'api', manual: true }],
    edges: [],
    layout: { 'manual:node:api': { x: 40, y: 60 } },
  },
}

const stubs = {
  VueFlow: {
    props: ['nodes', 'edges'],
    emits: ['connect', 'edge-click', 'node-click', 'node-drag-stop', 'pane-click'],
    template: `<div class="vue-flow-stub">
      <button class="select-node" @click="$emit('node-click', { node: nodes[0] })">Select</button>
      <button class="clear-pane" @click="$emit('pane-click')">Clear</button>
      <button class="connect-nodes" @click="$emit('connect', { source: 'manual:node:api', target: 'manual:node:db' })">Connect</button>
      <button class="drag-node" @click="$emit('node-drag-stop', { node: { id: 'manual:node:api', position: { x: 92.4, y: 118.8 } } })">Drag</button>
      <button v-if="edges[0]" class="select-edge" @click="$emit('edge-click', { edge: edges[0] })">Select edge</button>
      <slot />
    </div>`,
  },
  Background: true,
  Controls: true,
}

describe('ArchitectureCanvas', () => {
  beforeEach(() => {
    vi.stubGlobal('crypto', { randomUUID: () => 'generated-id' })
  })

  it('isolates the path of a resource and leaves only those resources on the canvas', async () => {
    const node = (id, name) => ({ id, name, resourceType: 'service', manual: true })
    const edge = (id, s, t) => ({ id, sourceNodeId: s, targetNodeId: t, relationType: 'depends_on', status: 'confirmed' })
    const pathGraph = { ...graph, document: { ...graph.document, nodes: [node('manual:node:api', 'API'), node('a', 'A'), node('b', 'B'), node('x', 'Other'), node('up', 'Up')], edges: [edge('e1', 'manual:node:api', 'a'), edge('e2', 'a', 'b'), edge('e3', 'up', 'manual:node:api'), edge('e4', 'x', 'up')] } }
    let shown = []
    const spy = { ...stubs, VueFlow: { ...stubs.VueFlow, props: ['nodes', 'edges'], setup(props) { return { props } }, template: `<div><button class="select-node" @click="$emit('node-click', { node: { id: 'manual:node:api' } })">Select</button><i class="ids">{{ props.nodes.filter(n => n.type !== 'resource-section').map(n => n.id).join(',') }}</i></div>` } }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: pathGraph }, global: { stubs: spy } })
    await wrapper.get('.select-node').trigger('click')
    await wrapper.get('[data-test="path-direction"]').setValue('downstream')
    await wrapper.get('[data-test="path-depth"]').setValue('1')
    await wrapper.get('[data-test="path-isolate"]').trigger('click')
    shown = wrapper.get('.ids').text().split(',').sort()
    expect(shown).toEqual(['a', 'manual:node:api'])
    await wrapper.get('[data-test="path-depth"]').setValue('0')
    await wrapper.get('[data-test="path-isolate"]').trigger('click')
    expect(wrapper.get('.ids').text().split(',').sort()).toEqual(['a', 'b', 'manual:node:api'])
    await wrapper.get('[data-test="path-clear"]').trigger('click')
    expect(wrapper.get('.ids').text().split(',').length).toBe(5)
  })

  it('saves an isolated path in the map on a paid plan and applies it later', async () => {
    const node = id => ({ id, name: id, resourceType: 'service', manual: true })
    const pathGraph = { ...graph, document: { ...graph.document, nodes: [node('manual:node:api'), node('a'), node('x')], edges: [{ id: 'e1', sourceNodeId: 'manual:node:api', targetNodeId: 'a', status: 'confirmed' }], view: { savedPaths: [{ id: 'p1', name: 'Chain', rootId: 'manual:node:api', direction: 'downstream', depth: 0 }] } } }
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: () => Promise.resolve({ plan: 'pro', features: { savedPathFilters: true }, limits: {} }), text: () => Promise.resolve('') }))
    const { usePlan } = await import('../composables/usePlan')
    await usePlan().reload()
    const spy = { ...stubs, VueFlow: { ...stubs.VueFlow, props: ['nodes', 'edges'], setup(props) { return { props } }, template: `<div><button class="select-node" @click="$emit('node-click', { node: { id: 'manual:node:api' } })">Select</button><i class="ids">{{ props.nodes.filter(n => n.type !== 'resource-section').map(n => n.id).join(',') }}</i></div>` } }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: pathGraph }, global: { stubs: spy } })
    await wrapper.get('[data-test="path-saved-select"]').setValue('p1')
    expect(wrapper.get('.ids').text().split(',').sort()).toEqual(['a', 'manual:node:api'])
    await wrapper.get('[data-test="path-delete"]').trigger('click')
    expect(wrapper.emitted('operation').at(-1)[0]).toEqual({ type: 'view.set', value: { savedPaths: [] } })

    await wrapper.get('.select-node').trigger('click')
    await wrapper.get('[data-test="path-isolate"]').trigger('click')
    await wrapper.get('[data-test="path-name"]').setValue('Mine')
    await wrapper.get('[data-test="path-save"]').trigger('click')
    const saved = wrapper.emitted('operation').at(-1)[0].value.savedPaths
    expect(saved.map(path => path.name)).toEqual(['Chain', 'Mine'])
    expect(saved[1]).toMatchObject({ rootId: 'manual:node:api', direction: 'both', depth: 0 })
  })

  it('does not offer to save a path on the Free plan', async () => {
    global.fetch = vi.fn(() => Promise.resolve({ ok: true, status: 200, headers: { get: () => 'application/json' }, json: () => Promise.resolve({ plan: 'free', features: { savedPathFilters: false }, limits: {} }), text: () => Promise.resolve('') }))
    const { usePlan } = await import('../composables/usePlan')
    await usePlan().reload()
    const wrapper = mount(ArchitectureCanvas, { props: { graph }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    await wrapper.get('[data-test="path-isolate"]').trigger('click')
    expect(wrapper.find('[data-test="path-save"]').exists()).toBe(false)
    expect(wrapper.find('[data-test="plan-note"]').exists()).toBe(true)
    expect(wrapper.find('[data-test="path-banner"]').exists()).toBe(true)
  })

  it('shows the GitHub deploy that probably replaced a missing resource in the node inspector (#238)', async () => {
    const causes = { 'manual:node:api': { name: 'Orders API', goneSince: '2026-10-08T08:20:00.000Z', cause: { confidence: 'probable', minutesBefore: 15, event: { number: 7, name: 'Deploy', repository: 'acme/api', sha: 'a'.repeat(40), actor: 'ana', at: '2026-10-08T08:05:00.000Z', url: 'https://github.com/acme/api/actions/runs/7', commit: { message: 'Release 3.9.2' } } } } }
    const wrapper = mount(ArchitectureCanvas, { props: { graph, causes }, global: { stubs } })
    expect(wrapper.find('[data-test="canvas-cause"]').exists()).toBe(false)
    await wrapper.get('.select-node').trigger('click')
    const cause = wrapper.get('[data-test="canvas-cause"]')
    expect(cause.text()).toContain('Probably deploy #7 · Deploy · acme/api')
    expect(cause.text()).toContain('aaaaaaa Release 3.9.2 · @ana')
    expect(cause.get('a').attributes('href')).toBe('https://github.com/acme/api/actions/runs/7')
  })

  it('emits a canonical manual node operation', async () => {
    const wrapper = mount(ArchitectureCanvas, { props: { graph }, global: { stubs } })
    await wrapper.get('input[placeholder="Component name"]').setValue('Orders worker')
    await wrapper.get('.canvas-create-controls select').setValue('function')
    await wrapper.get('.canvas-create-controls button').trigger('click')

    expect(wrapper.emitted('operation')[0]).toEqual([
      {
        type: 'node.upsert',
        value: {
          id: 'manual:node:generated-id',
          name: 'Orders worker',
          resourceType: 'function',
          manual: true,
        },
      },
      'Add Orders worker',
    ])
  })

  it('removes a node from the diagram only after a confirmation that says nothing is deleted in the cloud (#151)', async () => {
    const wrapper = mount(ArchitectureCanvas, { props: { graph }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    await wrapper.get('[data-test="remove-node"]').trigger('click')
    expect(wrapper.emitted('operation')).toBeUndefined()
    expect(wrapper.get('[data-test="remove-node-confirm"]').text()).toContain('nothing is deleted in the cloud')

    await wrapper.get('[data-test="remove-node-confirmed"]').trigger('click')
    expect(wrapper.emitted('operation')[0]).toEqual([
      { type: 'node.remove', subjectId: 'manual:node:api' },
      'Remove Orders API from the diagram',
    ])
  })

  it('hides a real resource in this view instead of removing it, and shows it again from Hidden in this view (#146)', async () => {
    const queue = 'arn:aws:sqs:us-east-1:123456789012:orders'
    const resourceGraph = { revision: 3, document: { nodes: [{ id: 'queue', name: 'orders', resourceType: 'sqs', arn: queue, nativeId: queue }], edges: [], layout: {} } }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: resourceGraph }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    await wrapper.get('[data-test="remove-node"]').trigger('click')
    expect(wrapper.get('[data-test="remove-node-confirm"]').text()).toContain('stays in the application')
    await wrapper.get('[data-test="remove-node-confirmed"]').trigger('click')
    expect(wrapper.emitted('operation')[0]).toEqual([{ type: 'node.hide', subjectId: 'queue' }, 'Hide orders in the diagram'])

    await wrapper.setProps({ graph: { revision: 4, document: { ...resourceGraph.document, nodes: [{ ...resourceGraph.document.nodes[0], hidden: true }] } } })
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes')).toHaveLength(0)
    expect(wrapper.get('[data-test="hidden-nodes"]').text()).toContain('orders')
    await wrapper.get('[data-test="show-node-queue"]').trigger('click')
    expect(wrapper.emitted('operation')[1]).toEqual([{ type: 'node.show', subjectId: 'queue' }, 'Show orders in the diagram'])
  })

  it('uses a wider fallback layout for large imported diagrams', () => {
    const nodes = Array.from({ length: 45 }, (_, index) => ({
      id: `node:${index}`, name: `Resource ${index}`, resourceType: 'lambda',
    }))
    // The request flow chosen explicitly: a large map without a choice opens grouped by domain (#239).
    const wrapper = mount(ArchitectureCanvas, {
      props: { graph: { revision: 1, document: { nodes, edges: [], layout: {}, view: { layoutMode: 'request-flow' } } } },
      global: { stubs },
    })

    const flowNodes = wrapper.getComponent(stubs.VueFlow).props('nodes')
    expect(flowNodes[8].position).toEqual({ x: 1840, y: 70 })
    expect(flowNodes[9].position).toEqual({ x: 80, y: 220 })
  })

  it('groups canvas controls into creation, view, filters and map layers', () => {
    const wrapper = mount(ArchitectureCanvas, { props: { graph }, global: { stubs } })

    expect(wrapper.find('.canvas-create-controls').exists()).toBe(true)
    expect(wrapper.find('.canvas-layout-controls').exists()).toBe(true)
    expect(wrapper.find('.canvas-filter-controls').exists()).toBe(true)
    expect(wrapper.find('.canvas-action-controls').exists()).toBe(true)
    expect(wrapper.get('.canvas-create-controls').text()).toContain('Add component')
    expect(wrapper.get('.canvas-layout-controls').text()).toContain('System domains')
    expect(wrapper.get('.canvas-filter-controls').text()).toContain('All providers')
    expect(wrapper.get('.canvas-action-controls').text()).toContain('Export Mermaid')
  })

  it('uses recognizable AWS service icons and simpler policy treatment', () => {
    expect(architectureResourcePresentation('lambda')).toEqual({ icon: 'square-function', tone: 'compute' })
    expect(architectureResourcePresentation('layer')).toEqual({ icon: 'layers-3', tone: 'compute' })
    expect(architectureResourcePresentation('sqs')).toEqual({ icon: 'messages-square', tone: 'application' })
    expect(architectureResourcePresentation('s3')).toEqual({ icon: 'archive', tone: 'storage' })
    expect(architectureResourcePresentation('stepfunctions')).toEqual({ icon: 'workflow', tone: 'application' })
    expect(architectureResourcePresentation('sns')).toEqual({ icon: 'megaphone', tone: 'application' })
    expect(architectureResourcePresentation('iam-policy')).toEqual({ icon: 'file-key', tone: 'security-simple' })
    expect(architectureResourcePresentation('policy')).toEqual({ icon: 'file-text', tone: 'security-simple' })
    expect(architectureResourcePresentation('api-route')).toEqual({ icon: 'route', tone: 'network' })
    expect(architectureResourcePresentation('ec2')).toEqual({ icon: 'server', tone: 'compute' })
    expect(architectureResourcePresentation('deployment')).toEqual({ icon: 'boxes', tone: 'kubernetes' })
    expect(architectureResourcePresentation('service')).toEqual({ icon: 'network', tone: 'kubernetes-network' })
    expect(architectureResourcePresentation('ingress')).toEqual({ icon: 'route', tone: 'kubernetes-network' })
    expect(architectureResourcePresentation('configmap')).toEqual({ icon: 'file-cog', tone: 'kubernetes-config' })
    expect(architectureResourcePresentation('gcp-cloud-run')).toEqual({ icon: 'cloud-cog', tone: 'compute' })
    expect(architectureResourcePresentation('gcp-load-balancer')).toEqual({ icon: 'network', tone: 'network' })
  })

  it('shows API Gateway method details and navigates to the existing Lambda reference', async () => {
    const routeGraph = {
      revision: 1,
      document: {
        nodes: [
          { id: 'route', name: 'GetOrdersMethod', resourceType: 'api-route', kind: 'AWS::ApiGateway::Method' },
          { id: 'lambda', name: 'orders-worker', resourceType: 'lambda', kind: 'AWS::Lambda::Function' },
          { id: 'bucket', name: 'audit-bucket', resourceType: 's3', kind: 'AWS::S3::Bucket' },
        ],
        edges: [{
          id: 'route-lambda', sourceNodeId: 'route', targetNodeId: 'lambda', relationType: 'routes_to',
          status: 'automatic', confidence: 0.99,
          evidence: [{
            type: 'cloudformation_reference', path: 'Resources.GetOrders.Properties.Integration.Uri',
            intrinsic: 'Fn::Sub', method: 'GET', routePath: '/orders', route: 'GET /orders',
          }, { type: 'lambda_permission', logicalId: 'GetOrdersPermission' }],
        }],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: routeGraph }, global: { stubs } })
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes')[0].data).toMatchObject({
      label: '/orders', method: 'GET', resourceType: 'api-route',
    })

    await wrapper.get('.select-node').trigger('click')
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').map(node => node.style?.opacity || 1)).toEqual([1, 1, 0.14])
    expect(wrapper.get('.component-reference').text()).toContain('orders-worker')
    expect(wrapper.get('.component-reference').text()).toContain('GET /orders')
    await wrapper.get('.component-reference').trigger('click')
    expect(wrapper.get('.canvas-inspector input').element.value).toBe('orders-worker')
    expect(wrapper.get('.api-gateway-routes').text()).toContain('GET /orders')
    expect(wrapper.get('.api-gateway-routes').text()).toContain('1 Lambda permission')
    expect(wrapper.get('.component-metadata').text()).toContain('AWS::Lambda::Function')
  })

  it('arranges request flow by graph depth in either direction', async () => {
    const document = {
      nodes: [
        { id: 'worker', name: 'Worker', resourceType: 'lambda' },
        { id: 'event', name: 'Order event', resourceType: 'eventbridge' },
        { id: 'isolated', name: 'Audit bucket', resourceType: 's3' },
        { id: 'queue', name: 'Order queue', resourceType: 'sqs' },
      ],
      edges: [
        { id: 'queue-worker', sourceNodeId: 'queue', targetNodeId: 'worker', status: 'automatic' },
        { id: 'event-queue', sourceNodeId: 'event', targetNodeId: 'queue', status: 'automatic' },
      ],
      layout: {},
    }

    expect(requestFlowLayout(document)).toEqual({
      event: { x: 80, y: 70 },
      isolated: { x: 80, y: 200 },
      queue: { x: 360, y: 70 },
      worker: { x: 640, y: 70 },
    })
    expect(requestFlowLayout(document, 'vertical')).toEqual({
      event: { x: 80, y: 70 },
      isolated: { x: 320, y: 70 },
      queue: { x: 80, y: 220 },
      worker: { x: 80, y: 370 },
    })

    const wrapper = mount(ArchitectureCanvas, {
      props: { graph: { revision: 1, document } },
      global: { stubs },
    })
    await wrapper.get('.canvas-layout-controls button').trigger('click')
    expect(wrapper.emitted('operation')[0]).toEqual([
      { type: 'layout.set', value: requestFlowLayout(document) },
      'Arrange request flow left to right',
    ])
  })

  it('arranges resources in labeled type sections with straight edges', async () => {
    const document = {
      nodes: [
        { id: 'worker-b', name: 'Worker B', resourceType: 'lambda' },
        { id: 'bucket', name: 'Audit bucket', resourceType: 's3' },
        { id: 'worker-a', name: 'Worker A', resourceType: 'lambda' },
      ],
      edges: [{ id: 'bucket-worker', sourceNodeId: 'bucket', targetNodeId: 'worker-a', status: 'automatic' }],
      layout: {},
    }
    expect(resourceTypeLayout(document)).toEqual({
      layout: {
        'worker-a': { x: 100, y: 98 },
        'worker-b': { x: 320, y: 98 },
        bucket: { x: 100, y: 324 },
      },
      sections: [
        { type: 'lambda', count: 2, x: 60, y: 50, width: 520, height: 190 },
        { type: 's3', count: 1, x: 60, y: 276, width: 300, height: 190 },
      ],
    })

    const wrapper = mount(ArchitectureCanvas, {
      props: { graph: { revision: 1, document } },
      global: { stubs },
    })
    await wrapper.get('select[title="Canvas arrangement"]').setValue('resource-type')
    expect(wrapper.emitted('operation')[0]).toEqual([
      {
        type: 'view.set',
        value: {
          layoutMode: 'resource-type', layoutDirection: 'horizontal', showEdgeLabels: false, showHealthOverlay: false, showMetricsOverlay: false, showCollectionOverlay: false, showTraceOverlay: false, showEventsOverlay: false, showRolloutsOverlay: false, showSecurityOverlay: false,
          providerFilter: 'all', systemDomainFilter: 'all', kubeContextFilter: '', namespaceFilter: '', relationTypeFilter: 'all', relationStatusFilter: 'all',
        },
      },
      'Update canvas view',
    ])
    await wrapper.get('.canvas-layout-controls button').trigger('click')

    expect(wrapper.emitted('operation')[1]).toEqual([
      { type: 'layout.set', value: resourceTypeLayout(document).layout },
      'Arrange resources by type',
    ])
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').filter(node => node.type === 'resource-section')).toHaveLength(2)
    expect(wrapper.getComponent(stubs.VueFlow).props('edges')[0].type).toBe('straight')
  })

  it('arranges resources in provider lanes with dependency-stage columns', async () => {
    const document = {
      nodes: [
        { id: 'pod', name: 'orders-pod', provider: 'kubernetes', resourceType: 'pod' },
        { id: 'ingress', name: 'orders-public', provider: 'kubernetes', resourceType: 'ingress' },
        { id: 'service', name: 'orders-api', provider: 'kubernetes', resourceType: 'service' },
        { id: 'lambda', name: 'worker', provider: 'aws', resourceType: 'lambda' },
        { id: 'event', name: 'order-event', provider: 'aws', resourceType: 'eventbridge' },
      ],
      edges: [{ id: 'ingress-service', sourceNodeId: 'ingress', targetNodeId: 'service', relationType: 'routes_to', status: 'automatic' }],
      layout: {},
    }
    const expected = providerLaneLayout(document)
    expect(expected.layout).toMatchObject({
      event: { x: 100, y: 106 },
      lambda: { x: 340, y: 106 },
      ingress: { x: 100, y: 352 },
      service: { x: 340, y: 352 },
      pod: { x: 580, y: 352 },
    })
    expect(expected.sections.map(section => [section.label, section.count])).toEqual([['AWS', 2], ['Kubernetes', 3]])

    const wrapper = mount(ArchitectureCanvas, {
      props: { graph: { revision: 1, document } },
      global: { stubs },
    })
    await wrapper.get('select[title="Canvas arrangement"]').setValue('provider-lanes')
    await wrapper.get('.canvas-layout-controls button').trigger('click')

    expect(wrapper.emitted('operation').at(-1)).toEqual([
      { type: 'layout.set', value: expected.layout },
      'Arrange provider lanes',
    ])
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').filter(node => node.type === 'resource-section').map(node => node.data.label)).toEqual(['AWS', 'Kubernetes'])
    expect(wrapper.getComponent(stubs.VueFlow).props('edges')[0].type).toBe('step')
  })

  it('arranges resources by provider first and resource type second', async () => {
    const document = {
      nodes: [
        { id: 'lambda', name: 'worker', provider: 'aws', resourceType: 'lambda' },
        { id: 'bucket', name: 'assets', provider: 'aws', resourceType: 's3' },
        { id: 'service', name: 'api', provider: 'kubernetes', resourceType: 'service' },
        { id: 'pod', name: 'api-a', provider: 'kubernetes', resourceType: 'pod' },
        { id: 'pod-b', name: 'billing-a', provider: 'kubernetes', resourceType: 'pod' },
      ],
      edges: [
        { id: 'service-pod', sourceNodeId: 'service', targetNodeId: 'pod', relationType: 'routes_to', status: 'automatic' },
        { id: 'lambda-pod-b', sourceNodeId: 'lambda', targetNodeId: 'pod-b', relationType: 'calls', status: 'automatic' },
      ],
      layout: {},
    }
    const expected = providerResourceLayout(document)
    expect(expected.sections.map(section => section.type)).toEqual([
      'provider:aws', 'provider-resource:aws:lambda', 'provider-resource:aws:s3',
      'provider:kubernetes', 'provider-resource:kubernetes:service', 'provider-resource:kubernetes:pod',
    ])
    expect(expected.sections.find(section => section.type === 'provider:aws').zIndex).toBe(-2)
    expect(expected.layout.pod.x).toBeLessThan(expected.layout['pod-b'].x)

    const wrapper = mount(ArchitectureCanvas, {
      props: { graph: { revision: 1, document } },
      global: { stubs },
    })
    await wrapper.get('select[title="Canvas arrangement"]').setValue('provider-resource')
    await wrapper.get('.canvas-layout-controls button').trigger('click')

    expect(wrapper.emitted('operation').at(-1)).toEqual([
      { type: 'layout.set', value: expected.layout },
      'Arrange provider resource sections',
    ])
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').filter(node => node.type === 'resource-section').map(node => node.zIndex)).toContain(-2)
    expect(wrapper.getComponent(stubs.VueFlow).props('edges')[0].type).toBe('step')
  })

  it('groups AWS, GCP, Kubernetes and explicit extension domains in shared system zones', async () => {
    const document = {
      nodes: [
        { id: 'aws-lb', name: 'Public edge', provider: 'aws', resourceType: 'loadbalancer' },
        { id: 'gcp-gateway', name: 'API gateway', provider: 'gcp', resourceType: 'gcp-api-gateway' },
        { id: 'future-job', name: 'Batch job', provider: 'future-cloud', resourceType: 'batch-job', systemDomain: 'compute' },
        { id: 'sql', name: 'Orders database', provider: 'gcp', resourceType: 'gcp-cloud-sql' },
      ],
      edges: [{ id: 'gateway-lb', sourceNodeId: 'gcp-gateway', targetNodeId: 'aws-lb', status: 'automatic' }],
      layout: {},
    }
    const arranged = systemDomainLayout(document)
    expect(systemDomainForNode(document.nodes[2])).toBe('compute')
    expect(arranged.sections.map(section => [section.domain, section.count])).toEqual([
      ['entry', 2], ['compute', 1], ['data', 1],
    ])
    expect(arranged.layout['aws-lb'].x).toBeLessThan(arranged.layout['future-job'].x)
    expect(arranged.layout['gcp-gateway'].x).toBeLessThan(arranged.layout['future-job'].x)

    const wrapper = mount(ArchitectureCanvas, {
      props: { graph: { revision: 1, document } },
      global: { stubs },
    })
    await wrapper.get('select[title="Canvas arrangement"]').setValue('system-domains')
    await wrapper.get('.canvas-layout-controls button').trigger('click')
    expect(wrapper.emitted('operation').at(-1)).toEqual([
      { type: 'layout.set', value: arranged.layout },
      'Arrange system domains',
    ])
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').filter(node => node.type === 'resource-section').map(node => node.data.label)).toEqual([
      'Entry points', 'Execution', 'Data',
    ])
  })

  it('filters by system domain across providers and searches visible resource names', async () => {
    const filterGraph = {
      revision: 1,
      document: {
        nodes: [
          { id: 'aws-edge', name: 'Public edge', provider: 'aws', resourceType: 'loadbalancer' },
          { id: 'gcp-edge', name: 'Orders gateway', provider: 'gcp', resourceType: 'gcp-api-gateway' },
          { id: 'worker', name: 'Orders worker', provider: 'kubernetes', resourceType: 'pod' },
        ],
        edges: [], layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: filterGraph }, global: { stubs } })
    await wrapper.get('select[title="Filter system domain"]').setValue('entry')
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').map(node => node.id)).toEqual(['aws-edge', 'gcp-edge'])
    await wrapper.get('.canvas-search input').setValue('ORDERS')
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').map(node => node.id)).toEqual(['gcp-edge'])
    expect(wrapper.emitted('operation').at(-1)[0].value).toMatchObject({ systemDomainFilter: 'entry' })
  })

  it('restores persisted canvas view preferences on reload', () => {
    const document = {
      nodes: [{ id: 'worker', name: 'Worker', resourceType: 'lambda' }],
      edges: [],
      layout: { worker: { x: 100, y: 98 } },
      view: { layoutMode: 'resource-type', layoutDirection: 'vertical', showEdgeLabels: true },
    }
    const wrapper = mount(ArchitectureCanvas, {
      props: { graph: { revision: 4, document } },
      global: { stubs },
    })

    expect(wrapper.get('select[title="Canvas arrangement"]').element.value).toBe('resource-type')
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').some(node => node.type === 'resource-section')).toBe(true)
    expect(wrapper.get('button[title="Toggle relationship labels"]').classes()).toContain('primary')
    expect(wrapper.emitted('operation')).toBeUndefined()
  })

  it('only shows the health overlay badge after the Health toggle is enabled', async () => {
    const healthGraph = {
      revision: 1,
      document: {
        nodes: [
          { id: 'deploy', name: 'orders-api', resourceType: 'deployment', provider: 'kubernetes', health: { status: 'degraded' } },
          { id: 'svc', name: 'orders-svc', resourceType: 'service', provider: 'kubernetes', health: { status: 'healthy' } },
          { id: 'stale-node', name: 'legacy-queue', resourceType: 'sqs', syncState: 'stale' },
        ],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: healthGraph }, global: { stubs } })
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').every(node => node.data.health == null)).toBe(true)

    await wrapper.get('button[title="Toggle health/freshness overlay"]').trigger('click')
    expect(wrapper.emitted('operation')[0][0]).toEqual({
      type: 'view.set',
      value: {
        layoutMode: 'request-flow', layoutDirection: 'horizontal', showEdgeLabels: false, showHealthOverlay: true, showMetricsOverlay: false, showCollectionOverlay: false, showTraceOverlay: false, showEventsOverlay: false, showRolloutsOverlay: false, showSecurityOverlay: false,
        providerFilter: 'all', systemDomainFilter: 'all', kubeContextFilter: '', namespaceFilter: '', relationTypeFilter: 'all', relationStatusFilter: 'all',
      },
    })
    const nodes = wrapper.getComponent(stubs.VueFlow).props('nodes')
    expect(nodes.find(node => node.id === 'deploy').data.health).toEqual({ status: 'degraded', label: 'Degraded' })
    expect(nodes.find(node => node.id === 'svc').data.health).toEqual({ status: 'healthy', label: 'Healthy' })
    expect(nodes.find(node => node.id === 'stale-node').data.health.status).toBe('stale')
  })

  it('goes to the first degraded resource and can take the whole window', async () => {
    const graph = {
      revision: 1,
      document: {
        nodes: [
          { id: 'svc', name: 'orders-svc', resourceType: 'service', provider: 'kubernetes', health: { status: 'healthy' } },
          { id: 'deploy', name: 'orders-api', resourceType: 'deployment', provider: 'kubernetes', health: { status: 'degraded' } },
        ],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph }, global: { stubs } })
    await nextTick()
    const goToIssue = wrapper.get('[data-test="canvas-go-to-issue"]')
    expect(goToIssue.text()).toContain('(1)')
    await goToIssue.trigger('click')
    expect(wrapper.emitted('resource-selected').at(-1)[0].id).toBe('deploy')

    const expand = wrapper.get('[data-test="canvas-expand"]')
    await expand.trigger('click')
    expect(wrapper.get('[data-test="canvas-shell"]').classes()).toContain('is-expanded')
    globalThis.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await nextTick()
    expect(wrapper.get('[data-test="canvas-shell"]').classes()).not.toContain('is-expanded')
    wrapper.unmount()
  })

  it('shows opt-in metric summaries on canvas nodes', async () => {
    const metricsGraph = {
      revision: 1,
      document: {
        nodes: [{ id: 'worker', name: 'Worker', resourceType: 'lambda' }],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, {
      props: { graph: metricsGraph, metrics: { worker: { loading: false, items: [{ key: 'duration_ms', label: 'Duration', value: '42 ms' }] } } },
      global: { stubs },
    })

    await wrapper.get('button[title="Toggle resource metrics overlay"]').trigger('click')
    const node = wrapper.getComponent(stubs.VueFlow).props('nodes').find(item => item.id === 'worker')
    expect(node.data.metrics.items[0]).toEqual({ key: 'duration_ms', label: 'Duration', value: '42 ms' })
    expect(wrapper.emitted('operation')[0][0].value.showMetricsOverlay).toBe(true)
  })

  it('shows opt-in collection status on observable nodes', async () => {
    const collectionGraph = {
      revision: 1,
      document: {
        nodes: [{ id: 'worker', name: 'Worker', resourceType: 'lambda' }],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, {
      props: { graph: collectionGraph, collection: { worker: { status: 'partial', label: 'Partial', icon: 'triangle-alert', detail: 'Partial collection' } } },
      global: { stubs },
    })

    await wrapper.get('button[title="Toggle collection status overlay"]').trigger('click')
    const node = wrapper.getComponent(stubs.VueFlow).props('nodes').find(item => item.id === 'worker')
    expect(node.data.collection).toMatchObject({ status: 'partial', label: 'Partial' })
    expect(wrapper.emitted('operation')[0][0].value.showCollectionOverlay).toBe(true)
  })

  it('shows opt-in Kubernetes warning events on canvas nodes and requests them on first toggle', async () => {
    const eventsGraph = {
      revision: 1,
      document: {
        nodes: [{ id: 'deploy', name: 'orders-api', resourceType: 'deployment', provider: 'kubernetes', kind: 'Deployment' }],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: eventsGraph }, global: { stubs } })

    await wrapper.get('button[title="Toggle Kubernetes warning events overlay"]').trigger('click')
    expect(wrapper.emitted('request-events')).toHaveLength(1)
    expect(wrapper.emitted('operation')[0][0].value.showEventsOverlay).toBe(true)
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').find(item => item.id === 'deploy').data.events).toBeNull()

    await wrapper.setProps({ events: { deploy: { count: 3, detail: '2× BackOff · 1× FailedMount' } } })
    const node = wrapper.getComponent(stubs.VueFlow).props('nodes').find(item => item.id === 'deploy')
    expect(node.data.events).toEqual({ count: 3, detail: '2× BackOff · 1× FailedMount' })
  })

  it('loads and displays opt-in rollout and security overlays on eligible nodes', async () => {
    const overlayGraph = {
      revision: 1,
      document: {
        nodes: [{ id: 'deploy', name: 'api', provider: 'kubernetes', kind: 'Deployment', resourceType: 'deployment' }],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: overlayGraph }, global: { stubs } })

    await wrapper.get('button[title="Toggle Kubernetes Deployment rollout history"]').trigger('click')
    expect(wrapper.emitted('request-rollouts')).toHaveLength(1)
    expect(wrapper.emitted('operation')[0][0].value.showRolloutsOverlay).toBe(true)
    await wrapper.setProps({ rollouts: { deploy: { revision: 7, status: 'degraded', detail: 'Revision 7 · 1/2 ready' } } })
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes')[0].data.rollout).toMatchObject({ revision: 7, status: 'degraded' })

    await wrapper.get('button[title="Toggle security findings overlay"]').trigger('click')
    expect(wrapper.emitted('request-security')).toHaveLength(1)
    expect(wrapper.emitted('operation')[1][0].value.showSecurityOverlay).toBe(true)
    await wrapper.setProps({ security: { deploy: { count: 2, severity: 'high', detail: 'k8s.privileged: api' } } })
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes')[0].data.security).toMatchObject({ count: 2, severity: 'high' })
  })

  it('expands canvas spacing when operational overlays make nodes larger', async () => {
    const overlayGraph = {
      revision: 1,
      document: {
        nodes: [
          { id: 'api', name: 'API', resourceType: 'service', provider: 'kubernetes' },
          { id: 'worker', name: 'Worker', resourceType: 'deployment', provider: 'kubernetes' },
          { id: 'pod', name: 'Pod', resourceType: 'pod', provider: 'kubernetes' },
        ],
        edges: [
          { id: 'api-worker', sourceNodeId: 'api', targetNodeId: 'worker', relationType: 'routes_to', status: 'automatic' },
          { id: 'worker-pod', sourceNodeId: 'worker', targetNodeId: 'pod', relationType: 'owns', status: 'automatic' },
        ],
        layout: {},
        view: { layoutMode: 'provider-resource' },
      },
    }
    const wrapper = mount(ArchitectureCanvas, {
      props: {
        graph: overlayGraph,
        metrics: { api: { loading: false, items: [{ key: 'cpu_cores', label: 'CPU', value: '1' }] } },
        collection: { api: { status: 'completed', label: 'Completed', icon: 'check-circle-2', detail: 'ok' } },
      },
      global: { stubs },
    })
    const initialNodes = wrapper.getComponent(stubs.VueFlow).props('nodes')
    const initialPodY = initialNodes.find(node => node.id === 'pod').position.y

    await wrapper.get('button[title="Toggle resource metrics overlay"]').trigger('click')
    await wrapper.get('button[title="Toggle collection status overlay"]').trigger('click')

    const expandedNodes = wrapper.getComponent(stubs.VueFlow).props('nodes')
    expect(expandedNodes.find(node => node.id === 'pod').position.y).toBeGreaterThan(initialPodY)
    expect(expandedNodes.filter(node => node.type === 'resource-section').find(node => node.data.label === 'Kubernetes / Kubernetes Pod').position.y).toBeGreaterThan(
      initialNodes.filter(node => node.type === 'resource-section').find(node => node.data.label === 'Kubernetes / Kubernetes Pod').position.y,
    )
  })

  it('keeps the current local layout mode when a graph refresh has no persisted view yet', async () => {
    const document = {
      nodes: [{ id: 'worker', name: 'Worker', resourceType: 'lambda' }],
      edges: [],
      layout: { worker: { x: 100, y: 98 } },
    }
    const wrapper = mount(ArchitectureCanvas, {
      props: { graph: { revision: 4, document } },
      global: { stubs },
    })

    await wrapper.get('select[title="Canvas arrangement"]').setValue('resource-type')
    expect(wrapper.get('select[title="Canvas arrangement"]').element.value).toBe('resource-type')

    await wrapper.setProps({
      graph: { revision: 5, document: { nodes: document.nodes, edges: [], layout: document.layout } },
    })

    expect(wrapper.get('select[title="Canvas arrangement"]').element.value).toBe('resource-type')
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').some(node => node.type === 'resource-section')).toBe(true)
  })

  it('removes focus attenuation when the canvas selection is cleared', async () => {
    const routeGraph = {
      revision: 1,
      document: {
        nodes: [
          { id: 'api', name: 'API', resourceType: 'api' },
          { id: 'worker', name: 'Worker', resourceType: 'lambda' },
          { id: 'bucket', name: 'Bucket', resourceType: 's3' },
        ],
        edges: [{ id: 'api-worker', sourceNodeId: 'api', targetNodeId: 'worker', status: 'automatic' }],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: routeGraph }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes')[2].style.opacity).toBe(0.14)

    await wrapper.get('.clear-pane').trigger('click')
    expect(wrapper.find('.canvas-inspector').exists()).toBe(false)
    expect(wrapper.getComponent(stubs.VueFlow).props('nodes').every(node => node.style?.opacity == null)).toBe(true)
  })

  it('only keeps relationship labels on edges related to the selected node', async () => {
    const labeledGraph = {
      revision: 1,
      document: {
        nodes: [
          { id: 'api', name: 'API', resourceType: 'api' },
          { id: 'worker', name: 'Worker', resourceType: 'lambda' },
          { id: 'bucket', name: 'Bucket', resourceType: 's3' },
          { id: 'queue', name: 'Queue', resourceType: 'sqs' },
        ],
        edges: [
          { id: 'api-worker', sourceNodeId: 'api', targetNodeId: 'worker', relationType: 'routes_to', status: 'automatic' },
          { id: 'bucket-queue', sourceNodeId: 'bucket', targetNodeId: 'queue', relationType: 'triggers', status: 'automatic' },
        ],
        layout: {},
        view: { layoutMode: 'request-flow', layoutDirection: 'horizontal', showEdgeLabels: true },
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: labeledGraph }, global: { stubs } })
    expect(wrapper.getComponent(stubs.VueFlow).props('edges').map(edge => edge.label)).toEqual(['routes to', 'triggers'])

    await wrapper.get('.select-node').trigger('click')
    const edges = wrapper.getComponent(stubs.VueFlow).props('edges')
    expect(edges.map(edge => edge.label)).toEqual(['routes to', undefined])
    expect(edges[0].labelBgStyle).toMatchObject({ fill: '#1f6feb' })
    expect(edges[1].style.opacity).toBe(0.035)
  })

  it('filters visible canvas relationships by type and status', async () => {
    const filteredGraph = {
      revision: 1,
      document: {
        nodes: [
          { id: 'api', name: 'API', resourceType: 'api' },
          { id: 'worker', name: 'Worker', resourceType: 'lambda' },
          { id: 'bucket', name: 'Bucket', resourceType: 's3' },
        ],
        edges: [
          { id: 'api-worker', sourceNodeId: 'api', targetNodeId: 'worker', relationType: 'routes_to', status: 'automatic' },
          { id: 'worker-bucket', sourceNodeId: 'worker', targetNodeId: 'bucket', relationType: 'uses', status: 'suggested' },
        ],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: filteredGraph }, global: { stubs } })

    await wrapper.get('select[title="Filter relationship type"]').setValue('uses')
    expect(wrapper.getComponent(stubs.VueFlow).props('edges').map(edge => edge.id)).toEqual(['worker-bucket'])
    expect(wrapper.emitted('operation')[0][0].value).toMatchObject({ relationTypeFilter: 'uses', relationStatusFilter: 'all' })

    await wrapper.get('select[title="Filter relationship status"]').setValue('automatic')
    expect(wrapper.getComponent(stubs.VueFlow).props('edges')).toHaveLength(0)
    expect(wrapper.emitted('operation')[1][0].value).toMatchObject({ relationTypeFilter: 'uses', relationStatusFilter: 'automatic' })
  })

  it('opens the inspector and emits a partial node update', async () => {
    const wrapper = mount(ArchitectureCanvas, { props: { graph }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    await wrapper.get('.canvas-inspector input').setValue('Public Orders API')
    await wrapper.get('.canvas-inspector .primary').trigger('click')

    expect(wrapper.emitted('operation')[0]).toEqual([
      {
        type: 'node.upsert',
        value: { id: 'manual:node:api', name: 'Public Orders API', resourceType: 'api' },
      },
      'Update Public Orders API',
    ])
  })

  it('opens the selected Step Functions workflow diagram', async () => {
    const workflow = {
      revision: 1,
      document: {
        nodes: [{ id: 'aws:workflow', name: 'ProcessOrder', resourceType: 'stepfunctions' }],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: workflow }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    await wrapper.get('.canvas-inspector > button.btn').trigger('click')

    expect(wrapper.emitted('inspect-workflow')).toEqual([[workflow.document.nodes[0]]])
  })

  it('a Docker container opens in Docker and a database connection in the Databases viewer (#197)', async () => {
    const graph = {
      revision: 1,
      document: {
        nodes: [
          { id: 'docker:db', name: 'shop-db-1', provider: 'docker', resourceType: 'docker-container', dockerHostId: 'h1' },
        ],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    await wrapper.findAll('.component-node-actions button').find(button => button.text().includes('Open in Docker')).trigger('click')
    expect(wrapper.emitted('node-action')[0]).toEqual([{ action: 'docker-detail', node: graph.document.nodes[0] }])
    await wrapper.setProps({ graph: { ...graph, revision: 2, document: { ...graph.document, nodes: [{ id: 'mysql:c', name: 'shop', provider: 'mysql', resourceType: 'database-connection', connectionId: 'p1' }] } } })
    await wrapper.get('.select-node').trigger('click')
    await wrapper.findAll('.component-node-actions button').find(button => button.text().includes('Open in Databases')).trigger('click')
    expect(wrapper.emitted('node-action').at(-1)[0].action).toBe('database-open:p1')
  })

  it('exposes Kubernetes node navigation actions', async () => {
    const kubeGraph = {
      revision: 1,
      document: {
        nodes: [{
          id: 'k8s:deploy', name: 'orders-api', resourceType: 'service',
          provider: 'kubernetes', kind: 'Deployment', kubeContext: 'orders-eks', namespace: 'orders',
        }],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: kubeGraph }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    const actionButtons = wrapper.findAll('.component-node-actions button')
    expect(actionButtons).toHaveLength(5)

    await actionButtons[0].trigger('click')
    expect(wrapper.emitted('node-action')[0]).toEqual([{ action: 'kubernetes-logs', node: kubeGraph.document.nodes[0] }])

    await actionButtons[1].trigger('click')
    expect(wrapper.emitted('node-action')[1]).toEqual([{ action: 'inline-logs', node: kubeGraph.document.nodes[0] }])

    await actionButtons[2].trigger('click')
    expect(wrapper.emitted('node-action')[2]).toEqual([{ action: 'kubernetes-log-suggestions', node: kubeGraph.document.nodes[0] }])

    await actionButtons[4].trigger('click')
    expect(wrapper.emitted('node-action')[3]).toEqual([{ action: 'kubernetes-pods', node: kubeGraph.document.nodes[0] }])
  })

  it('exposes AWS Lambda node navigation actions', async () => {
    const lambdaGraph = {
      revision: 1,
      document: {
        nodes: [{ id: 'aws:fn', name: 'process-order', resourceType: 'lambda' }],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: lambdaGraph }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    const actionButtons = wrapper.findAll('.component-node-actions button')
    expect(actionButtons).toHaveLength(3)

    await actionButtons[1].trigger('click')
    expect(wrapper.emitted('node-action')[0]).toEqual([{ action: 'inline-logs', node: lambdaGraph.document.nodes[0] }])

    await actionButtons[2].trigger('click')
    expect(wrapper.emitted('node-action')[1]).toEqual([{ action: 'aws-detail', node: lambdaGraph.document.nodes[0] }])
  })

  it('exposes resource-level observability metrics navigation when linked', async () => {
    const lambdaGraph = {
      revision: 1,
      document: {
        nodes: [{ id: 'aws:fn', name: 'process-order', resourceType: 'lambda' }],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: lambdaGraph, observabilityEnabled: true }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    const actionButtons = wrapper.findAll('.component-node-actions button')
    expect(actionButtons).toHaveLength(5)

    await actionButtons[3].trigger('click')
    expect(wrapper.emitted('node-action')[0]).toEqual([{ action: 'observability-metrics', node: lambdaGraph.document.nodes[0] }])

    await actionButtons[4].trigger('click')
    expect(wrapper.emitted('node-action')[1]).toEqual([{ action: 'inline-metrics', node: lambdaGraph.document.nodes[0] }])
  })

  it('exposes resource-level observability traces for Step Functions when linked', async () => {
    const workflowGraph = {
      revision: 1,
      document: {
        nodes: [{ id: 'aws:workflow', name: 'ProcessOrder', resourceType: 'stepfunctions', arn: 'arn:aws:states:us-east-1:123:stateMachine:orders' }],
        edges: [],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: workflowGraph, observabilityEnabled: true }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    const actionButtons = wrapper.findAll('.component-node-actions button')
    expect(actionButtons).toHaveLength(2)

    await actionButtons[1].trigger('click')
    expect(wrapper.emitted('node-action')[0]).toEqual([{ action: 'observability-traces', node: workflowGraph.document.nodes[0] }])
  })

  it('does not show navigation actions for unsupported resource types', async () => {
    const wrapper = mount(ArchitectureCanvas, { props: { graph }, global: { stubs } })
    await wrapper.get('.select-node').trigger('click')
    expect(wrapper.find('.component-node-actions').exists()).toBe(false)
  })

  it('highlights the nodes and relationships contained in a process trace', async () => {
    const traceGraph = {
      revision: 1,
      document: {
        nodes: [
          { id: 'workflow', name: 'Orders workflow', resourceType: 'stepfunctions' },
          { id: 'worker', name: 'Orders worker', resourceType: 'lambda' },
          { id: 'audit', name: 'Audit bucket', resourceType: 's3' },
        ],
        edges: [
          { id: 'workflow-worker', sourceNodeId: 'workflow', targetNodeId: 'worker', relationType: 'invokes', status: 'automatic' },
          { id: 'worker-audit', sourceNodeId: 'worker', targetNodeId: 'audit', relationType: 'accesses', status: 'automatic' },
        ],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, {
      props: {
        graph: traceGraph,
        traceEnabled: true,
        trace: { executionName: 'run-42', nodeIds: ['workflow', 'worker'], edgeIds: ['workflow-worker'] },
      },
      global: { stubs },
    })

    await wrapper.get('button[title="Highlight the latest process trace"]').trigger('click')
    const flow = wrapper.getComponent(stubs.VueFlow)
    expect(flow.props('nodes').find(node => node.id === 'worker').data.trace).toEqual({ sequence: 2, detail: 'run-42 · step 2' })
    expect(flow.props('edges').find(edge => edge.id === 'workflow-worker').style).toMatchObject({ stroke: '#f778ba', strokeWidth: 3, opacity: 1 })
    expect(flow.props('edges').find(edge => edge.id === 'worker-audit').style.opacity).toBe(0.1)
    expect(wrapper.emitted('request-trace')).toBeUndefined()
  })

  it('emits canonical relationship and rounded layout operations', async () => {
    const wrapper = mount(ArchitectureCanvas, { props: { graph }, global: { stubs } })
    await wrapper.get('.connect-nodes').trigger('click')
    await wrapper.get('.drag-node').trigger('click')

    expect(wrapper.emitted('operation')[0][0]).toEqual({
      type: 'edge.upsert',
      value: {
        id: 'manual:edge:generated-id',
        sourceNodeId: 'manual:node:api',
        targetNodeId: 'manual:node:db',
        relationType: 'depends_on',
        status: 'manual',
        confidence: 1,
        evidence: [],
      },
    })
    expect(wrapper.emitted('operation')[1]).toEqual([
      { type: 'layout.set', value: { 'manual:node:api': { x: 92, y: 119 } } },
      'Move Orders API',
    ])
  })

  it('reviews an automatic relationship without changing its evidence in the client', async () => {
    const relationshipGraph = {
      revision: 3,
      document: {
        nodes: [
          { id: 'node:worker', name: 'Worker', resourceType: 'lambda' },
          { id: 'node:queue', name: 'Queue', resourceType: 'sqs' },
        ],
        edges: [{
          id: 'edge:queue-worker', sourceNodeId: 'node:queue', targetNodeId: 'node:worker',
          relationType: 'triggers', status: 'automatic', confidence: 0.99,
          evidence: [{ type: 'cloudformation_reference', intrinsic: 'AWS::Lambda::EventSourceMapping', path: 'Resources.QueueMapping.Properties' }],
        }],
        layout: {},
      },
    }
    const wrapper = mount(ArchitectureCanvas, { props: { graph: relationshipGraph }, global: { stubs } })
    await wrapper.get('.select-edge').trigger('click')
    expect(wrapper.get('.relationship-direction').text()).toContain('triggers')
    expect(wrapper.get('.relationship-status').text()).toContain('Automatic · 99%')
    await wrapper.get('.canvas-inspector .danger').trigger('click')

    expect(wrapper.emitted('operation')[0]).toEqual([
      { type: 'edge.review', subjectId: 'edge:queue-worker', value: { decision: 'reject' } },
      'Reject inferred relationship',
    ])
  })

  it('downloads a Mermaid file describing the visible nodes and relationships', async () => {
    const relationshipGraph = {
      revision: 3,
      document: {
        nodes: [
          { id: 'node:worker', name: 'Worker', resourceType: 'lambda' },
          { id: 'node:queue', name: 'Queue', resourceType: 'sqs' },
        ],
        edges: [{
          id: 'edge:queue-worker', sourceNodeId: 'node:queue', targetNodeId: 'node:worker',
          relationType: 'triggers', status: 'automatic', confidence: 0.99, evidence: [],
        }],
        layout: {},
      },
    }
    const createObjectURL = vi.fn(() => 'blob:mock')
    const revokeObjectURL = vi.fn()
    vi.stubGlobal('URL', { ...URL, createObjectURL, revokeObjectURL })
    const clickSpy = vi.fn()
    const originalCreateElement = document.createElement.bind(document)
    const createElementSpy = vi.spyOn(document, 'createElement').mockImplementation(tag => {
      if (tag !== 'a') return originalCreateElement(tag)
      return { click: clickSpy, set href(_value) {}, set download(_value) {} }
    })

    const wrapper = mount(ArchitectureCanvas, { props: { graph: relationshipGraph }, global: { stubs } })
    await wrapper.get('button[title="Download the diagram as a Mermaid file"]').trigger('click')

    expect(clickSpy).toHaveBeenCalled()
    const blob = createObjectURL.mock.calls[0][0]
    const text = await blob.text()
    expect(text).toContain('flowchart LR')
    expect(text).toContain('["Worker [Lambda]"]')
    expect(text).toContain('["Queue [SQS queue]"]')
    expect(text).toContain('-->|triggers|')

    createElementSpy.mockRestore()
  })
})
