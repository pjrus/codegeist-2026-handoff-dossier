# Adding the Atlassian Forge MCP Server

The official **Atlassian Forge MCP Server** gives your AI coding assistant (Antigravity, Cursor, VS Code, Claude Code, Rovo Dev CLI, etc.) live access to up-to-date Forge documentation, `manifest.yml` schemas, UI Kit components, permissions/scopes, and Rovo/MCP module specs.

> **Important distinction:**
> - **Forge Docs MCP Server (this guide):** An Atlassian-hosted MCP server (`https://mcp.atlassian.com/v1/forge/mcp`) you connect to your **coding assistant** so it writes accurate Forge code. It does **not** replace the local `@forge/cli` (still required for `forge create`, `forge deploy`, and `forge tunnel`).
> - **App MCP Server (Codegeist bonus track):** The custom MCP server our Forge app itself will expose (`get_handoff_context`, `get_ticket_continuity_brief`) once we start coding.

---

## Prerequisites

- **Node.js 24.x** for this app’s Forge CLI and the optional `mcp-remote` proxy
- **No Atlassian login required** for the Forge documentation MCP endpoint

---

## Official Endpoint

- **URL:** `https://mcp.atlassian.com/v1/forge/mcp`
- **Transport:** Streamable HTTP (`http`)

---

## Setup by Client

### 1. Antigravity / Cursor / VS Code / Generic `mcp.json` (HTTP Transport)

Add this entry to your MCP configuration file:

```json
{
  "mcpServers": {
    "forge-knowledge": {
      "url": "https://mcp.atlassian.com/v1/forge/mcp",
      "transport": "http"
    }
  }
}
```

### 2. Clients Requiring Stdio Transport (`mcp-remote` Proxy)

If your MCP client only supports `stdio` servers, bridge the HTTP endpoint with `mcp-remote`:

```json
{
  "mcpServers": {
    "forge-knowledge": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "https://mcp.atlassian.com/v1/forge/mcp"]
    }
  }
}
```

### 3. Claude Code

```bash
claude mcp add --transport http forge-mcp https://mcp.atlassian.com/v1/forge/mcp
```

### 4. Rovo Dev CLI

Add to `~/.rovodev/mcp.json`:

```json
{
  "mcpServers": {
    "forge-knowledge": {
      "url": "https://mcp.atlassian.com/v1/forge/mcp",
      "transport": "http"
    }
  }
}
```

---

## Verifying Setup

1. Restart or reload your AI coding assistant/IDE.
2. Confirm `forge-knowledge` (or `forge-mcp`) appears in your active MCP servers list.
3. Test with a quick prompt:
   > *"Use the Forge MCP server to check the latest `manifest.yml` syntax for `rovo:agent`, `rovo:action`, and Forge UI Kit in Jira."*
