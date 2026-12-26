'use strict';
// MCP tools for Docker hosts (#197, #198): hosts by name, inventory sections and filters, a
// container with logs only when the host allows them, the Advisor brief, and the plugin gate.

const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('./kuaMcp.mjs');
const text = result => result.content.map(item => item.text).join('\n');

const HOSTS = [{ id: 'h1', name: 'laptop', transport: 'local', aiAccess: 'inventory' }, { id: 'h2', name: 'build-01', transport: 'ssh', host: 'build-01.lan', aiAccess: 'logs' }];
const INVENTORY = {
  server: { engine: 'docker', version: '27.3.1' }, readAt: '2026-12-26T10:00:00Z',
  containers: { available: true, items: [{ name: 'shop-web-1', image: 'nginx:1.27', state: 'running', compose: { project: 'shop', service: 'web' } }, { name: 'old-job', image: 'busybox', state: 'exited', compose: null }] },
  images: { available: true, items: [] }, volumes: { available: false, reason: 'forbidden', items: [] }, networks: { available: true, items: [] },
  compose: [{ name: 'shop', services: ['web'], running: 1, total: 1 }], totals: { containers: 2, running: 1 },
};
const DETAIL = { id: 'c1', name: 'shop-web-1', state: { running: true }, env: [{ name: 'API_TOKEN', value: '[masked]' }] };
const REPORT = {
  generatedAt: '2026-12-26T10:00:00Z', scope: { profileId: 'h2' }, categories: ['security'], summary: {}, unavailable: [], fromCache: false,
  findings: [{ id: 'docker.socket_mounted', category: 'security', severity: 'high', count: 1, params: {}, docs: 'https://docs.docker.com/engine/security/protect-access/', resources: [{ kind: 'container', name: 'portainer', detail: '/var/run/docker.sock → /var/run/docker.sock' }], truncated: false }],
};

function fakeKua(routes) {
  const calls = [];
  const request = async (url, options = {}) => {
    const pathname = url.split('?')[0];
    if (!(pathname in routes)) throw new Error(`unexpected ${url}`);
    calls.push({ url, headers: options.headers || {} });
    const value = routes[pathname];
    return typeof value === 'function' ? value(url, options.headers || {}) : value;
  };
  return { request, calls };
}

const routes = (extra = {}) => ({
  '/api/plugins/providers': { providers: [{ id: 'docker', active: true }] },
  '/api/cloud/docker/hosts': { hosts: HOSTS },
  '/api/cloud/docker/inventory': INVENTORY,
  '/api/cloud/docker/containers/shop-web-1': DETAIL,
  '/api/cloud/docker/containers/shop-web-1/logs': { lines: [{ stream: 'stderr', at: null, text: 'warn: slow' }] },
  '/api/cloud/docker/containers/shop-web-1/stats': { cpuPercent: 3.5 },
  '/api/cloud/docker/advisor': REPORT,
  ...extra,
});

test('hosts are listed with what agents may read, and picked by name', async () => {
  const { createKuaMcp } = await load();
  const { request, calls } = fakeKua(routes());
  const mcp = createKuaMcp({ request, version: '2.0.0' });
  assert.deepEqual(JSON.parse(text(await mcp.callTool('list_docker_hosts', {}))).hosts, HOSTS);
  const several = await mcp.callTool('docker_inventory', {});
  assert.equal(several.isError, true);
  assert.match(text(several), /Several Docker hosts.*laptop \(h1, agents: inventory\)/);
  const overview = JSON.parse(text(await mcp.callTool('docker_inventory', { host: 'laptop' })));
  assert.equal(calls.at(-1).headers['X-Profile-Id'], 'h1');
  assert.deepEqual(overview.unavailable, [{ section: 'volumes', reason: 'forbidden' }]);
  assert.deepEqual(overview.compose[0].services, ['web']);
  const containers = JSON.parse(text(await mcp.callTool('docker_inventory', { host: 'h1', section: 'containers', filter: 'shop' })));
  assert.deepEqual(containers.containers.map(item => item.name), ['shop-web-1']);
  assert.match(text(await mcp.callTool('docker_inventory', { host: 'nope' })), /No Docker host "nope"/);
});

test('a container: configuration always, logs only when the host allows them', async () => {
  const { createKuaMcp } = await load();
  const { request, calls } = fakeKua(routes());
  const mcp = createKuaMcp({ request, version: '2.0.0' });
  const inventoryOnly = JSON.parse(text(await mcp.callTool('docker_container', { host: 'laptop', container: 'shop-web-1', logs: true })));
  assert.equal(inventoryOnly.logs, null);
  assert.match(inventoryOnly.next, /not its logs/);
  assert.ok(!calls.some(call => call.url.includes('/logs')), 'no log read for a host that does not allow it');
  const withLogs = JSON.parse(text(await mcp.callTool('docker_container', { host: 'build-01', container: 'shop-web-1', logs: true, tail: 50 })));
  assert.deepEqual(withLogs.logs, [{ stream: 'stderr', at: null, text: 'warn: slow' }]);
  assert.equal(withLogs.stats.cpuPercent, 3.5);
  assert.match(withLogs.notice, /model provider/);
  assert.ok(calls.some(call => call.url === '/api/cloud/docker/containers/shop-web-1/logs?tail=50'));
  assert.equal(withLogs.container.env[0].value, '[masked]');
});

test('docker_advisor gives the Advisor brief of a host', async () => {
  const { createKuaMcp } = await load();
  const { request, calls } = fakeKua(routes());
  const mcp = createKuaMcp({ request, version: '2.0.0' });
  const md = text(await mcp.callTool('docker_advisor', { host: 'build-01', refresh: true }));
  assert.ok(calls.some(call => call.url === '/api/cloud/docker/advisor?refresh=1' && call.headers['X-Profile-Id'] === 'h2'));
  assert.match(md, /portainer/);
  assert.match(md, /build-01/);
  assert.equal(JSON.parse(text(await mcp.callTool('docker_advisor', { host: 'h2', format: 'json' }))).findings[0].id, 'docker.socket_mounted');
});

test('with the Docker plugin off its tools are hidden and say where to turn it on', async () => {
  const { createKuaMcp, TOOLS } = await load();
  const { request } = fakeKua(routes({ '/api/plugins/providers': { providers: [{ id: 'docker', active: false }] } }));
  const mcp = createKuaMcp({ request, version: '2.0.0' });
  const { result } = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(result.tools.length, TOOLS.length - 8);
  assert.ok(!result.tools.some(tool => /docker/.test(tool.name)));
  assert.match(text(await mcp.callTool('docker_advisor', {})), /Docker plugin is turned off.*PLUGIN_DISABLED/);
});

test('actions are requested for the user to approve, only where the host allows them', async () => {
  const { createKuaMcp } = await load();
  const hosts = [...HOSTS, { id: 'h3', name: 'staging', transport: 'tcp', aiAccess: 'actions' }];
  const posted = [];
  const { request } = fakeKua(routes({
    '/api/cloud/docker/hosts': { hosts },
    '/api/cloud/docker/actions': (url, headers) => (url.includes('?') ? { actions: [{ id: 'r1', status: 'pending' }] } : (posted.push(headers), { id: 'r1', status: 'pending', action: 'restart', target: { id: 'c1', name: 'shop-web-1' } })),
    '/api/cloud/docker/actions/r1': { id: 'r1', status: 'applied' },
  }));
  const original = request;
  const bodies = [];
  const mcp = createKuaMcp({ request: (url, options = {}) => { if (options.body) bodies.push(options.body); return original(url, options) }, version: '2.0.0' });
  const refused = await mcp.callTool('request_docker_action', { host: 'build-01', action: 'restart', container: 'shop-web-1', reason: 'stuck' });
  assert.equal(refused.isError, true);
  assert.match(text(refused), /not allowed AI agents to request actions on build-01 \(they allow: logs\)/);
  assert.equal((await mcp.callTool('request_docker_action', { host: 'staging', action: 'restart', reason: 'stuck' })).isError, true, 'container is required');
  assert.equal((await mcp.callTool('request_docker_action', { host: 'staging', action: 'exec', container: 'x', reason: 'r' })).isError, true);
  const asked = JSON.parse(text(await mcp.callTool('request_docker_action', { host: 'staging', action: 'restart', container: 'shop-web-1', reason: 'stuck worker' })));
  assert.equal(asked.status, 'pending');
  assert.match(asked.next, /approve or reject it in the KUA desktop app/);
  assert.equal(posted[0]['X-Profile-Id'], 'h3');
  assert.deepEqual(bodies[0], { action: 'restart', container: 'shop-web-1', kinds: undefined, reason: 'stuck worker' });
  assert.equal(JSON.parse(text(await mcp.callTool('get_docker_action', { host: 'staging', requestId: 'r1' }))).status, 'applied');
  assert.equal(JSON.parse(text(await mcp.callTool('get_docker_action', { host: 'staging', status: 'pending' }))).actions.length, 1);
  const { result } = await mcp.handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.equal(result.tools.find(item => item.name === 'request_docker_action').annotations.destructiveHint, false);
  // A host that allows actions also gives logs.
  const detail = JSON.parse(text(await mcp.callTool('docker_container', { host: 'staging', container: 'shop-web-1', logs: true })));
  assert.equal(detail.logs.length, 1);
});

test('container log intelligence: cached containers, the brief, and search by meaning on a host', async () => {
  const { createKuaMcp } = await load();
  const INTEL = {
    group: 'shop-api-1', provider: 'docker', window: { from: '2026-12-25T12:00:00Z', to: '2026-12-26T12:00:00Z' }, totals: { events: 120, errors: 30, warnings: 2 },
    signatures: [{ signature: 'ERROR connect ECONNREFUSED <ip>:<num>', level: 'error', count: 30, category: 'network' }], recommendations: [], anomalies: [], sensitive: [], resources: [],
  }
  const { request, calls } = fakeKua(routes({
    '/api/cloud/docker/logs/log-cache': { groups: [{ logGroup: 'shop-api-1', events: 120, bytes: 9000, lastSyncAt: 1 }] },
    '/api/cloud/docker/logs/log-intelligence': INTEL,
    '/api/cloud/docker/logs/log-intelligence/search': { results: [{ logGroup: 'shop-api-1', signature: 'ERROR connect ECONNREFUSED', similarity: 0.9 }] },
  }))
  const mcp = createKuaMcp({ request, version: '2.0.0' })
  const listed = JSON.parse(text(await mcp.callTool('list_docker_log_containers', { host: 'build-01' })))
  assert.deepEqual(listed.containers, [{ container: 'shop-api-1', events: 120, bytes: 9000, lastSyncAt: 1 }])
  assert.equal(calls.at(-1).headers['X-Profile-Id'], 'h2')
  assert.equal(JSON.parse(text(await mcp.callTool('docker_log_intelligence', { host: 'build-01', container: 'shop-api-1', format: 'json' }))).provider, 'docker')
  const brief = text(await mcp.callTool('docker_log_intelligence', { host: 'build-01', container: 'shop-api-1' }))
  assert.match(brief, /shop-api-1/)
  const found = JSON.parse(text(await mcp.callTool('search_logs', { provider: 'docker', host: 'build-01', query: 'database refused' })))
  assert.equal(found.host, 'build-01')
  assert.equal(found.results.length, 1)
})
