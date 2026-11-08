import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MonityApiClient } from './api.js';
import { registerSupervisorTools } from './supervisor.js';

// Exercise the negotiated MCP protocol, schema validation and HTTP translation
// used by external hosts, rather than invoking registry callbacks directly.
async function fixture(t: TestContext) {
  const requests: Array<{ path: string; body: any }> = [];
  const leaseToken = 'a'.repeat(64);
  const api = new MonityApiClient({
    apiKey: `mk_live_${'b'.repeat(32)}`,
    fetchImpl: (async (input, init) => {
      const path = new URL(String(input)).pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : {};
      requests.push({ path, body });
      const result = path.endsWith('/claim') ? { leaseToken }
        : path.endsWith('/device_screenshot')
          ? { data: 'aW1hZ2U=', mimeType: 'image/png', width: 800, originalWidth: 1600 }
          : { status: 'ok' };
      return new Response(JSON.stringify(result), { status: 200 });
    }) as typeof fetch,
  });
  const server = new McpServer({ name: 'monity-test', version: '1' });
  registerSupervisorTools(server, api);
  const client = new Client({ name: 'external-supervisor', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return { client, requests, leaseToken };
}

test('external host can discover and execute the supervisor repair protocol', async t => {
  const { client, requests, leaseToken } = await fixture(t);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 14);
  for (const operation of ['configure', 'claim', 'test', 'preview', 'apply', 'release']) {
    assert.ok(tools.some(tool => tool.name === `${operation}_supervisor_task`));
  }
  await client.callTool({ name: 'configure_supervisor_task', arguments: {
    jobId: 42, enabled: true, policy: { provider: 'openai', model: 'gpt-6-astra' },
  } });
  assert.equal(requests[0].body.policy.model, 'gpt-6-astra');
  assert.equal(requests[0].body.policy.maxAttempts, 3);
  const claimed = await client.callTool({ name: 'claim_supervisor_task', arguments: { jobId: 42 } });
  assert.equal((claimed.content as any[])[0].text, JSON.stringify({ leaseToken }));
  for (const operation of ['test', 'preview', 'apply', 'release']) {
    const result = await client.callTool({ name: `${operation}_supervisor_task`, arguments: {
      jobId: 42, leaseToken,
      ...(operation === 'test' ? { repair: { expectedText: 'Annual report 2026', waitSeconds: 3 } } : {}),
    } });
    assert.notEqual(result.isError, true);
    assert.equal(requests.at(-1)?.path, `/api/v1/supervisor/tasks/42/${operation}`);
    assert.equal(requests.at(-1)?.body.leaseToken, leaseToken);
    assert.equal(requests.at(-1)?.body.jobId, undefined);
  }
});

test('invalid repair and lease are rejected before making HTTP requests', async t => {
  const { client, requests, leaseToken } = await fixture(t);
  for (const args of [
    { jobId: 42, leaseToken: 'invalid', repair: { expectedText: 'Annual report' } },
    { jobId: 42, leaseToken, repair: { expectedText: 'Annual report', websiteUrl: 'https://other.test' } },
    { jobId: 42, leaseToken, repair: { expectedText: 'Annual report', actionEdits: [{ index: 0, action: { type: 'CLICK', locators: [{ kind: 'role', value: 'button' }] } }] } },
  ]) {
    const result = await client.callTool({ name: 'test_supervisor_task', arguments: args });
    assert.equal(result.isError, true);
  }
  assert.equal(requests.length, 0);
});

test('device screenshots deliver pixels and coordinate metadata to the host', async t => {
  const { client, leaseToken } = await fixture(t);
  const result = await client.callTool({ name: 'device_screenshot_supervisor_task', arguments: { jobId: 42, leaseToken } });
  const content = result.content as any[];
  assert.equal(content[1].type, 'image');
  assert.equal(content[1].data, 'aW1hZ2U=');
  assert.equal(content[1].mimeType, 'image/png');
  const metadata = JSON.parse(content[0].text);
  assert.equal(metadata.originalWidth / metadata.width, 2);
  assert.equal(metadata.data, undefined);
});
