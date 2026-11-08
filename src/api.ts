// Thin HTTP client for the monity.ai public read-only API (/api/v1).
// Auth: account API key (mk_live_…) sent as X-Api-Key. The MCP server is the
// only consumer; errors are mapped to plain-language messages that an LLM (and
// its user) can act on directly.

export interface MonityApiClientOptions {
  apiKey: string;
  baseUrl?: string;
  // Injectable for tests; defaults to global fetch (Node 18+).
  fetchImpl?: typeof fetch;
}

export class MonityApiError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "MonityApiError";
  }
}

const DEFAULT_BASE_URL = "https://api.monity.ai";

export class MonityApiClient {
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: MonityApiClientOptions) {
    if (!options.apiKey) {
      throw new MonityApiError(
        "MONITY_API_KEY is not set. Create an API key in your monity.ai dashboard (or POST /api/v1/keys) and set the MONITY_API_KEY environment variable.",
      );
    }
    this.apiKey = options.apiKey;
    this.baseUrl = (options.baseUrl || DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  buildUrl(path: string, query: Record<string, unknown> = {}): string {
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [key, value] of Object.entries(query)) {
      if (value === undefined || value === null || value === "") continue;
      url.searchParams.set(key, String(value));
    }
    return url.toString();
  }

  get(path: string, query: Record<string, unknown> = {}): Promise<unknown> {
    return this.request("GET", path, query);
  }

  post(
    path: string,
    body?: Record<string, unknown>,
    query: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.request("POST", path, query, body);
  }

  patch(
    path: string,
    body?: Record<string, unknown>,
    query: Record<string, unknown> = {},
  ): Promise<unknown> {
    return this.request("PATCH", path, query, body);
  }

  put(path: string, body?: Record<string, unknown>): Promise<unknown> {
    return this.request("PUT", path, {}, body);
  }

  delete(path: string, query: Record<string, unknown> = {}): Promise<unknown> {
    return this.request("DELETE", path, query);
  }

  private async request(
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    path: string,
    query: Record<string, unknown> = {},
    body?: Record<string, unknown>,
  ): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.buildUrl(path, query), {
        method,
        headers: {
          "X-Api-Key": this.apiKey,
          Accept: "application/json",
          "User-Agent": "monity-mcp/0.3.0",
          ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      throw new MonityApiError(
        `Could not reach the monity API at ${this.baseUrl}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    if (response.ok) {
      return response.json();
    }

    const responseBody = await response.text().catch(() => "");
    const serverMessage = extractMessage(responseBody);

    switch (response.status) {
      case 401:
        throw new MonityApiError(
          "The monity API rejected the API key (invalid or revoked). Check MONITY_API_KEY, or create a new key in the monity.ai dashboard.",
          401,
        );
      case 403:
        throw new MonityApiError(
          serverMessage ||
            "This API key is not allowed to do that (missing 'write' scope, or a plan limit was reached).",
          403,
        );
      case 404:
        throw new MonityApiError(
          serverMessage ||
            "Not found — check the monitor uuid / check id (list_monitors shows valid uuids).",
          404,
        );
      case 429:
        throw new MonityApiError(
          "Rate limit exceeded for this API key. Wait a minute and try again.",
          429,
        );
      default:
        throw new MonityApiError(
          `monity API error ${response.status}${serverMessage ? `: ${serverMessage}` : ""}`,
          response.status,
        );
    }
  }

  // --- endpoint wrappers ---

  // Screenshots come back as image bytes, already scaled server-side, so this
  // package needs no image library to hand a client something displayable.
  async getCheckScreenshot(
    uuid: string,
    checkId: string,
    params: { view?: string; maxWidth?: number; maxHeight?: number } = {},
  ): Promise<{ base64: string; mimeType: string; meta: Record<string, string> }> {
    const url = this.buildUrl(
      `/api/v1/monitors/${encodeURIComponent(uuid)}/checks/${encodeURIComponent(
        checkId,
      )}/screenshot`,
      params as Record<string, unknown>,
    );

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: { "X-Api-Key": this.apiKey },
      });
    } catch (error) {
      throw new MonityApiError(
        `Could not reach the monity API: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }

    if (!response.ok) {
      // Errors are still JSON even though success is binary.
      let message = `Request failed with status ${response.status}`;
      try {
        const body: any = await response.json();
        if (body?.message) {
          message = Array.isArray(body.message)
            ? body.message.join("; ")
            : String(body.message);
        }
      } catch {
        // keep the status-based message
      }
      throw new MonityApiError(message, response.status);
    }

    const bytes = Buffer.from(await response.arrayBuffer());
    return {
      base64: bytes.toString("base64"),
      mimeType: response.headers.get("content-type") || "image/png",
      meta: {
        view: response.headers.get("x-monity-screenshot-view") || "",
        width: response.headers.get("x-monity-screenshot-width") || "",
        height: response.headers.get("x-monity-screenshot-height") || "",
        downscaled:
          response.headers.get("x-monity-screenshot-downscaled") || "",
      },
    };
  }

  /** The plan, its limits, and what is left of it per workspace. */
  getAccount() {
    return this.get("/api/v1/account");
  }

  listWorkspaces() {
    return this.get("/api/v1/workspaces");
  }

  listMonitors(params: {
    page?: number;
    limit?: number;
    active?: boolean;
    label?: string;
    compareType?: string;
    workspaceId?: number;
  }) {
    return this.get("/api/v1/monitors", params);
  }

  getMonitor(uuid: string) {
    return this.get(`/api/v1/monitors/${encodeURIComponent(uuid)}`);
  }

  // Account-wide check feed (GET /api/v1/checks): one request for "what
  // changed across everything", instead of a listChecks call per monitor.
  listAccountChecks(params: {
    alertedOnly?: boolean;
    status?: string;
    from?: string;
    to?: string;
    label?: string;
    monitorUuid?: string;
    page?: number;
    limit?: number;
    /** Include changes the key's user hid. */
    includeHidden?: boolean;
  }) {
    return this.get("/api/v1/checks", params);
  }

  listChecks(
    uuid: string,
    params: {
      page?: number;
      limit?: number;
      status?: string;
      from?: string;
      to?: string;
      /** Include changes the key's user hid. */
      includeHidden?: boolean;
    },
  ) {
    return this.get(
      `/api/v1/monitors/${encodeURIComponent(uuid)}/checks`,
      params,
    );
  }

  getCheck(uuid: string, checkId: string) {
    return this.get(
      `/api/v1/monitors/${encodeURIComponent(uuid)}/checks/${encodeURIComponent(checkId)}`,
    );
  }

  getLatestResult(uuid: string) {
    return this.get(`/api/v1/monitors/${encodeURIComponent(uuid)}/latest`);
  }

  // --- write endpoints (need a key with the 'write' scope) ---

  createMonitor(payload: {
    websiteUrl: string;
    name?: string;
    compareType?: string;
    frequency?: string;
    notifyWhen?: string;
    notifyConditions?: Array<{ conditionType: string; value: string | number }>;
    jsonPath?: string;
    outputExtractor?: string;
    outputExtractorPattern?: string;
    keywords?: string;
    keywordsAction?: string;
    notifyEmails?: string[];
    notifyWebhookUrl?: string;
    workspaceId?: number;
    /** CSS selector of one element to monitor (an element monitor). */
    selector?: string;
    /** Label names; existing labels with the same name are reused. */
    labels?: string[];
    actions?: Array<{
      type: string;
      selector?: string;
      value?: string | number;
      active?: boolean;
    }>;
    /** Skill names to attach (see listSkills). */
    skills?: string[];
    /** Alert rules per skill in shorthand, e.g. { perf: { lcp: 3 } }. */
    skillAlerts?: Record<string, unknown>;
  }) {
    return this.post("/api/v1/monitors", payload);
  }

  /** The skills a monitor can carry on this account, with their alert rules. */
  listSkills() {
    return this.get("/api/v1/skills");
  }

  updateMonitor(uuid: string, changes: Record<string, unknown>) {
    return this.patch(
      `/api/v1/monitors/${encodeURIComponent(uuid)}`,
      changes,
    );
  }

  pauseMonitor(uuid: string) {
    return this.post(`/api/v1/monitors/${encodeURIComponent(uuid)}/pause`);
  }

  resumeMonitor(uuid: string) {
    return this.post(`/api/v1/monitors/${encodeURIComponent(uuid)}/resume`);
  }

  /** Check an active monitor now (the dashboard's Run). */
  runMonitor(uuid: string) {
    return this.post(`/api/v1/monitors/${encodeURIComponent(uuid)}/run`);
  }

  /** Permanently delete a monitor with all its checks. */
  deleteMonitor(uuid: string) {
    return this.delete(`/api/v1/monitors/${encodeURIComponent(uuid)}`);
  }

  /** Hide (or show again) one change for the key's user; nothing is deleted. */
  setChangeHidden(uuid: string, checkId: string, hidden: boolean) {
    const path = `/api/v1/monitors/${encodeURIComponent(uuid)}/checks/${encodeURIComponent(checkId)}/hide`;
    return hidden ? this.post(path) : this.delete(path);
  }
}

function extractMessage(body: string): string | null {
  if (!body) return null;
  try {
    const parsed = JSON.parse(body);
    const message = parsed?.message ?? parsed?.error;
    if (Array.isArray(message)) return message.join("; ");
    return typeof message === "string" ? message : null;
  } catch {
    return body.length <= 200 ? body : null;
  }
}
