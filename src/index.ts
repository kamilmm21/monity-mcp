#!/usr/bin/env node
// monity-mcp — MCP server exposing a monity.ai account's monitors and check
// results (read-only) to MCP clients over stdio.
//
// Config (env):
//   MONITY_API_KEY  required — account API key (mk_live_…)
//   MONITY_API_URL  optional — defaults to https://api.monity.ai
//
// stdout carries the MCP protocol; anything human-readable goes to stderr.

import { registerSupervisorTools } from './supervisor.js';
import { registerNetworkTemplateTools, registerNetworkTools } from './network.js';
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { MonityApiClient, MonityApiError } from "./api.js";

const server = new McpServer({
  name: "monity",
  version: "0.5.0",
});

// Fail fast with a clean message (no stack trace) when the key is missing.
if (!process.env.MONITY_API_KEY) {
  console.error(
    "monity-mcp: MONITY_API_KEY is not set.\n" +
      "Create an API key in your monity.ai dashboard (or POST /api/v1/keys) and add it to this server's env config.",
  );
  process.exit(1);
}

const client = new MonityApiClient({
  apiKey: process.env.MONITY_API_KEY,
  baseUrl: process.env.MONITY_API_URL,
});

type ToolContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string };

type ToolResult = {
  content: ToolContent[];
  isError?: boolean;
};

// One shared wrapper: serialize successes as JSON, turn API failures into
// isError results with actionable messages instead of protocol errors.
async function run(fn: () => Promise<unknown>): Promise<ToolResult> {
  try {
    const data = await fn();
    return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
  } catch (error) {
    const message =
      error instanceof MonityApiError
        ? error.message
        : `Unexpected error: ${error instanceof Error ? error.message : String(error)}`;
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

server.registerTool(
  "list_monitors",
  {
    title: "List monitors",
    description:
      "List the website monitors (tasks) in the monity.ai account: name, monitored URL, type, active state, labels, and last/next check times. Use this first to find a monitor's uuid for the other tools.",
    inputSchema: {
      page: z.number().int().min(1).optional().describe("Page number (default 1)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Results per page (default 25, max 100)"),
      active: z.boolean().optional().describe("Filter by active state"),
      label: z.string().optional().describe("Filter by label name"),
      workspaceId: z
        .number()
        .int()
        .optional()
        .describe("Only monitors in this workspace (from list_workspaces)"),
    },
  },
  async ({ page, limit, active, label, workspaceId }) =>
    run(() => client.listMonitors({ page, limit, active, label, workspaceId })),
);

// The one tool that returns pixels rather than JSON. Everything else here
// describes a change; this lets the client actually look at the page.
server.registerTool(
  "view_check_screenshot",
  {
    title: "View a check screenshot",
    description:
      "Returns the actual screenshot image from a check, so you can SEE the monitored page rather than infer it from a diff percentage. view: 'current' (the page as of this check), 'previous' (the page before it), or 'diff' (the two composited with changes highlighted). Pass checkId 'latest' to see the current state of a monitor without looking up a check id first. Use this to answer 'what does the page look like now?', to judge whether a reported change actually matters, and to work out the right CSS selector for an action or extractor by looking at the layout.",
    inputSchema: {
      uuid: z.string().describe("Monitor uuid (from list_monitors)"),
      checkId: z
        .string()
        .optional()
        .describe(
          "Check id (from get_check_history), or 'latest' for the most recent completed check. Defaults to 'latest'.",
        ),
      view: z
        .enum(["current", "previous", "diff"])
        .optional()
        .describe(
          "Which image: 'current' (default), 'previous', or 'diff' with changes highlighted",
        ),
      maxWidth: z
        .number()
        .int()
        .optional()
        .describe("Longest width to scale to, default 1200, max 4000"),
      maxHeight: z
        .number()
        .int()
        .optional()
        .describe(
          "Height bound, default 3000, max 4000. Full-page captures are very tall, so this is what usually decides the scale.",
        ),
    },
  },
  async (args): Promise<ToolResult> => {
    try {
      const image = await client.getCheckScreenshot(
        args.uuid,
        args.checkId || "latest",
        {
          view: args.view,
          maxWidth: args.maxWidth,
          maxHeight: args.maxHeight,
        },
      );

      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                view: image.meta.view || args.view || "current",
                width: image.meta.width || null,
                height: image.meta.height || null,
                downscaled: image.meta.downscaled === "true",
              },
              null,
              2,
            ),
          },
          {
            type: "image",
            data: image.base64,
            mimeType: image.mimeType,
          },
        ],
      };
    } catch (error) {
      const message =
        error instanceof MonityApiError
          ? error.message
          : `Unexpected error: ${
              error instanceof Error ? error.message : String(error)
            }`;
      return { content: [{ type: "text", text: message }], isError: true };
    }
  },
);

server.registerTool(
  "get_account",
  {
    title: "Get account and plan",
    description:
      "Who is connected and what their monity.ai plan allows: plan name, credit refresh date, active monitors used and slots left per workspace, check credits left (a check normally costs one), and the check frequencies the plan allows. Use it before creating a monitor or changing a frequency, and to explain a refused create.",
    inputSchema: {},
  },
  async () => run(() => client.getAccount()),
);

server.registerTool(
  "list_workspaces",
  {
    title: "List workspaces",
    description:
      "List the account's workspaces (business accounts hold several; personal accounts have one). Use this to find the workspaceId to filter list_monitors by, or to create a monitor into a team workspace instead of the key owner's personal one.",
    inputSchema: {},
  },
  async () => run(() => client.listWorkspaces()),
);

// Skills: extra checks a monitor runs on every check, each with its own alert
// rules. Older API versions answer 404 here, which surfaces as a tool error.
server.registerTool(
  "list_skills",
  {
    title: "List monitoring skills",
    description:
      "The skills a monitor can carry on this account: extra checks run on every check, each with its own alert rules (speed and Core Web Vitals, SEO, accessibility, broken links, security signals, page problems, third-party scripts, cookies and trackers, SSL certificate and domain expiry). Each entry gives the name for create_monitor/update_monitor `skills`, the rule ids, units, defaults and ranges for `skillAlerts`, its options, and `locked` when the plan does not include it.",
    inputSchema: {},
  },
  async () => run(() => client.listSkills()),
);

server.registerTool(
  "get_monitor",
  {
    title: "Get monitor",
    description:
      "Get one monitor's configuration summary by uuid (type, frequency, threshold, extractor, labels, timestamps).",
    inputSchema: {
      uuid: z.string().describe("Monitor uuid (from list_monitors)"),
    },
  },
  async ({ uuid }) => run(() => client.getMonitor(uuid)),
);

server.registerTool(
  "get_latest_result",
  {
    title: "Get latest result",
    description:
      "Get a monitor's most recent completed check: status, whether it alerted, the extracted output (current and previous value), AI summary, and artifact URLs (screenshots, diff image, HTML snapshot). This answers questions like 'what is the price now?' or 'did anything change?'. pageAccess says what the browser reached; when reachedContent is false the check saw a challenge, login or error page, so report that, not a change in content.",
    inputSchema: {
      uuid: z.string().describe("Monitor uuid (from list_monitors)"),
    },
  },
  async ({ uuid }) => run(() => client.getLatestResult(uuid)),
);

server.registerTool(
  "get_check_history",
  {
    title: "Get check history",
    description:
      "List a monitor's past checks (newest first): timestamps, status, alerted flag, percent difference, errors. Use get_check for the full detail of one check. pageAccess says what the browser reached; when reachedContent is false the check saw a challenge, login or error page, so report that, not a change in content.",
    inputSchema: {
      uuid: z.string().describe("Monitor uuid (from list_monitors)"),
      status: z
        .string()
        .optional()
        .describe(
          "Filter by status: ALERT_SENT, CHANGE, NO_CHANGE, or ERROR",
        ),
      from: z.string().optional().describe("ISO date lower bound (inclusive)"),
      to: z.string().optional().describe("ISO date upper bound (inclusive)"),
      page: z.number().int().min(1).optional().describe("Page number (default 1)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Results per page (default 10 here, max 100)"),
      includeHidden: z.boolean().optional().describe("Include changes the user hid (hide_change). Default false."),
    },
  },
  async ({ uuid, status, from, to, page, limit, includeHidden }) =>
    run(() =>
      client.listChecks(uuid, { status, from, to, page, limit: limit ?? 10, includeHidden }),
    ),
);

server.registerTool(
  "get_check",
  {
    title: "Get check detail",
    description:
      "Get the full detail of one specific check by id: before/after screenshots, the highlighted difference, the AI summary of what changed, extracted values (current + previous), and the full HTML copy monity.ai kept of the page. pageAccess says what the browser reached; when reachedContent is false the check saw a challenge, login or error page, so report that, not a change in content.",
    inputSchema: {
      uuid: z.string().describe("Monitor uuid (from list_monitors)"),
      checkId: z.string().describe("Check id (from get_check_history)"),
    },
  },
  async ({ uuid, checkId }) => run(() => client.getCheck(uuid, checkId)),
);

server.registerTool(
  "get_recent_changes",
  {
    title: "Get recent changes across all monitors",
    description:
      "Account-wide feed of completed checks, newest first, each already carrying its monitor (name + URL), the AI summary of what changed, and the extracted output. This is the tool to use for reporting questions — 'what changed this week?', 'summarise my monitors', 'which pages moved?' — because it answers them in ONE call. Do not loop get_check_history over every monitor for that. Defaults to alerts only; set alertedOnly false to include no-change runs as a data feed. pageAccess says what the browser reached; when reachedContent is false the check saw a challenge, login or error page, so report that, not a change in content.",
    inputSchema: {
      alertedOnly: z
        .boolean()
        .optional()
        .describe(
          "true (default) returns only checks that detected a change and alerted; false returns every completed check",
        ),
      from: z
        .string()
        .optional()
        .describe(
          "ISO date lower bound, inclusive — e.g. last week's date for a weekly report",
        ),
      to: z.string().optional().describe("ISO date upper bound (inclusive)"),
      label: z.string().optional().describe("Only monitors carrying this label"),
      monitorUuid: z
        .string()
        .optional()
        .describe("Restrict to a single monitor (from list_monitors)"),
      status: z
        .string()
        .optional()
        .describe(
          "Explicit status filter: ALERT_SENT, CHANGE, NO_CHANGE or ERROR. Ignored when alertedOnly is true.",
        ),
      page: z.number().int().min(1).optional().describe("Page number (default 1)"),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe("Results per page (default 25, max 100)"),
      includeHidden: z.boolean().optional().describe("Include changes the user hid (hide_change). Default false."),
    },
  },
  async (args) =>
    run(() =>
      client.listAccountChecks({
        // Default to alerts: an unfiltered feed is mostly NO_CHANGE noise,
        // which is exactly what a summarising caller does not want.
        alertedOnly: args.alertedOnly === undefined ? true : args.alertedOnly,
        from: args.from,
        to: args.to,
        label: args.label,
        monitorUuid: args.monitorUuid,
        status: args.status,
        page: args.page,
        limit: args.limit,
        includeHidden: args.includeHidden,
      }),
    ),
);

// Write tools. They need an API key with the 'write' scope — without it the
// API answers 403 with an actionable message, which surfaces as an isError
// result. Every operation is plan-gated server-side.
// Keep these schemas in sync with the hosted endpoint
// (https://api.monity.ai/mcp).

const notifyConditionShape = z.object({
  conditionType: z
    .enum(["con", "eq", "not", "gt", "gte", "lt", "lte"])
    .describe(
      "con = output contains value, eq = equals, not = does not equal, gt/gte/lt/lte = numeric comparison of the extracted output",
    ),
  value: z
    .union([z.string(), z.number()])
    .describe("Comparison value (number for gt/gte/lt/lte)"),
});

// Job.frequency is minutes-as-string. A value outside this set leaves the
// scheduler unable to compute a nextCheck, so the monitor is created and then
// never runs — a zod enum makes that unrepresentable rather than a 400 the
// model has to learn from. Keep in sync with the hosted endpoint.
const FREQUENCY_VALUES = [
  "5",
  "15",
  "30",
  "60",
  "180",
  "360",
  "720",
  "1440",
  "10080",
  "302400",
] as const;

const FREQUENCY_DESCRIPTION =
  "Minutes between checks, as a string: '5', '15', '30', '60' (hourly), '180', '360', '720', '1440' (daily), '10080' (weekly), '302400' (monthly). Omit for the plan default. A frequency faster than the plan allows is raised to the plan minimum.";

// Pre-check page interactions, replayed in order before the comparison. This
// is how a monitor gets past a cookie wall, expands a collapsed section, or
// picks a variant before the content being monitored exists.
const actionShape = z.object({
  type: z
    .enum([
      "CLICK",
      "TYPE",
      "SELECT",
      "MOUSEOVER",
      "SCROLL",
      "WAIT",
      "REFRESH",
      "BLOCK",
    ])
    .describe(
      "CLICK an element, TYPE text into it, SELECT a dropdown option, MOUSEOVER to reveal a menu, SCROLL (optionally by pixels), WAIT a number of milliseconds, REFRESH the page, or BLOCK (remove) an element from the page before comparing",
    ),
  selector: z
    .string()
    .optional()
    .describe(
      'How to find the element, as a Playwright selector. CSS by default ("#accept-cookies", ".product .price"); a string starting with "/" is treated as XPath ("//button[contains(text(),\'Show more\')]"); Playwright engine prefixes also work, and "text=Show more" is usually the most robust choice for a button identified by its label rather than by a hashed class. Required for CLICK, TYPE, SELECT, MOUSEOVER and BLOCK.',
    ),
  value: z
    .union([z.string(), z.number()])
    .optional()
    .describe(
      "Text to type for TYPE, option to pick for SELECT, milliseconds for WAIT (max 60000), pixels for SCROLL",
    ),
  active: z
    .boolean()
    .optional()
    .describe("Defaults to true; false keeps the step but skips it"),
});

const ACTIONS_DESCRIPTION =
  'Ordered list of interactions to perform before each check, e.g. [{"type":"CLICK","selector":"#accept-cookies"},{"type":"WAIT","value":1500},{"type":"CLICK","selector":".load-more"}]. Use this when the content to monitor is behind a cookie banner, a tab, a "show more" control, or a dropdown. Max 20 steps. Script and JS/CSS injection steps are dashboard-only and rejected here.';

const smartFieldDescriptions = {
  notifyWhen:
    "Natural-language alert condition evaluated by AI on every check, e.g. 'notify me when the price drops below $500' or 'alert when the Pro plan changes'. Mutually exclusive with notifyConditions.",
  notifyConditions:
    "Deterministic alert conditions on the extracted output (no AI credits). All conditions must pass. Requires the output to change. Mutually exclusive with notifyWhen. Not available for HTML monitors.",
  jsonPath:
    "For JSON API endpoints: JSONPath to the value to monitor, e.g. $.data.items[0].price. Starts with '$'.",
  outputExtractor:
    "How to extract the monitored value from the page text: NUMBER pulls the first number (good for prices), REGEX applies outputExtractorPattern, NONE keeps the full text.",
  outputExtractorPattern:
    "Regular expression for outputExtractor: REGEX — bare pattern or /pattern/flags; the first capture group (or full match) becomes the monitored output, e.g. 'In stock: (\\d+)'",
  keywords:
    'TEXT monitors only: comma-separated keywords to look for, e.g. "sold out, unavailable"',
  keywordsAction:
    "TEXT monitors only: alert when keywords are ADDED to the page (default) or REMOVED from it",
  notifyEmails:
    "Extra email addresses to CC on alerts (workspace members are emailed by default)",
  notifyWebhookUrl:
    "Webhook URL to POST alerts to (HMAC-signed with the account webhook secret)",
};

const SKILLS_DESCRIPTION =
  "Extra checks to run on the page at every check, each alerting on its own rules, on top of change monitoring: skill names from list_skills ('perf', 'seo', 'a11y', 'links', 'xss', 'tls', 'scripts', 'privacy', …) or plain words ('core web vitals', 'ssl', 'gdpr'). Add one only when the user asks for what it does. A skill the plan does not include is not added and comes back in skillsSkipped.";
const SKILL_ALERTS_DESCRIPTION =
  'Alert rules per skill, only when the user names a threshold or a rule, e.g. {"perf": {"lcp": 3}}: a number sets the rule\'s threshold and turns it on (seconds for timings, MB for page weight, days for expiry, 0-100 for scores), true/false turns a rule on or off, null resets it. Rule ids are in list_skills. A skill named here is added to the monitor.';

server.registerTool(
  "create_monitor",
  {
    title: "Create monitor",
    description:
      "Create a new website monitor that keeps checking after this conversation ends: monity.ai checks the page on a schedule in its own cloud with a stealth browser (Camoufox, an anti-detection Firefox) and smart proxies that switch to residential routes when a site blocks the check, keeps a full-page screenshot and a full HTML copy of the page for every check, and alerts only when the change matters (requires a write-scope API key; subject to the plan's monitor limit). compareType AUTO (default) covers most pages; VISUAL for pixel comparison, TEXT for keyword monitoring, HTML for markup diffs. Express the full intent in one call: use notifyWhen for a natural-language alert condition ('price drops below $500'), or notifyConditions + outputExtractor/jsonPath for deterministic threshold alerts without AI.",
    inputSchema: {
      websiteUrl: z
        .string()
        .describe("Absolute http(s) URL of the page to monitor"),
      selector: z
        .string()
        .optional()
        .describe(
          "CSS selector of ONE element to monitor instead of the whole page (e.g. '.product-price' or '#stock-status'). Makes an element monitor that is found by this selector on every check; leave compareType unset.",
        ),
      labels: z
        .array(z.string())
        .optional()
        .describe("Label names to file the monitor under (up to 10); existing labels with the same name are reused."),
      name: z
        .string()
        .optional()
        .describe("Monitor name (defaults to the URL host/path)"),
      compareType: z
        .enum(["AUTO", "VISUAL", "TEXT", "HTML"])
        .optional()
        .describe("Comparison mode (default AUTO)"),
      frequency: z
        .enum(FREQUENCY_VALUES)
        .optional()
        .describe(FREQUENCY_DESCRIPTION),
      notifyWhen: z.string().optional().describe(smartFieldDescriptions.notifyWhen),
      notifyConditions: z
        .array(notifyConditionShape)
        .optional()
        .describe(smartFieldDescriptions.notifyConditions),
      jsonPath: z.string().optional().describe(smartFieldDescriptions.jsonPath),
      outputExtractor: z
        .enum(["NONE", "NUMBER", "REGEX"])
        .optional()
        .describe(smartFieldDescriptions.outputExtractor),
      outputExtractorPattern: z
        .string()
        .optional()
        .describe(smartFieldDescriptions.outputExtractorPattern),
      keywords: z.string().optional().describe(smartFieldDescriptions.keywords),
      keywordsAction: z
        .enum(["ADDED", "REMOVED"])
        .optional()
        .describe(smartFieldDescriptions.keywordsAction),
      notifyEmails: z
        .array(z.string())
        .optional()
        .describe(smartFieldDescriptions.notifyEmails),
      notifyWebhookUrl: z
        .string()
        .optional()
        .describe(smartFieldDescriptions.notifyWebhookUrl),
      actions: z.array(actionShape).optional().describe(ACTIONS_DESCRIPTION),
      workspaceId: z
        .number()
        .int()
        .optional()
        .describe(
          "Workspace to create the monitor in (from list_workspaces). Defaults to the key owner's personal workspace, which on a business account is NOT visible to the rest of the team — pass this to put it somewhere shared.",
        ),
      skills: z.array(z.string().max(80)).max(30).optional().describe(SKILLS_DESCRIPTION),
      skillAlerts: z.record(z.string(), z.any()).optional().describe(SKILL_ALERTS_DESCRIPTION),
    },
  },
  async (args) =>
    run(() =>
      client.createMonitor({
        websiteUrl: args.websiteUrl,
        name: args.name,
        compareType: args.compareType,
        frequency: args.frequency,
        notifyWhen: args.notifyWhen,
        notifyConditions: args.notifyConditions,
        jsonPath: args.jsonPath,
        outputExtractor: args.outputExtractor,
        outputExtractorPattern: args.outputExtractorPattern,
        keywords: args.keywords,
        keywordsAction: args.keywordsAction,
        notifyEmails: args.notifyEmails,
        notifyWebhookUrl: args.notifyWebhookUrl,
        selector: args.selector,
        labels: args.labels,
        actions: args.actions,
        workspaceId: args.workspaceId,
        skills: args.skills,
        skillAlerts: args.skillAlerts,
      }),
    ),
);

server.registerTool(
  "update_monitor",
  {
    title: "Update monitor",
    description:
      "Update an existing monitor: rename, change frequency, pause/resume, or change its alert conditions, extraction and pre-check actions (requires a write-scope API key). Omitted fields stay unchanged; pass null to clear notifyWhen, notifyConditions, jsonPath, outputExtractorPattern, notifyWebhookUrl or actions.",
    inputSchema: {
      uuid: z.string().describe("Monitor uuid (from list_monitors)"),
      name: z.string().optional().describe("New monitor name"),
      frequency: z
        .enum(FREQUENCY_VALUES)
        .optional()
        .describe(FREQUENCY_DESCRIPTION),
      active: z
        .boolean()
        .optional()
        .describe("true resumes checks, false pauses them"),
      notifyWhen: z
        .string()
        .nullable()
        .optional()
        .describe(smartFieldDescriptions.notifyWhen + " Pass null to clear."),
      notifyConditions: z
        .array(notifyConditionShape)
        .nullable()
        .optional()
        .describe(smartFieldDescriptions.notifyConditions + " Pass null to clear."),
      jsonPath: z
        .string()
        .nullable()
        .optional()
        .describe(smartFieldDescriptions.jsonPath + " Pass null to clear."),
      outputExtractor: z
        .enum(["NONE", "NUMBER", "REGEX"])
        .optional()
        .describe(smartFieldDescriptions.outputExtractor),
      outputExtractorPattern: z
        .string()
        .nullable()
        .optional()
        .describe(
          smartFieldDescriptions.outputExtractorPattern + " Pass null to clear.",
        ),
      keywords: z
        .string()
        .nullable()
        .optional()
        .describe(smartFieldDescriptions.keywords + " Pass null to clear."),
      keywordsAction: z
        .enum(["ADDED", "REMOVED"])
        .optional()
        .describe(smartFieldDescriptions.keywordsAction),
      notifyEmails: z
        .array(z.string())
        .nullable()
        .optional()
        .describe(smartFieldDescriptions.notifyEmails + " Pass null to clear."),
      notifyWebhookUrl: z
        .string()
        .nullable()
        .optional()
        .describe(
          smartFieldDescriptions.notifyWebhookUrl + " Pass null to clear.",
        ),
      actions: z
        .array(actionShape)
        .nullable()
        .optional()
        .describe(
          ACTIONS_DESCRIPTION +
            " Replaces the whole list; read the monitor first to keep existing steps. Pass null to remove them all.",
        ),
      skills: z
        .array(z.string().max(80))
        .max(30)
        .nullable()
        .optional()
        .describe(SKILLS_DESCRIPTION + " Replaces the monitor's skills; pass null to remove them all."),
      skillAlerts: z
        .record(z.string(), z.any())
        .optional()
        .describe(SKILL_ALERTS_DESCRIPTION + " Merged into the monitor's current rules."),
    },
  },
  async (args) => {
    const { uuid, ...rest } = args;
    // Forward only the keys the caller actually sent so an omitted field
    // stays "leave unchanged" while an explicit null clears it.
    const changes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(rest)) {
      if (value !== undefined) {
        changes[key] = value;
      }
    }
    return run(() => client.updateMonitor(uuid, changes));
  },
);

server.registerTool(
  "pause_monitor",
  {
    title: "Pause monitor",
    description:
      "Pause a monitor — stops scheduled checks, keeps history (requires a write-scope API key).",
    inputSchema: {
      uuid: z.string().describe("Monitor uuid (from list_monitors)"),
    },
  },
  async ({ uuid }) => run(() => client.pauseMonitor(uuid)),
);

server.registerTool(
  "resume_monitor",
  {
    title: "Resume monitor",
    description:
      "Resume a paused monitor (requires a write-scope API key; subject to the plan's active-monitor limit).",
    inputSchema: {
      uuid: z.string().describe("Monitor uuid (from list_monitors)"),
    },
  },
  async ({ uuid }) => run(() => client.resumeMonitor(uuid)),
);

// Same tools as the hosted endpoint.
server.registerTool(
  "run_monitor",
  {
    title: "Run a check now",
    description:
      "Check an active monitor's page now instead of waiting for its schedule (requires a write-scope API key). The check runs in monity.ai's cloud browser and takes up to a minute or two; then get_latest_result shows it. Counts against the plan like any check. Resume a paused monitor first.",
    inputSchema: { uuid: z.string().describe("Monitor uuid (from list_monitors)") },
  },
  async ({ uuid }) => run(() => client.runMonitor(uuid)),
);

server.registerTool(
  "delete_monitor",
  {
    title: "Delete monitor",
    description:
      "Permanently delete a monitor with all its checks, screenshots and HTML copies (requires a write-scope API key). This cannot be undone: confirm with the user first, and use pause_monitor instead when they only want it to stop checking.",
    inputSchema: { uuid: z.string().describe("Monitor uuid (from list_monitors)") },
  },
  async ({ uuid }) => run(() => client.deleteMonitor(uuid)),
);

server.registerTool(
  "hide_change",
  {
    title: "Hide a change",
    description:
      "Hide one detected change from this user's history and recent changes, for example a false alarm (requires a write-scope API key). Nothing is deleted and teammates still see it; unhide_change brings it back, and includeHidden shows hidden ones.",
    inputSchema: {
      uuid: z.string().describe("Monitor uuid"),
      checkId: z.string().describe("Check id of the change (from get_recent_changes or get_check_history)"),
    },
  },
  async ({ uuid, checkId }) => run(() => client.setChangeHidden(uuid, checkId, true)),
);

server.registerTool(
  "unhide_change",
  {
    title: "Show a hidden change again",
    description: "Show a change the user hid with hide_change in their history and recent changes again (requires a write-scope API key).",
    inputSchema: {
      uuid: z.string().describe("Monitor uuid"),
      checkId: z.string().describe("Check id of the hidden change"),
    },
  },
  async ({ uuid, checkId }) => run(() => client.setChangeHidden(uuid, checkId, false)),
);

registerSupervisorTools(server, client);
// The public Monity Network (any key).
registerNetworkTools(server, client, { appOrigin: process.env.MONITY_APP_URL });

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // P16: template tools appear only if this server has templates on (never fails startup).
  void registerNetworkTemplateTools(server, client, { appOrigin: process.env.MONITY_APP_URL }).catch(() => false);
  console.error("monity-mcp ready (stdio)");
}

main().catch((error) => {
  console.error(
    error instanceof Error ? error.message : `monity-mcp failed to start: ${error}`,
  );
  process.exit(1);
});
