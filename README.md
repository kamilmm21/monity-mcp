# monity-mcp: the monity.ai MCP server

[![kamilmm21/monity-mcp MCP server](https://glama.ai/mcp/servers/kamilmm21/monity-mcp/badges/score.svg)](https://glama.ai/mcp/servers/kamilmm21/monity-mcp)

**monity.ai is a website monitoring platform: page changes, uptime, browser tests and web scraping in one account.
This MCP server lets Claude, ChatGPT, Cursor, Codex and other MCP clients use it from the conversation: watch a page
and say what changed, check that a site is up, read a browser test's last run, or keep a table of rows from many
pages up to date.**

Ask in your own words:

- "Watch https://example.com/pricing and tell me only when a plan or a price changes."
- "What changed on the pages I monitor this week?"
- "Show me that page as it looks now."
- "Add an uptime check for api.example.com every 5 minutes."
- "Which of my browser tests failed today, and at which step?"
- "Collect every product name and price on this category page and tell me tomorrow which rows are new."

monity.ai checks on a schedule in a real browser, compares each check with the last, and judges the change against
the rule you wrote in a sentence. The alert says what changed, with the page before and after.

## Connect

Most clients connect to monity.ai directly, with nothing to install.

| Client | How | What it can use |
|---|---|---|
| Claude (claude.ai, Claude Desktop) | Settings › Connectors › Add custom connector, address `https://api.monity.ai/plugins/mcp`, then sign in to monity.ai. The connector is in review for Claude's directory; until then it is added as a custom connector. | page monitors |
| ChatGPT | Apps: find monity.ai and connect it. | watching pages and what changed (no uptime checks, tests or datasets) |
| Claude Code | `claude mcp add --transport http --scope user monity https://api.monity.ai/mcp --header "Authorization: Bearer mk_live_…"` | everything below |
| Codex | `export MONITY_API_KEY="mk_live_…"`, then `codex mcp add monity --url https://api.monity.ai/mcp --bearer-token-env-var MONITY_API_KEY` | everything below |
| Cursor and other clients that take a URL | address `https://api.monity.ai/mcp`, header `Authorization: Bearer mk_live_…` | everything below |

With an API key, an MCP client manages page monitors and their checks, uptime monitors, browser tests and datasets.

## This package: for clients that start a local program

`monity-mcp` is a small bridge for clients that can only start a program, such as Claude Desktop's
`claude_desktop_config.json` or an editor's list of stdio servers. It passes every message to monity.ai's MCP server
with your key, so it offers the same tools as connecting with the key directly. No dependencies; Node.js 18 or later.

1. **Make a key.** In monity.ai: Developers › API keys. Give it write access if the assistant should create or change
   monitors. The key is shown once.
2. **Add the server.** In Claude Desktop, Settings › Developer › Edit config:

```json
{
  "mcpServers": {
    "monity": {
      "command": "npx",
      "args": ["-y", "monity-mcp"],
      "env": { "MONITY_API_KEY": "mk_live_…" }
    }
  }
}
```

3. Restart the client and ask.

## The free desktop app has its own MCP server

Monity Desktop (Mac and Windows) is free, with no account, no subscription and no credits. It runs page monitors,
uptime monitors, tests and datasets (in beta) on your own computer, and its Settings › AI tools (MCP) adds it to Claude Desktop
or Cursor with one click, and gives the lines for Claude Code and Codex. Its checks run only while the app is open and
the computer is awake. To point this package at it instead:

```json
"env": { "MONITY_API_KEY": "mk_live_…", "MONITY_MCP_URL": "http://127.0.0.1:43110/mcp" }
```

(the app's Settings shows its own port). Download: https://monity.ai/desktop/

## What you need

- A monity.ai account. The free plan works: 3 monitors and 100 checks a month, with pages checked every 3 hours at
  most and uptime every 5 minutes. Paid plans start at $10 a month billed yearly (https://monity.ai/pricing/).
- monity.ai does not claim to get around bot protection: pages that block automated visitors are reported as blocked.

## Settings

| Variable | |
|---|---|
| `MONITY_API_KEY` | Required. A key from Developers › API keys (or the desktop app's Settings › AI tools). |
| `MONITY_MCP_URL` | The full endpoint, e.g. the desktop app's `http://127.0.0.1:<port>/mcp`. |
| `MONITY_API_URL` | The API's origin when `MONITY_MCP_URL` is not set (default `https://api.monity.ai`). |

## When something is wrong

- **"Invalid or revoked API key"**: the key was mistyped, revoked, or made by someone who has left the account. Make a
  new one.
- **"Monity could not be reached"**: no network, or (for the desktop app) the app is not open.
- The bridge writes what it does to stderr; Claude Desktop shows it under Settings › Developer › the server's logs.

## Links

- monity.ai: https://monity.ai
- The MCP page: https://monity.ai/integrations/mcp/
- The Official MCP Registry entry: `ai.monity/monity`
- The REST API: https://monity.ai/integrations/rest-api/

## Development

This repository holds the source of version 0.5.0. The published package (`npx monity-mcp`) is 0.6.0, the bridge
described above.

```bash
npm install
npm test        # builds, then runs the unit tests
```

MIT licence. Monity.AI Ltd.
