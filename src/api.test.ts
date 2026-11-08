import { test } from "node:test";
import assert from "node:assert/strict";
import { MonityApiClient, MonityApiError } from "./api.js";

const KEY = `mk_live_${"a".repeat(32)}`;

function fakeFetch(status: number, body: unknown): typeof fetch {
  return (async () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    })) as typeof fetch;
}

test("requires an api key with an actionable message", () => {
  assert.throws(
    () => new MonityApiClient({ apiKey: "" }),
    /MONITY_API_KEY is not set/,
  );
});

test("builds urls with query params, skipping empty values", () => {
  const client = new MonityApiClient({
    apiKey: KEY,
    baseUrl: "https://api.monity.ai/",
  });
  const url = client.buildUrl("/api/v1/monitors", {
    page: 2,
    limit: 50,
    label: "pricing",
    active: undefined,
    status: "",
  });
  assert.equal(
    url,
    "https://api.monity.ai/api/v1/monitors?page=2&limit=50&label=pricing",
  );
});

test("encodes path segments (uuid cannot break out of the path)", () => {
  const client = new MonityApiClient({ apiKey: KEY });
  let requested = "";
  const spyFetch: typeof fetch = (async (input: any) => {
    requested = String(input);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  const spied = new MonityApiClient({ apiKey: KEY, fetchImpl: spyFetch });
  void client; // silence unused
  return spied.getCheck("job/../../etc", "check 1").then(() => {
    assert.match(requested, /monitors\/job%2F..%2F..%2Fetc\/checks\/check%201/);
  });
});

test("sends the api key header", async () => {
  let headers: Record<string, string> = {};
  const spyFetch: typeof fetch = (async (_input: any, init: any) => {
    headers = init.headers;
    return new Response("{}", { status: 200 });
  }) as typeof fetch;

  const client = new MonityApiClient({ apiKey: KEY, fetchImpl: spyFetch });
  await client.listMonitors({});
  assert.equal(headers["X-Api-Key"], KEY);
});

test("maps 401 to an invalid-key message", async () => {
  const client = new MonityApiClient({
    apiKey: KEY,
    fetchImpl: fakeFetch(401, { message: "Unauthorized" }),
  });
  await assert.rejects(client.listMonitors({}), (error: MonityApiError) => {
    assert.equal(error.status, 401);
    assert.match(error.message, /invalid or revoked/);
    return true;
  });
});

test("surfaces the server message on 404", async () => {
  const client = new MonityApiClient({
    apiKey: KEY,
    fetchImpl: fakeFetch(404, { message: "Monitor not found" }),
  });
  await assert.rejects(
    client.getMonitor("nope"),
    /Monitor not found/,
  );
});

test("maps network failures to a reachability message", async () => {
  const failingFetch: typeof fetch = (async () => {
    throw new Error("ECONNREFUSED");
  }) as typeof fetch;
  const client = new MonityApiClient({ apiKey: KEY, fetchImpl: failingFetch });
  await assert.rejects(client.listMonitors({}), /Could not reach the monity API/);
});

test("returns parsed json on success", async () => {
  const client = new MonityApiClient({
    apiKey: KEY,
    fetchImpl: fakeFetch(200, { data: [{ uuid: "u1" }], total: 1 }),
  });
  const result = (await client.listMonitors({})) as any;
  assert.equal(result.total, 1);
  assert.equal(result.data[0].uuid, "u1");
});

test("createMonitor POSTs a json body", async () => {
  let captured: { url: string; method?: string; body?: string } = { url: "" };
  const spyFetch: typeof fetch = (async (input: any, init: any) => {
    captured = { url: String(input), method: init?.method, body: init?.body };
    return new Response(JSON.stringify({ uuid: "new-uuid" }), { status: 200 });
  }) as typeof fetch;

  const client = new MonityApiClient({ apiKey: KEY, fetchImpl: spyFetch });
  const created = (await client.createMonitor({
    websiteUrl: "https://example.com/pricing",
    compareType: "AUTO",
  })) as any;

  assert.equal(captured.method, "POST");
  assert.match(captured.url, /\/api\/v1\/monitors$/);
  assert.equal(
    JSON.parse(captured.body || "{}").websiteUrl,
    "https://example.com/pricing",
  );
  assert.equal(created.uuid, "new-uuid");
});

test("updateMonitor PATCHes the monitor with the changes (null clears)", async () => {
  let captured: { url: string; method?: string; body?: string } = { url: "" };
  const spyFetch: typeof fetch = (async (input: any, init: any) => {
    captured = { url: String(input), method: init?.method, body: init?.body };
    return new Response(JSON.stringify({ uuid: "job-uuid-1" }), { status: 200 });
  }) as typeof fetch;

  const client = new MonityApiClient({ apiKey: KEY, fetchImpl: spyFetch });
  await client.updateMonitor("job-uuid-1", {
    notifyWhen: null,
    frequency: "everyHour",
  });

  assert.equal(captured.method, "PATCH");
  assert.match(captured.url, /\/api\/v1\/monitors\/job-uuid-1$/);
  const body = JSON.parse(captured.body || "{}");
  assert.equal(body.notifyWhen, null);
  assert.equal(body.frequency, "everyHour");
});

test("maps 403 (missing write scope / plan limit) to an actionable message", async () => {
  const client = new MonityApiClient({
    apiKey: KEY,
    fetchImpl: fakeFetch(403, {
      message: "This API key does not have the 'write' scope.",
    }),
  });
  await assert.rejects(
    client.pauseMonitor("job-uuid-1"),
    /'write' scope/,
  );
});

test("listAccountChecks hits the account-wide feed with its filters", async () => {
  let requested = "";
  const spyFetch: typeof fetch = (async (input: any) => {
    requested = String(input);
    return new Response(JSON.stringify({ data: [], page: 1, limit: 25, total: 0 }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch;

  const client = new MonityApiClient({ apiKey: KEY, fetchImpl: spyFetch });
  await client.listAccountChecks({
    alertedOnly: true,
    from: "2026-09-01T00:00:00.000Z",
    label: "pricing",
    limit: 50,
  });

  const url = new URL(requested);
  assert.equal(url.pathname, "/api/v1/checks");
  assert.equal(url.searchParams.get("alertedOnly"), "true");
  assert.equal(url.searchParams.get("label"), "pricing");
  assert.equal(url.searchParams.get("limit"), "50");
  // Reporting is the point: this must be one request, not one per monitor.
  assert.equal(url.searchParams.get("monitorUuid"), null);
});

test("listAccountChecks keeps alertedOnly=false rather than dropping it", async () => {
  // `false` is meaningful here (include no-change runs); buildUrl skips only
  // undefined/null/"" so it must survive.
  let requested = "";
  const spyFetch: typeof fetch = (async (input: any) => {
    requested = String(input);
    return new Response("{}", { status: 200, headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  const client = new MonityApiClient({ apiKey: KEY, fetchImpl: spyFetch });
  await client.listAccountChecks({ alertedOnly: false });

  assert.equal(new URL(requested).searchParams.get("alertedOnly"), "false");
});

test("getCheckScreenshot returns base64 bytes with the server's dimensions", async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let requested = "";
  const spyFetch: typeof fetch = (async (input: any, init: any) => {
    requested = String(input);
    assert.equal(init.headers["X-Api-Key"], KEY);
    return new Response(png, {
      status: 200,
      headers: {
        "Content-Type": "image/jpeg",
        "X-Monity-Screenshot-View": "diff",
        "X-Monity-Screenshot-Width": "1200",
        "X-Monity-Screenshot-Height": "2400",
        "X-Monity-Screenshot-Downscaled": "true",
      },
    });
  }) as typeof fetch;

  const client = new MonityApiClient({ apiKey: KEY, fetchImpl: spyFetch });
  const image = await client.getCheckScreenshot("job-uuid-1", "check-2", {
    view: "diff",
  });

  const url = new URL(requested);
  assert.equal(
    url.pathname,
    "/api/v1/monitors/job-uuid-1/checks/check-2/screenshot",
  );
  assert.equal(url.searchParams.get("view"), "diff");
  assert.equal(image.base64, png.toString("base64"));
  // The mime type must come from the response: the server picks PNG or JPEG
  // depending on how large the PNG turned out.
  assert.equal(image.mimeType, "image/jpeg");
  assert.equal(image.meta.downscaled, "true");
  assert.equal(image.meta.height, "2400");
});

test("getCheckScreenshot accepts 'latest' without a prior lookup", async () => {
  let requested = "";
  const spyFetch: typeof fetch = (async (input: any) => {
    requested = String(input);
    return new Response(Buffer.from([1, 2, 3]), {
      status: 200,
      headers: { "Content-Type": "image/png" },
    });
  }) as typeof fetch;

  const client = new MonityApiClient({ apiKey: KEY, fetchImpl: spyFetch });
  await client.getCheckScreenshot("job-uuid-1", "latest");

  assert.ok(new URL(requested).pathname.endsWith("/checks/latest/screenshot"));
});

test("getCheckScreenshot surfaces the API's message on a failure", async () => {
  // Success is binary but errors are still JSON, so the error path has to
  // parse rather than assume bytes.
  const spyFetch: typeof fetch = (async () =>
    new Response(
      JSON.stringify({ message: "This check has no 'diff' screenshot." }),
      { status: 404, headers: { "Content-Type": "application/json" } },
    )) as typeof fetch;

  const client = new MonityApiClient({ apiKey: KEY, fetchImpl: spyFetch });
  await assert.rejects(
    () => client.getCheckScreenshot("job-uuid-1", "check-2", { view: "diff" }),
    /no 'diff' screenshot/,
  );
});

test("run, delete, hide and unhide call the v1 endpoints the hosted tools use", async () => {
  const calls: string[] = [];
  const spyFetch: typeof fetch = (async (input: any, init: any) => {
    calls.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as any;
  const client = new MonityApiClient({ apiKey: KEY, fetchImpl: spyFetch });
  await client.runMonitor("job uuid");
  await client.deleteMonitor("job-uuid");
  await client.setChangeHidden("job-uuid", "check/1", true);
  await client.setChangeHidden("job-uuid", "check/1", false);
  await client.getAccount();
  assert.deepEqual(calls, [
    "POST /api/v1/monitors/job%20uuid/run",
    "DELETE /api/v1/monitors/job-uuid",
    "POST /api/v1/monitors/job-uuid/checks/check%2F1/hide",
    "DELETE /api/v1/monitors/job-uuid/checks/check%2F1/hide",
    "GET /api/v1/account",
  ]);
});
