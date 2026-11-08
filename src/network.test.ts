import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MonityApiClient } from './api.js';
import { NETWORK_TEMPLATE_TOOL_NAMES, NETWORK_TOOL_NAMES, registerNetworkTemplateTools, registerNetworkTools, siteHost } from './network.js';

// The Network tools over the real MCP protocol: what an external agent calls, and the
// /api/v1/network requests it turns into.
async function fixture(t: TestContext, respond: (path: string, query: URLSearchParams) => { status?: number; body: unknown }) {
  const requests: Array<{ path: string; query: URLSearchParams }> = [];
  const api = new MonityApiClient({
    apiKey: `mk_live_${'b'.repeat(32)}`,
    fetchImpl: (async (input: string | URL | Request) => {
      const url = new URL(String(input));
      requests.push({ path: url.pathname, query: url.searchParams });
      const { status = 200, body } = respond(url.pathname, url.searchParams);
      return new Response(JSON.stringify(body), { status });
    }) as typeof fetch,
  });
  const server = new McpServer({ name: 'monity-test', version: '1' });
  registerNetworkTools(server, api);
  const client = new Client({ name: 'agent', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args });
    const text = (r.content as Array<{ text: string }>)[0].text;
    return { isError: !!r.isError, text, json: () => JSON.parse(text) };
  };
  return { client, requests, call };
}

const update = { publicId: 'u1', title: 'Price dropped', evidence: [] };

test('offers every Network tool', async t => {
  const { client } = await fixture(t, () => ({ body: {} }));
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), [...NETWORK_TOOL_NAMES].sort());
});

test('get_network_changes asks for one site since a date and adds page links', async t => {
  const { requests, call } = await fixture(t, () => ({ body: { items: [update], nextCursor: null } }));
  const r = await call('get_network_changes', { domain: 'https://www.Nike.com/gb', since: '2026-09-01' });
  assert.equal(requests[0].path, '/api/v1/network/changes');
  assert.equal(requests[0].query.get('domain'), 'nike.com');
  assert.equal(requests[0].query.get('since'), '2026-09-01');
  assert.equal(r.json().items[0].url, 'https://app.monity.ai/network/updates/u1');
});

test('get_network_changes refuses two scopes, or none, without calling the API', async t => {
  const { requests, call } = await fixture(t, () => ({ body: {} }));
  assert.match((await call('get_network_changes', {})).text, /exactly one/);
  assert.match((await call('get_network_changes', { domain: 'a.com', watch: 'x' })).text, /exactly one/);
  assert.match((await call('get_network_changes', { watch: 'x', since: 'yesterday-ish' })).text, /ISO 8601/);
  assert.equal(requests.length, 0);
});

test('get_network_watch brings its latest changes', async t => {
  const { requests, call } = await fixture(t, path => ({ body: path.endsWith('/updates') ? { items: [update], nextCursor: null } : { publicId: 'w1', slug: 'air-max' } }));
  const r = await call('get_network_watch', { ref: 'air-max', recent: 2 });
  assert.deepEqual(requests.map(q => q.path), ['/api/v1/network/watches/air-max', '/api/v1/network/watches/air-max/updates']);
  assert.equal(requests[1].query.get('limit'), '2');
  assert.equal(r.json().url, 'https://app.monity.ai/network/trackers/air-max');
  assert.equal(r.json().latestChanges[0].url, 'https://app.monity.ai/network/updates/u1');
});

test('get_tracker takes any tracker by its address, at /network/trackers', async t => {
  const { requests, call } = await fixture(t, () => ({ body: { sources: 'SEVERAL', publicId: 'l1', slug: 'deals' } }));
  const r = await call('get_tracker', { ref: 'deals' });
  assert.deepEqual(requests.map(q => q.path), ['/api/v1/network/trackers/deals']);
  assert.equal(r.json().sources, 'SEVERAL');
  assert.equal(r.json().url, 'https://app.monity.ai/network/trackers/deals');
});

test('follow_tracker and unfollow_tracker go to the tracker\'s own follow route', async t => {
  const { requests, call } = await fixture(t, () => ({ body: { following: true } }));
  await call('follow_tracker', { ref: 'deals' });
  await call('unfollow_tracker', { ref: 'deals' });
  assert.deepEqual(requests.map(q => q.path), ['/api/v1/network/trackers/deals/follow', '/api/v1/network/trackers/deals/follow']);
});

test('a hidden tracker is a readable error, and Network being off says so', async t => {
  const hidden = await fixture(t, () => ({ status: 404, body: { message: 'Tracker not found' } }));
  const r = await hidden.call('get_network_watch', { ref: 'secret' });
  assert.equal(r.isError, true);
  assert.equal(r.text, 'Tracker not found');
  const off = await fixture(t, () => ({ status: 403, body: { message: 'Forbidden' } }));
  assert.equal((await off.call('search_network', { query: 'x' })).text, 'Monity Network is not available yet.');
});

test('get_network_update and list_starter_packs', async t => {
  const { requests, call } = await fixture(t, path => ({ body: path.includes('starter') ? [{ publicId: 'l1', slug: 'deals' }] : update }));
  assert.equal((await call('get_network_update', { id: 'u1' })).json().url, 'https://app.monity.ai/network/updates/u1');
  assert.equal((await call('list_starter_packs', { category: 'deals' })).json()[0].url, 'https://app.monity.ai/network/trackers/deals');
  assert.equal(requests[1].query.get('category'), 'deals');
});

test('siteHost matches the server', () => {
  assert.equal(siteHost('HTTPS://WWW.Example.co.uk:443/path?q#h'), 'example.co.uk');
});

test('subscribes a webhook to a site through the API, and unsubscribes', async t => {
  const calls: Array<{ path: string }> = [];
  const { requests, call } = await fixture(t, path => ({ body: path.endsWith('/subscriptions') ? { publicId: 's1', signing: { secret: 'whsec_x' } } : { removed: true } }));
  const r = await call('subscribe_network_webhook', { url: 'https://hooks.example.com/x', targetType: 'SITE', targetRef: 'nike.com' });
  assert.equal(requests[0].path, '/api/v1/network/subscriptions');
  assert.equal(r.json().signing.secret, 'whsec_x');
  await call('unsubscribe_network_webhook', { id: 's1' });
  assert.equal(requests[1].path, '/api/v1/network/subscriptions/s1');
  assert.equal(calls.length, 0);
});

test('a read-only key is told why it cannot subscribe', async t => {
  const { call } = await fixture(t, () => ({ status: 403, body: { message: 'This API key does not have the write scope.' } }));
  const r = await call('subscribe_network_webhook', { url: 'https://hooks.example.com/x', targetType: 'WATCH', targetRef: 'w' });
  assert.equal(r.isError, true);
  assert.match(r.text, /write scope/);
});

test('publishes in two steps through the API: preview, then publish with its revision', async t => {
  const { requests, call } = await fixture(t, path => ({ body: path.endsWith('/preview') ? { eligible: true, revisionId: 12, preview: { title: 'PS5' } } : { publicId: 'w1', slug: 'ps5', state: 'PUBLISHED' } }));
  const preview = await call('preview_network_watch', { monitorUuid: 'm1', scope: 'UK store' });
  assert.equal(preview.json().revisionId, 12);
  const published = await call('publish_network_watch', { monitorUuid: 'm1', revisionId: 12 });
  assert.equal(published.json().state, 'PUBLISHED');
  assert.deepEqual(requests.map(r => r.path), ['/api/v1/network/watches/preview', '/api/v1/network/watches/publish']);
});

test('creates a public tracker in two steps through the API: the monitor and its preview, then publish', async t => {
  const { requests, call } = await fixture(t, path => ({
    body: path === '/api/v1/network/trackers'
      ? { monitorUuid: 'm-new', eligible: true, revisionId: 12, preview: { title: 'PS5' } }
      : { tracker: { publicId: 'w1', slug: 'ps5' }, watch: { publicId: 'w1', slug: 'ps5' } },
  }));
  const created = await call('create_public_tracker', { websiteUrl: 'https://www.argos.co.uk/ps5', frequency: '60', scope: 'UK store' });
  assert.equal(created.json().revisionId, 12);
  assert.match(created.json().next, /Nothing is public yet.*publish_tracker/);
  const published = await call('publish_tracker', { monitorUuid: 'm-new', revisionId: 12 });
  assert.equal(published.json().share, 'https://app.monity.ai/network/trackers/ps5');
  assert.deepEqual(requests.map(r => r.path), ['/api/v1/network/trackers', '/api/v1/network/trackers/publish']);
});

test('request_verification asks the API to check one update', async t => {
  const { requests, call } = await fixture(t, () => ({ body: { update: { publicId: 'u 7' }, verification: 'PENDING', already: false } }));
  assert.equal((await call('request_verification', { update: 'u 7' })).json().verification, 'PENDING');
  assert.deepEqual(requests.map(r => r.path), ['/api/v1/network/updates/u%207/verify']);
});

test('publish_network_watch will not run without a revisionId', async t => {
  const { requests, call } = await fixture(t, () => ({ body: {} }));
  const r = await call('publish_network_watch', { monitorUuid: 'm1' });
  assert.equal(r.isError, true);
  assert.equal(requests.length, 0);
});

test('a key without network:publish is told which scope it needs', async t => {
  const { call } = await fixture(t, () => ({ status: 403, body: { message: "This API key does not have the 'network:publish' scope." } }));
  assert.match((await call('preview_network_watch', { monitorUuid: 'm1' })).text, /network:publish/);
});

test('query_network_records reads /api/v1/network/records with its filters', async t => {
  const { requests, call } = await fixture(t, () => ({ body: { schema: 'monity.network.change/1', items: [], nextCursor: null } }));
  const r = await call('query_network_records', { site: 'nike.com', kind: 'PRICE_CHANGED', since: '2026-09-01' });
  assert.equal(requests[0].path, '/api/v1/network/records');
  assert.equal(requests[0].query.get('kind'), 'PRICE_CHANGED');
  assert.equal(r.json().schema, 'monity.network.change/1');
});

test('find_existing_network_watch asks the API before a monitor is created', async t => {
  const { requests, call } = await fixture(t, () => ({ body: { shareable: true, same: [{ slug: 'ps5' }], samePage: [] } }));
  const r = await call('find_existing_network_watch', { url: 'https://shop.example/ps5' });
  assert.equal(requests[0].path, '/api/v1/network/reuse/match');
  assert.equal(r.json().same[0].slug, 'ps5');
});

test('an agent follows with a condition, lists, sets and unfollows through the API', async t => {
  const { requests, call } = await fixture(t, () => ({ body: { following: true } }));
  await call('follow_network', { ref: 'ps5', condition: { kind: 'BELOW', amount: 150 } });
  await call('list_network_follows', {});
  await call('set_network_condition', { ref: 'ps5', condition: { words: 'only when back in stock' } });
  await call('unfollow_network', { ref: 'ps5' });
  assert.deepEqual(requests.map(r => r.path), ['/api/v1/network/follows', '/api/v1/network/follows', '/api/v1/network/watches/ps5/condition', '/api/v1/network/follows/WATCH/ps5']);
});

test('ask_network posts the question', async t => {
  const { requests, call } = await fixture(t, () => ({ body: { answer: 'x [1]', citations: [{ n: 1 }], noCoverage: false } }));
  const r = await call('ask_network', { question: 'What changed on nike.com?' });
  assert.equal(requests[0].path, '/api/v1/network/ask');
  assert.equal(r.json().citations[0].n, 1);
});

test('get_network_product reads one product and links each store', async t => {
  const { requests, call } = await fixture(t, () => ({ body: { publicId: 't1', title: 'PS5 Pro', members: [{ watch: { publicId: 'w1', slug: 'ps5 argos' }, state: 'CONFIRMED' }] } }));
  const r = await call('get_network_product', { ref: 't1' });
  assert.equal(requests[0].path, '/api/v1/network/products/t1');
  assert.equal(r.json().members[0].url, 'https://app.monity.ai/network/trackers/ps5%20argos');
});

test('summarize_network_changes reads the summary for one scope', async t => {
  const { requests, call } = await fixture(t, () => ({ body: { text: 'Up [1].', citations: [{ n: 1 }] } }));
  await call('summarize_network_changes', { site: 'https://www.notion.so/pricing', days: 7 });
  assert.equal(requests[0].path, '/api/v1/network/summaries');
  assert.equal(requests[0].query.get('site'), 'notion.so');
  assert.match((await call('summarize_network_changes', {})).text, /exactly one/);
});

// P16: templates, only where the server has them.
async function templateFixture(t: TestContext, respond: (path: string, method: string, body: unknown) => { status?: number; body: unknown }) {
  const requests: Array<{ path: string; method: string; body: unknown; query: URLSearchParams }> = [];
  const api = new MonityApiClient({
    apiKey: `mk_live_${'c'.repeat(32)}`,
    fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ path: url.pathname, method: init?.method ?? 'GET', body, query: url.searchParams });
      const r = respond(url.pathname, init?.method ?? 'GET', body);
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }) as typeof fetch,
  });
  const server = new McpServer({ name: 'monity-test', version: '1' });
  const client = new Client({ name: 'agent', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const enabled = await registerNetworkTemplateTools(server, api);
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return { client, requests, enabled };
}

test('template tools are not offered when the server has no templates', async t => {
  const { client, enabled } = await templateFixture(t, () => ({ status: 404, body: { message: 'Not Found' } }));
  assert.equal(enabled, false);
  const { tools } = await client.listTools();
  assert.equal(tools.filter(tool => /template/.test(tool.name)).length, 0);
});

test('with templates on: listed, and a monitor is made from one on the given page', async t => {
  const tpl = { publicId: 'p1', slug: 'shopify-restock', title: 'Shopify restock' };
  const { client, requests, enabled } = await templateFixture(t, (path, method) =>
    path === '/api/v1/network/templates' ? { body: { items: [tpl], platforms: [] } }
      : method === 'POST' ? { status: 201, body: { template: tpl, monitor: { uuid: 'm1' } } }
        : { body: tpl });
  assert.equal(enabled, true);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).filter(n => /template/.test(n)).sort(), [...NETWORK_TEMPLATE_TOOL_NAMES].sort());
  const listed = await client.callTool({ name: 'list_network_templates', arguments: { platform: 'shopify' } });
  assert.equal(JSON.parse((listed.content as Array<{ text: string }>)[0].text).items[0].url, 'https://app.monity.ai/network/templates/shopify-restock');
  const made = await client.callTool({ name: 'create_monitor_from_template', arguments: { ref: 'shopify-restock', url: 'https://shop.example.org/p/1' } });
  assert.equal(made.isError, undefined);
  const post = requests.find(r => r.method === 'POST')!;
  assert.equal(post.path, '/api/v1/network/templates/shopify-restock/monitors');
  assert.deepEqual(post.body, { url: 'https://shop.example.org/p/1' });
});

test('template tools forward filters, pagination and workspace; reject invalid values without writes', async t => {
  const { client, requests } = await templateFixture(t, () => ({ body: { items: [] } }));
  const filters = { category: 'tech', worksOn: 'PLATFORM', hunter: 'alice', offset: 48, limit: 24 };
  await client.callTool({ name: 'list_network_templates', arguments: filters });
  const query = requests[requests.length - 1].query;
  for (const [key, value] of Object.entries(filters)) assert.equal(query.get(key), String(value));
  const args = { ref: 'one', url: 'https://example.org', workspaceId: 9 };
  await client.callTool({ name: 'create_monitor_from_template', arguments: args });
  assert.deepEqual(requests.find(r => r.method === 'POST')?.body, { url: args.url, workspaceId: 9 });
  const count = requests.length;
  const invalidWorkspace = await client.callTool({ name: 'create_monitor_from_template', arguments: { ...args, workspaceId: -1 } });
  const invalidOffset = await client.callTool({ name: 'list_network_templates', arguments: { offset: 1001 } });
  assert.equal(invalidWorkspace.isError, true);
  assert.equal(invalidOffset.isError, true);
  assert.equal(requests.length, count);
});
