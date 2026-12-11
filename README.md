<p align="center">
  <img src="./assets/logo.png" alt="Baton — Work Handoff & Continuity Logo" width="128" />
</p>

# Baton — Work Handoff & Continuity (Codegeist 2026)

> **Build with context. Ship with confidence.**  
> A 100% native Atlassian Forge app for **Codegeist 2026** that turns scattered Jira commitments, Confluence tribal knowledge, and Teamwork Graph collaboration signals into instant, zero-drop handoffs.

## Overview

When a team member goes on planned leave, takes an unexpected absence, or transitions roles, work stalls because context lives across disconnected Jira tickets, Confluence docs, and unwritten collaborator history.

**Baton — Work Handoff & Continuity** gives Managers and Team Leads a **Handoff Studio** across Jira and Confluence that:
1. Deterministically computes **Handoff Risk Scores (0–100)**, **Tribal Knowledge Gap Flags**, **Proactive Team Bus Factor Radar**, and **Smart Replacement Rankings** from Jira, Confluence, and Teamwork Graph.
2. Provides a **Preview-then-Apply** workflow with workload auto-balancing, backup overload guardrails, and editable assignee dropdowns before executing in one click.
3. Batch-reassigns Jira issues, posts tailored continuity briefs as issue comments, auto-publishes a living **Confluence Handoff Dossier** page, tracks acknowledgments / Welcome Back reclaims / rollbacks in Forge KVS, and ingests executed Handoff Plans into **Teamwork Graph**.
4. Powers an action-capable **Rovo Agent ("Baton Handoff Concierge")** with a `rovo:skill` playbook and **5 Forge MCP tools** (`analyze-user-handoff`, `get-ticket-continuity-brief`, `get-handoff-history`, `get-welcome-back-brief`, `get-team-bus-factor`) reusing the same backend engine.

## Hackathon Target

| Field | Detail |
| :--- | :--- |
| **Event** | Codegeist 2026 (Atlassian / Devpost) |
| **Submission Deadline** | 23 Dec 2026 @ 7:00am GMT+11 |
| **Main Category** | Apps for Business Teams *(bridging Software & Business teams)* |
| **Build Mode** | Solo, 100% native Forge (TypeScript + UI Kit + Rovo) |
| **External Servers / Paid LLMs** | None (zero external hosting, zero Forge LLM billing) |
| **Products** | Jira + Confluence + Rovo + Teamwork Graph |

### Bonus Prize Tracks Targeted (4 × $1,500)
- **Best Agents — Rovo / Assignable Agents:** `rovo:agent` ("Baton Handoff Concierge") + `rovo:skill` (`work-handoff-continuity`) + 7 reusable `action` modules.
- **Best Apps with Teamwork Graph Integration:** Consumes TWG collaboration context **and** ingests executed Handoff Plans as `atlassian:document` objects via `graph:connector` (`@forge/teamwork-graph`).
- **Best App with Atlassian MCP:** Exposes 5 read-only continuity tools (`analyze-user-handoff`, `get-ticket-continuity-brief`, `get-handoff-history`, `get-welcome-back-brief`, `get-team-bus-factor`) via `rovo:mcp`.
- **Best Marketplace Published App:** Least-privilege `manifest.yml` scopes, bundled branding assets, and 1-click sample scenario seeder for blank evaluation sites.

## Local Development, Verification & Deployment

### Prerequisites
1. **Node.js 22+ or 24+** and **Forge CLI** (`npm install -g @forge/cli && forge login`).
2. **Atlassian Developer Site** with Jira (required), Confluence (optional), and Rovo enabled.
3. **Official Atlassian Forge MCP Server** — see [**FORGE_MCP_SETUP.md**](./FORGE_MCP_SETUP.md).

### Commands
```bash
npm install           # Install dependencies
npm run typecheck     # Strict TypeScript check (src + tests)
npm test              # Run Vitest unit test suite
npm run lint          # Run forge lint against manifest.yml and handlers
forge deploy          # Deploy app to Forge environment
forge install         # Install on Jira (and optionally Confluence)
```

## Teamwork Graph Connector Documentation (`baton-handoff-connector`)

- **Data scope:** Ingests executed Baton Handoff Plan summaries as `atlassian:document` objects (plan ID, outgoing owner display name, project scope, status, reassigned issue keys, risk scores, leave dates, acknowledgment counts, and Confluence Dossier link). Jira ticket summaries and raw manager notes are omitted from graph payloads.
- **Permissions handling:** `replicatesPermissions: true`. Every ingested Handoff Plan uses native Atlassian participant-only ACLs (`{ type: 'USER', atlassianAccountId }`) restricted strictly to the outgoing owner, handoff executor, and incoming backup owners of successfully reassigned tickets—never workspace-wide `EVERYONE`.
- **Sync behavior:** `syncFidelity: upsert`, `supportsIncrementalSync: true`. New plans are ingested immediately on handoff execution and updated on acknowledgment, reclaim, or rollback. On connector `CREATED`/`UPDATED`, Baton backfills up to 50 unsynced recent plans from Forge KVS.
- **Data deletion:** Baton retains executed and rolled-back handoff plans as audit records (`[Rolled Back]` / `[Reclaimed]` upserts) rather than deleting individual source records. Removing all ingested Handoff Plans from Teamwork Graph is disconnect-only: disconnecting or uninstalling the connector automatically triggers Atlassian to delete all ingested objects for that connection, and Baton cleans up its connection registry on `DELETED` / `UNINSTALLED`.
- **Customer controls:** Site admins control activation and disconnection from Atlassian Admin → Teamwork Graph connectors. All Jira/Confluence reads and writes inside Baton execute under the active user's permissions (`api.asUser()`).

## Documentation

- [**PLAN.md**](./PLAN.md) — Full product blueprint, UX flow, directory layout, scoring formulas, and demo video outline.
- [**ROADMAP.md**](./ROADMAP.md) — Execution schedule, milestone checklists, and bonus-track gates.
- [**ARCHITECTURE.md**](./ARCHITECTURE.md) — System design, cross-product data flow, Rovo/TWG/MCP boundaries, and security/scope checklist.
- [**FORGE_MCP_SETUP.md**](./FORGE_MCP_SETUP.md) — Setup guide for the official Atlassian Forge MCP Server.
- [**AGENTS.md**](./AGENTS.md) — Coding agent instructions and architecture guardrails.
- [**LICENSE**](./LICENSE) — MIT License.

## Status

`Implemented & Verified` — All core Studio tabs, Jira/Confluence panels, Rovo Agent + Skill, 5 MCP tools, and Teamwork Graph connector are implemented and covered by Vitest unit tests and `forge lint`.
