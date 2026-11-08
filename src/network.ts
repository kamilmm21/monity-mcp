import { z } from "zod";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { MonityApiClient, MonityApiError } from "./api.js";

// Monity Network tools over /api/v1/network: the public Network —
// trackers people publish, the changes they catch with evidence, the people
// who run them, starter packs. Any account key can read it. Same names, inputs
// and outputs as the hosted endpoint (https://api.monity.ai/mcp),
// whose wording the descriptions follow. Tool, parameter and enum names keep
// the API's older words (watch, watchlist, hunter); the descriptions say
// tracker and person.

const APP_ORIGIN = "https://app.monity.ai";

export const NETWORK_TOOL_NAMES = [
  "search_network",
  // Any tracker by its address, and following one.
  "get_tracker",
  "follow_tracker",
  "unfollow_tracker",
  "get_network_watch",
  "get_network_changes",
  "get_network_update",
  "list_starter_packs",
  // structured change records.
  "query_network_records",
  // follow instead of creating a second monitor.
  "find_existing_network_watch",
  // questions answered from change records.
  "ask_network",
  // summaries of what changed.
  "summarize_network_changes",
  // the same product at other stores.
  "get_network_product",
  // follow like a person (changing things needs a write-scope key).
  "list_network_follows",
  "follow_network",
  "unfollow_network",
  "set_network_condition",
  // webhook subscriptions (changing them needs a write-scope key).
  "list_network_subscriptions",
  "subscribe_network_webhook",
  "unsubscribe_network_webhook",
  "test_network_webhook",
  // publish a monitor, in two steps (needs a network:publish key).
  "preview_network_watch",
  "publish_network_watch",
  // "track X and let people follow it", in two steps (write and
  // network:publish), and asking Monity to check an agent's update.
  "create_public_tracker",
  "publish_tracker",
  "request_verification",
] as const;

/** "https://www.Nike.com/x?y" → "nike.com": the same reduction the API does. */
export function siteHost(domain: string): string {
  return String(domain ?? "")
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/^www\./, "");
}

function pageUrl(kind: "watches" | "updates" | "watchlists" | "templates", ref: string, origin: string): string {
  // Every tracker, one source or several, is at /network/trackers/<ref>.
  const segment = kind === "watches" || kind === "watchlists" ? "trackers" : kind;
  return `${origin}/network/${segment}/${encodeURIComponent(ref)}`;
}

type Update = { publicId: string } & Record<string, unknown>;
type Page = { items: Update[]; nextCursor: string | null };

export function registerNetworkTools(
  server: McpServer,
  client: MonityApiClient,
  options: { appOrigin?: string } = {},
) {
  const origin = (options.appOrigin || APP_ORIGIN).replace(/\/+$/, "");
  const withUrls = (page: Page): Page => ({
    ...page,
    items: page.items.map((u) => ({ ...u, url: pageUrl("updates", u.publicId, origin) })),
  });
  const run = async (fn: () => Promise<unknown>) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 2) }] };
    } catch (error) {
      const text =
        error instanceof MonityApiError && error.status === 403 && /^Forbidden/i.test(error.message)
          ? "Monity Network is not available yet."
          : error instanceof Error
            ? error.message
            : "Network request failed";
      return { isError: true, content: [{ type: "text" as const, text }] };
    }
  };

  server.registerTool(
    "search_network",
    {
      title: "Search Monity Network",
      description:
        'Search the public Monity Network: trackers people publish on pages they track (prices, stock, releases, pricing pages, status pages, policies), and the people who run them. Give words ("ps5 restock", "openai pricing") or a page address. Returns trackers and people with their slugs for the other Network tools. In the results, `watches` are trackers with one source, `watchlists` are trackers with several, and `hunters` are people.',
      inputSchema: {
        query: z.string().min(1).describe("Words, or a page address"),
        type: z.enum(["all", "watches", "watchlists", "hunters"]).optional().describe("Only one kind (default all): watches and watchlists are trackers, hunters are people"),
        limit: z.number().int().min(1).max(50).optional().describe("Results per kind (default 20)"),
      },
    },
    ({ query, type, limit }) => run(() => client.get("/api/v1/network/search", { q: query, type, limit })),
  );

  server.registerTool(
    "get_network_watch",
    {
      title: "Get a Network tracker",
      description:
        "One public tracker with a single source: what page it tracks (host and address), its scope, whether it is still live (health), followers, who runs it, and its latest changes with before/after values. For a tracker with several sources use get_tracker. Use get_network_changes for more history, get_network_update for one change's evidence.",
      inputSchema: {
        ref: z.string().min(1).describe("Its slug or id (a tracker with one source, from search_network)"),
        recent: z.number().int().min(0).max(20).optional().describe("How many latest changes to include (default 5)"),
      },
    },
    ({ ref, recent }) =>
      run(async () => {
        const path = `/api/v1/network/watches/${encodeURIComponent(ref)}`;
        const watch = (await client.get(path)) as { slug?: string; publicId: string };
        const latest = recent === 0 ? { items: [], nextCursor: null } : ((await client.get(`${path}/updates`, { limit: recent ?? 5 })) as Page);
        return { ...watch, url: pageUrl("watches", watch.slug || watch.publicId, origin), latestChanges: withUrls(latest).items };
      }),
  );

  server.registerTool(
    "get_tracker",
    {
      title: "Get a Monity tracker",
      description:
        "One public tracker, whatever its sources: what people follow on Monity Network. `sources` is ONE (the page it tracks, its health, followers, who runs it) or SEVERAL (each source a page Monity checks, credited to whoever publishes it, or an external source such as an agent, labelled; each source's health; its followers). Use get_network_changes with watch=<ref> (ONE) or watchlist=<ref> (SEVERAL) for what changed.",
      inputSchema: { ref: z.string().min(1).describe("Tracker slug or id (from search_network or list_starter_packs)") },
    },
    ({ ref }) =>
      run(async () => {
        const tracker = (await client.get(`/api/v1/network/trackers/${encodeURIComponent(ref)}`)) as { slug?: string; publicId: string };
        return { ...tracker, url: pageUrl("watchlists", tracker.slug || tracker.publicId, origin) };
      }),
  );

  server.registerTool(
    "get_network_changes",
    {
      title: "Get Network changes",
      description:
        'What changed on the public Monity Network, newest first: on a whole site ("what changed on nike.com this week") or on one tracker, optionally only since a date. Each change has its title, before/after values, an AI summary when there is one, who it came from (Monity detected it, with evidence; the tracker\'s owner posted it; or an external source posted it), and a url to cite. Give exactly one of domain, watchlist (a tracker with several sources) or watch (a tracker with one source).',
      inputSchema: {
        domain: z.string().optional().describe("A site, e.g. nike.com or https://www.nike.com/…"),
        watchlist: z.string().optional().describe("A tracker's slug or id, for a tracker with several sources"),
        watch: z.string().optional().describe("A one-source tracker's slug or id"),
        since: z.string().optional().describe("Only changes from this ISO 8601 date or time on, e.g. 2026-09-01"),
        limit: z.number().int().min(1).max(50).optional().describe("Page size (default 20)"),
        cursor: z.string().optional().describe("nextCursor from the previous page"),
      },
    },
    ({ domain, watchlist, watch, since, limit, cursor }) =>
      run(async () => {
        const given = [domain, watchlist, watch].filter((v) => typeof v === "string" && v.trim()).length;
        if (given !== 1) throw new Error("Give exactly one of domain, watchlist or watch.");
        if (since && Number.isNaN(new Date(since).getTime())) throw new Error("since must be an ISO 8601 date, e.g. 2026-09-01.");
        const host = domain ? siteHost(domain) : undefined;
        if (domain && !host) throw new Error("domain must be a site, e.g. nike.com.");
        return withUrls((await client.get("/api/v1/network/changes", { domain: host, watchlist, watch, since, limit, cursor })) as Page);
      }),
  );

  server.registerTool(
    "get_network_update",
    {
      title: "Get a Network change",
      description:
        "One change with its evidence: before/after values, summary, when Monity detected it, and the evidence files (screenshots of before and after, the visual diff) as URLs. Evidence is Monity's own copy, captured when it checked the page.",
      inputSchema: {
        id: z.string().min(1).describe("The change id (publicId from get_network_changes or get_network_watch)"),
      },
    },
    ({ id }) =>
      run(async () => {
        const update = (await client.get(`/api/v1/network/updates/${encodeURIComponent(id)}`)) as Update;
        return { ...update, url: pageUrl("updates", update.publicId, origin) };
      }),
  );

  server.registerTool(
    "list_starter_packs",
    {
      title: "List Network starter packs",
      description:
        'Starter packs: trackers picked to start from on Monity Network (restocks, price drops, AI pricing, status pages…), most followed first, each with its sources. Good for "what can I follow about X?".',
      inputSchema: {
        category: z.string().optional().describe("Only this topic, e.g. deals"),
        limit: z.number().int().min(1).max(24).optional().describe("How many (default 12)"),
      },
    },
    ({ category, limit }) =>
      run(async () => {
        const packs = (await client.get("/api/v1/network/starter-packs", { category, limit })) as Array<{ publicId: string; slug?: string | null }>;
        return packs.map((p) => ({ ...p, url: pageUrl("watchlists", p.slug || p.publicId, origin) }));
      }),
  );

  server.registerTool(
    "list_network_subscriptions",
    {
      title: "List Network webhook subscriptions",
      description:
        "This key owner's webhook subscriptions to Monity Network: what each follows (a tracker, a person or a site), where it sends (masked), and whether it is active or stopped (with the reason).",
      inputSchema: {},
    },
    () => run(() => client.get("/api/v1/network/subscriptions")),
  );

  server.registerTool(
    "subscribe_network_webhook",
    {
      title: "Subscribe a webhook to Network changes",
      description:
        'Get every new public change on a tracker, a person\'s trackers or a whole site (e.g. nike.com) POSTed to an https URL as signed JSON ({type: "network.change", id, change: {id, url, title, previousValue, currentValue, summary, origin, publishedAt, watch, hunter}}). Verify X-Monity-Signature = "sha256=" + hex HMAC-SHA256(secret, X-Monity-Timestamp + "." + raw body); the secret is returned here as signing.secret. Retries on 5xx/429/timeouts; a 410 unsubscribes. Needs a write-scope API key. Max 25 per account.',
      inputSchema: {
        url: z.string().url().describe("https address on the public internet"),
        targetType: z.enum(["WATCH", "WATCHLIST", "HUNTER", "SITE"]).describe("What to follow: WATCH (a tracker with one source) or WATCHLIST (a tracker with several), HUNTER (a person) or SITE"),
        targetRef: z.string().min(1).describe("A tracker's slug or id, a person's handle, or a site such as nike.com"),
      },
    },
    ({ url, targetType, targetRef }) =>
      run(() => client.post("/api/v1/network/subscriptions", { url, target: { type: targetType, ref: targetRef } })),
  );

  server.registerTool(
    "unsubscribe_network_webhook",
    {
      title: "Unsubscribe a Network webhook",
      description: "Remove one of this key owner's webhook subscriptions (from list_network_subscriptions). Needs a write-scope API key.",
      inputSchema: { id: z.string().min(1).describe("Subscription id (publicId)") },
    },
    ({ id }) => run(() => client.delete(`/api/v1/network/subscriptions/${encodeURIComponent(id)}`)),
  );

  server.registerTool(
    "test_network_webhook",
    {
      title: "Test a Network webhook",
      description:
        'Send the latest matching change to the subscription\'s URL now, marked "test": true, to check the receiver and its signature check before anything real arrives. Needs a write-scope API key.',
      inputSchema: { id: z.string().min(1).describe("Subscription id (publicId)") },
    },
    ({ id }) => run(() => client.post(`/api/v1/network/subscriptions/${encodeURIComponent(id)}/test`)),
  );

  server.registerTool(
    "preview_network_watch",
    {
      title: "Preview publishing a monitor to Monity Network",
      description:
        "Step 1 of 2 to publish one of this account's monitors as a public Monity Network tracker (needs an API key with the network:publish scope). Returns exactly what would become public (preview: title, slug, scope, site, cadence, shares[] and doesNotShare[]), whether it is eligible (reasons if not), public trackers of the same page (samePage: suggest following one, or give a scope saying how yours differs), and a revisionId. Nothing is public after this. Show the person the preview and get their go-ahead before publish_network_watch. Create the monitor first with create_monitor if needed; a monitor becomes eligible once it has checked successfully.",
      inputSchema: {
        monitorUuid: z.string().min(1).describe("The monitor to publish (from list_monitors or create_monitor)"),
        title: z.string().max(120).optional().describe("Public title (default: the monitor name)"),
        description: z.string().max(500).optional().describe("Why it is worth following"),
        scope: z.string().max(120).optional().describe('What exactly it covers, e.g. "UK store, size 10"'),
        category: z.string().optional().describe("A Network topic, e.g. deals, tech, jobs"),
      },
    },
    (args) => run(() => client.post("/api/v1/network/watches/preview", args as Record<string, unknown>)),
  );

  server.registerTool(
    "publish_network_watch",
    {
      title: "Publish a monitor to Monity Network",
      description:
        "Step 2 of 2: publish exactly what preview_network_watch showed, with its revisionId. The tracker goes public under the person's Network profile, and they are told in their Monity inbox that this key published it. At most 5 per key per 24 hours; moderation applies as for anyone.",
      inputSchema: {
        monitorUuid: z.string().min(1).describe("The same monitor"),
        revisionId: z.number().int().positive().describe("revisionId from preview_network_watch"),
      },
    },
    ({ monitorUuid, revisionId }) => run(() => client.post("/api/v1/network/watches/publish", { monitorUuid, revisionId })),
  );

  server.registerTool(
    "create_public_tracker",
    {
      title: "Track a page and let people follow it (preview)",
      description:
        'Step 1 of 2 for "track X and let people subscribe" (needs an API key with the write and network:publish scopes): creates the monitor (as create_monitor does: plan limits apply, the first check starts now) and returns exactly what would become public on Monity Network (preview.shares, preview.doesNotShare), whether it can be public, public trackers of the same page (samePage), and a revisionId. Nothing is public yet: show the person the preview, get their agreement, then call publish_tracker with monitorUuid and revisionId. Call find_existing_network_watch first: if a public tracker already checks this page the same way, follow it instead.',
      inputSchema: {
        websiteUrl: z.string().describe("Absolute http(s) URL of the public page to track"),
        name: z.string().max(200).optional().describe("Monitor name (defaults to the URL host/path); also the public title unless title is given"),
        selector: z.string().optional().describe("CSS selector of ONE element to check instead of the whole page, e.g. '.product-price'"),
        compareType: z.enum(["AUTO", "VISUAL", "TEXT", "HTML"]).optional().describe("Comparison mode (default AUTO)"),
        frequency: z.enum(["5", "15", "30", "60", "180", "360", "720", "1440", "10080", "302400"]).optional().describe("Minutes between checks, as a string: '60' (hourly), '1440' (daily)… Omit for the plan default"),
        notifyWhen: z.string().optional().describe("The alert condition in words, e.g. 'when it is back in stock'"),
        keywords: z.string().optional().describe("TEXT monitors only: comma-separated keywords to look for"),
        keywordsAction: z.enum(["ADDED", "REMOVED"]).optional().describe("TEXT monitors only: alert when keywords are ADDED (default) or REMOVED"),
        workspaceId: z.number().int().optional().describe("Workspace for the monitor (from list_workspaces); defaults to the key owner's personal workspace"),
        title: z.string().max(120).optional().describe("Public title (default: the monitor name)"),
        description: z.string().max(500).optional().describe("Why it is worth following"),
        scope: z.string().max(120).optional().describe('What exactly it covers, e.g. "UK store, size 10"'),
        category: z.string().optional().describe("A topic, e.g. deals, tickets, tech, jobs"),
      },
    },
    (args) =>
      run(async () => {
        const result = (await client.post("/api/v1/network/trackers", args as Record<string, unknown>)) as Record<string, unknown> & { eligible?: boolean };
        return {
          ...result,
          next: result.eligible
            ? "Nothing is public yet. Show the person exactly what will be public (preview.shares and preview.doesNotShare) and get their agreement, then call publish_tracker with this monitorUuid and revisionId."
            : result.next,
        };
      }),
  );

  server.registerTool(
    "publish_tracker",
    {
      title: "Publish a monitor as a public tracker",
      description:
        "Step 2 of 2 (needs a network:publish key): publish exactly what create_public_tracker or preview_network_watch showed (its revisionId) as a public tracker people can follow. On its own it is a tracker with one source, its own page; with trackerRef or trackerTitle it also joins one of the person's trackers with several sources, or starts one. Returns the address to share. Publishing cannot be undone for anyone who saw it; the person can withdraw it later.",
      inputSchema: {
        monitorUuid: z.string().min(1).describe("The same monitor"),
        revisionId: z.number().int().positive().describe("revisionId from create_public_tracker or preview_network_watch"),
        trackerRef: z.string().optional().describe("One of your trackers with several sources to add it to; leave out, with trackerTitle, for a tracker of its own"),
        trackerTitle: z.string().max(100).optional().describe("Start a new tracker with several sources, with this one first; leave out for a tracker of its own"),
        trackerDescription: z.string().max(400).optional().describe("What the new tracker is for, for people deciding to follow it"),
      },
    },
    (args) =>
      run(async () => {
        const result = (await client.post("/api/v1/network/trackers/publish", args as Record<string, unknown>)) as { tracker: { publicId: string; slug?: string | null } & Record<string, unknown>; watch: { publicId: string; slug?: string | null } & Record<string, unknown> };
        // On its own the monitor's page is the tracker; otherwise the tracker it joined.
        const share = pageUrl("watchlists", result.tracker.slug || result.tracker.publicId, origin);
        return { ...result, share };
      }),
  );

  server.registerTool(
    "request_verification",
    {
      title: "Ask Monity to check an update",
      description:
        "Ask Monity to open the page an update from one of your tracker's connected agents names and check that it says what the update reports (needs a network:publish key): the update then shows Verified by Monity, or that Monity could not confirm it or could not open the page, usually within a few minutes. For an update posted in the last day. It counts as one check on your plan, within daily limits; its alerts are not sent again. A verified update stays verified.",
      inputSchema: { update: z.string().min(1).describe("The update id (publicId, from get_network_changes)") },
    },
    ({ update }) => run(() => client.post(`/api/v1/network/updates/${encodeURIComponent(update)}/verify`)),
  );

  server.registerTool(
    "query_network_records",
    {
      title: "Query Network change records",
      description:
        "Structured change records (schema monity.network.change/1) for one page, one site or one tracker, newest first: page id, what changed (kind, before, after, summary), whether Monity detected it, the tracker's owner posted it or an external source posted it, when, and evidence links. A page can be given as any form of its address (www., tracking parameters and a trailing slash do not matter) or as its page id (pg_…), and every form finds the same records. Use for exact, filterable history (a date range, only price changes, only detected changes); get_network_changes is the simpler feed.",
      inputSchema: {
        page: z.string().optional().describe("A page address or page id"),
        site: z.string().optional().describe("Every page on a site, e.g. nike.com"),
        watch: z.string().optional().describe("A one-source tracker's slug or id"),
        since: z.string().optional().describe("From this ISO 8601 date or time"),
        until: z.string().optional().describe("Before this ISO 8601 date or time"),
        kind: z.enum(["CHANGED", "AVAILABLE", "UNAVAILABLE", "PRICE_CHANGED", "CONDITION_MET"]).optional(),
        origin: z.enum(["DETECTED", "HUNTER"]).optional().describe("DETECTED: Monity saw it, with evidence. HUNTER: posted by hand by the tracker's owner"),
        limit: z.number().int().min(1).max(50).optional(),
        cursor: z.string().optional().describe("nextCursor from the previous page"),
      },
    },
    (args) => run(() => client.get("/api/v1/network/records", args as Record<string, unknown>)),
  );

  server.registerTool(
    "find_existing_network_watch",
    {
      title: "Find an existing public tracker before creating a monitor",
      description:
        "Call this before create_monitor. Returns public Monity Network trackers that already check this page the same way (same: follow one instead of creating a monitor; the person gets the same alerts and nobody pays for a second check), and trackers of the same page that check it differently (samePage, with what differs: region, keywords, conditions…). shareable is false for pages that need cookies, headers or actions.",
      inputSchema: {
        url: z.string().min(1).describe("The page address"),
        compareType: z.enum(["AUTO", "VISUAL", "ELEMENT", "TEXT", "HTML"]).optional(),
        keywords: z.string().optional().describe("Comma-separated keywords, if the monitor will look for words"),
        keywordsAction: z.string().optional(),
        notifyWhen: z.string().optional().describe("The alert condition, if any"),
      },
    },
    ({ url, compareType, keywords, keywordsAction, notifyWhen }) =>
      run(() => client.post("/api/v1/network/reuse/match", {
        websiteUrl: url, compareType: compareType ?? "AUTO", keywords, keywordsAction, notifyConditions: notifyWhen, notifyConditionsEnabled: !!notifyWhen,
      })),
  );

  const conditionSchema = z.object({
    kind: z.enum(["BELOW", "ABOVE", "DROPS", "RISES", "CONTAINS", "NOT_CONTAINS", "AVAILABLE", "UNAVAILABLE"]).optional(),
    amount: z.number().optional().describe("For BELOW / ABOVE"),
    text: z.string().max(80).optional().describe("For CONTAINS / NOT_CONTAINS"),
    words: z.string().max(200).optional().describe('Instead of kind: the condition in plain words, e.g. "under 150"'),
  });

  server.registerTool(
    "list_network_follows",
    {
      title: "List what you follow on Network",
      description: "The trackers and people this key's owner follows on Monity Network (directly, or as a source of a tracker they follow), with their alert settings.",
      inputSchema: {},
    },
    () => run(() => client.get("/api/v1/network/follows")),
  );

  server.registerTool(
    "follow_network",
    {
      title: "Follow a tracker or a person",
      description:
        "Follow on Monity Network as this key's owner (needs a write-scope key): a tracker (its changes alert them; targetType WATCHLIST for a tracker with several sources, WATCH for a tracker with one source) or a person (HUNTER: their new trackers). follow_tracker works out the kind of tracker itself. For a one-source tracker, optionally a personal condition so only matching changes alert them (e.g. {kind: 'BELOW', amount: 150}, or {words: 'only when it is back in stock'}). Other followers are unaffected. Same quotas and limits as the app.",
      inputSchema: {
        ref: z.string().min(1).describe("A tracker's slug or id, or a person's handle"),
        targetType: z.enum(["WATCH", "WATCHLIST", "HUNTER"]).optional().describe("Default WATCH (a tracker with one source); WATCHLIST for a tracker with several, HUNTER for a person"),
        condition: conditionSchema.optional(),
      },
    },
    ({ ref, targetType, condition }) => run(() => client.post("/api/v1/network/follows", { ref, targetType: targetType ?? "WATCH", condition })),
  );

  server.registerTool(
    "follow_tracker",
    {
      title: "Follow a tracker",
      description:
        "Follow a Monity tracker as this key's owner (needs a write-scope key), by its slug or id (as get_tracker and search_network give it): its changes alert them, from every source it has. For a tracker with one source, optionally a personal condition so only matching changes alert them (e.g. {kind: 'BELOW', amount: 150}, or {words: 'only when it is back in stock'}). Same quotas and limits as the app.",
      inputSchema: {
        ref: z.string().min(1).describe("The tracker's slug or id"),
        condition: conditionSchema.optional().describe("Only for a tracker with one source"),
      },
    },
    ({ ref, condition }) => run(() => client.post(`/api/v1/network/trackers/${encodeURIComponent(ref)}/follow`, { condition })),
  );

  server.registerTool(
    "unfollow_tracker",
    {
      title: "Unfollow a tracker",
      description: "Stop following a Monity tracker as this key's owner (needs a write-scope key), by its slug or id.",
      inputSchema: { ref: z.string().min(1).describe("The tracker's slug or id") },
    },
    ({ ref }) => run(() => client.delete(`/api/v1/network/trackers/${encodeURIComponent(ref)}/follow`)),
  );

  server.registerTool(
    "unfollow_network",
    {
      title: "Unfollow",
      description: "Stop following a tracker or a person as this key's owner (needs a write-scope key).",
      inputSchema: {
        ref: z.string().min(1).describe("A tracker's slug or id, or a person's handle"),
        targetType: z.enum(["WATCH", "WATCHLIST", "HUNTER"]).optional().describe("Default WATCH (a tracker with one source); WATCHLIST for a tracker with several, HUNTER for a person"),
      },
    },
    ({ ref, targetType }) => run(() => client.delete(`/api/v1/network/follows/${encodeURIComponent(targetType ?? "WATCH")}/${encodeURIComponent(ref)}`)),
  );

  server.registerTool(
    "set_network_condition",
    {
      title: "Set your condition on a tracker",
      description: "Which of a one-source tracker's changes alert this key's owner (needs a write-scope key): a structured condition or plain words (shown back in words). Omit condition to go back to every change.",
      inputSchema: {
        ref: z.string().min(1).describe("A one-source tracker's slug or id"),
        condition: conditionSchema.optional(),
      },
    },
    ({ ref, condition }) => run(() => client.put(`/api/v1/network/watches/${encodeURIComponent(ref)}/condition`, (condition ?? {}) as Record<string, unknown>)),
  );

  server.registerTool(
    "ask_network",
    {
      title: "Ask Monity Network",
      description:
        'Ask a question in plain words ("What changed on nike.com this week?", "Is the PS5 Pro back in stock anywhere?", "Which GPUs dropped in price this month?"). Answered only from public Monity Network change records, each claim numbered [n] to its record in citations (with its page, values, date and evidence link). If Network has no coverage it says so (noCoverage) and gives requestUrl to ask for a tracker; it never answers from general knowledge. Relay citations to the person.',
      inputSchema: { question: z.string().min(3).max(300) },
    },
    ({ question }) => run(() => client.post("/api/v1/network/ask", { question })),
  );

  server.registerTool(
    "summarize_network_changes",
    {
      title: "Summarise what changed",
      description:
        'A short summary of what changed on a tracker or a whole site over the last days ("this week Notion changed its pricing page twice: Team from $10 to $12 [1, 2]"), written only from Monity Network change records; every sentence cites records listed in citations. text is null when nothing changed or nothing could be said from the records.',
      inputSchema: {
        watch: z.string().optional().describe("A one-source tracker's slug or id"),
        watchlist: z.string().optional().describe("A tracker's slug or id, for a tracker with several sources"),
        site: z.string().optional().describe("A site, e.g. notion.so"),
        days: z.number().int().min(1).max(90).optional().describe("7 (default) or 30; any other number reads as 7"),
      },
    },
    ({ watch, watchlist, site, days }) =>
      run(async () => {
        const given = [watch, watchlist, site].filter((v) => typeof v === "string" && v.trim());
        if (given.length !== 1) throw new Error("Give exactly one of watch, watchlist or site.");
        return client.get("/api/v1/network/summaries", { watch, watchlist, site: site ? siteHost(site) : undefined, days });
      }),
  );

  server.registerTool(
    "get_network_product",
    {
      title: "Get a product at every store",
      description:
        "The same product tracked at different stores on Monity Network (\"available at 2 of 3 stores\", cheapest): each store's tracker, its latest value and availability. Only stores confirmed by a product code or by the trackers' owners. Give the product id from a change record's thing.id (query_network_records) or the slug of any of its trackers. Not found when fewer than two stores are public.",
      inputSchema: {
        ref: z.string().min(1).describe("A change record's thing.id, or a tracker's slug or id"),
      },
    },
    ({ ref }) =>
      run(async () => {
        const product = (await client.get(`/api/v1/network/products/${encodeURIComponent(ref)}`)) as { members: Array<{ watch: { slug: string; publicId: string } }> };
        return { ...product, members: product.members.map((m) => ({ ...m, url: `${APP_ORIGIN}/network/trackers/${encodeURIComponent(m.watch.slug || m.watch.publicId)}` })) };
      }),
  );
}

/** P16: templates. Listed only once the API confirms templates are on (NETWORK_TEMPLATES_ENABLED). */
export const NETWORK_TEMPLATE_TOOL_NAMES = ["list_network_templates", "get_network_template", "create_monitor_from_template"] as const;

/**
 * Registers the template tools disabled, then asks the API once whether
 * templates exist on this server: only then are they enabled (clients get
 * a tools/list_changed), so an agent is never offered a tool that 404s.
 * Resolves to whether they were enabled.
 */
export async function registerNetworkTemplateTools(
  server: McpServer,
  client: MonityApiClient,
  options: { appOrigin?: string } = {},
): Promise<boolean> {
  const origin = (options.appOrigin || APP_ORIGIN).replace(/\/+$/, "");
  const withUrl = <T extends { slug?: string; publicId: string }>(t: T) => ({ ...t, url: pageUrl("templates", t.slug || t.publicId, origin) });
  const run = async (fn: () => Promise<unknown>) => {
    try {
      return { content: [{ type: "text" as const, text: JSON.stringify(await fn(), null, 2) }] };
    } catch (error) {
      return { content: [{ type: "text" as const, text: error instanceof Error ? error.message : "Network request failed" }], isError: true };
    }
  };
  const tools = [
    server.registerTool(
      "list_network_templates",
      {
        title: "List Monity Network templates",
        description:
          "Monitor setups people share on Monity Network so others can use them on their own pages (\"Shopify restock\", \"job board: new roles matching a keyword\"). Each has what it does in plain words (lines), what kind of page it works on (worksOn/platform), and how many people use it. Use create_monitor_from_template to track a page this way.",
        inputSchema: {
          q: z.string().optional().describe("Words to search titles and descriptions"),
          category: z.string().optional().describe("Filter by Network topic"),
          worksOn: z.enum(["ANY", "PLATFORM", "SITE"]).optional().describe("Template compatibility category"),
          hunter: z.string().optional().describe("Filter by the template author handle"),
          offset: z.number().int().min(0).max(1000).optional().describe("Pagination offset (default 0, maximum 1000)"),
          platform: z.string().optional().describe("A platform key, e.g. shopify, greenhouse, github-releases (see platforms in the result)"),
          sort: z.enum(["popular", "new"]).optional().describe("Default popular"),
          limit: z.number().int().min(1).max(50).optional().describe("Default 24"),
        },
      },
      ({ q, platform, sort, limit, category, worksOn, hunter, offset }) =>
        run(async () => {
          const page = (await client.get("/api/v1/network/templates", { q, platform, sort, limit, category, worksOn, hunter, offset })) as { items: Array<{ slug: string; publicId: string }> };
          return { ...page, items: page.items.map(withUrl) };
        }),
    ),
    server.registerTool(
      "get_network_template",
      {
        title: "Get a Network template",
        description: "One template: its setup in plain words and in fields, what it works on, an example page and the public tracker it came from.",
        inputSchema: { ref: z.string().min(1).describe("Template slug or id") },
      },
      ({ ref }) => run(async () => withUrl((await client.get(`/api/v1/network/templates/${encodeURIComponent(ref)}`)) as { slug: string; publicId: string })),
    ),
    server.registerTool(
      "create_monitor_from_template",
      {
        title: "Create a monitor from a template",
        description:
          "Create a monitor on the user's own page with a Network template's setup (how it compares, the element, keywords, AI instructions). Nothing from the template's author is copied except the setup. Needs a write-scope key; subject to the account plan's monitor limit. Check the template's worksOn first: a Shopify template needs a Shopify page.",
        inputSchema: {
          ref: z.string().min(1).describe("Template slug or id (list_network_templates)"),
          url: z.string().describe("Absolute http(s) URL of the page to monitor"),
          name: z.string().optional().describe("Monitor name (defaults to the template's title)"),
          workspaceId: z.number().int().positive().optional().describe("Destination workspace from list_workspaces; omitted uses the existing personal-workspace default"),
        },
      },
      ({ ref, url, name, workspaceId }) => run(() => client.post(`/api/v1/network/templates/${encodeURIComponent(ref)}/monitors`, { url, name, workspaceId })),
    ),
  ];
  for (const tool of tools) tool.disable();
  try {
    await client.get("/api/v1/network/templates", { limit: 1 });
  } catch {
    return false;
  }
  for (const tool of tools) tool.enable();
  return true;
}
