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
2. Provides a **Preview-then-Apply** workflow with workload auto-balancing, backup overload guardrails, active-leave / holiday overlap exclusions, and editable assignee dropdowns before executing in one click.
3. Batch-reassigns Jira issues, posts tailored continuity briefs as issue comments, publishes a **Confluence Handoff Dossier** landing page, embeds live permission-checked continuity and pinned handoff dossiers via a **Confluence Macro** and **Jira Dashboard Gadget**, tracks acknowledgments, reclaims, and rollbacks in Forge KVS, and ingests executed Handoff Plans into **Teamwork Graph**.
4. Powers an action-capable **Rovo Agent ("Baton Handoff Concierge")** with a `rovo:skill` playbook and **Forge MCP tools** (including `get_handoff_context` and `get_ticket_continuity_brief`, with aliases for existing callers) reusing the same backend engine.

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
- **Best App with Atlassian MCP:** Exposes `get_handoff_context`, `get_ticket_continuity_brief`, handoff history, Welcome Back, and Bus Factor via `rovo:mcp`. The two hyphenated analysis and ticket brief tool names remain available for existing callers.
- **Best Marketplace Published App:** Least-privilege `manifest.yml` scopes, bundled branding assets, and 1-click sample scenario seeder for blank evaluation sites.

## Local Development, Verification & Deployment

### Prerequisites
1. **Node.js 24.x** and **Forge CLI** (`npm install -g @forge/cli && forge login`).
2. **Atlassian Developer Site** with Jira (required), Confluence (optional), and Rovo enabled.
3. **Official Atlassian Forge MCP Server** — see [**FORGE_MCP_SETUP.md**](./FORGE_MCP_SETUP.md).

### Commands
```bash
npm ci                # Install dependencies from the lockfile
npm run typecheck     # Strict TypeScript check (src + tests)
npm test              # Run Vitest unit test suite
npm run lint          # Run forge lint against manifest.yml and handlers
forge deploy          # Deploy app to Forge environment
forge install         # Install on Jira (and optionally Confluence)
```

## Judge setup and handoff recovery

- Install Baton in Jira and make a blank Jira project available to the judging account. The account needs permission to create and assign issues and post comments. For the cross-product demo, install Baton in Confluence and provide a space where the account can create pages.
- In Jira, open Apps → Baton Handoff Studio and choose **Seed Sample Scenario**. If Jira has zero visible projects, Studio links to Jira projects and can refresh the list after setup.
- If Forge deployment reports `MAJOR_VERSION_RULE`, review the scope changes before approving a new major version. Deploy with `forge deploy --environment <environment> --approve MAJOR_VERSION_RULE` once approved. Compare `forge deploy list` with `forge install list` and upgrade the test installation to the intended major version before live validation.
- To expose Baton’s MCP tools externally, a site or org admin opens **Apps → Sites → your site → Connected apps → Baton**, then enables the tools they want to expose. Connect an MCP client to `https://mcp.atlassian.com/forge/<appId>`, using the UUID from the deployed app’s manifest. Complete OAuth and verify that `get_handoff_context` and `get_ticket_continuity_brief` are available. Use the judge app’s ID when testing its separate install. [Atlassian MCP setup](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/#connect-tools-to-third-party-ai-clients-preview)
- Jira assignments and continuity comments are tracked per ticket. To continue after an interrupted run, the coordinator selects **Resume handoff** in **Handoff History**. Rollback and reclaim check the current Jira assignee and restore the originally recorded value. For older plans without that value, use Jira issue history to restore it manually.
- New handoffs follow Jira issues across project moves by ID. Older plans rely on the saved key. If Welcome Back flags an older nested handoff, verify the previous owner in Jira history, restore the issue there and refresh Welcome Back. Baton can record that return if it has the original owner and a matching reversal.
- If an assignment appears as unverified, check Jira history before continuing. Baton skips the ownership claim and comment when it cannot prove Jira accepted its request. If the assignment succeeded, finish the brief manually.
- Retrying a backup document review with the same project, page and reviewer reuses the open task. If the response was lost, search for the displayed request label. Retry after exactly one matching task is visible. Check its permissions and labels if it remains missing.
- If Baton cannot confirm mitigation task creation, search Jira for the request label shown in Studio. Retry from Studio once the matching issue is visible. If a project admin verifies that Jira never created the task, they can create the mitigation task in Jira with that request label, then retry in Studio so Baton can record the issue.
- Jira issue access limits which ticket details appear in History and Welcome Back. If Jira cannot confirm a ticket during reclaim, Baton leaves the plan open for review.
- Confluence dossiers and generated runbooks are safe to publish to the selected space because they provide a link or checklist and keep Jira content in the source product. The Rovo handoff action returns a link to the editable Studio preview.
- The Marketplace manifest enables paid licensing. For the judge installation link, register a separate Forge app from a copy of this checkout, remove the `app.licensing` block in that copy, and enable sharing for that app. Test the Marketplace build with active and inactive test licenses before submitting.

## Teamwork Graph Connector Documentation (`baton-handoff-connector`)

- **Data scope:** Ingests executed Baton Handoff Plan summaries as `atlassian:document` objects with the plan ID, outgoing owner, status, timestamps, acknowledgment count, and Confluence dossier link. Participants open Baton to read Jira details using their existing access.
- **Permissions handling:** `replicatesPermissions: true`. Every ingested Handoff Plan uses native Atlassian participant-only ACLs (`{ type: 'USER', atlassianAccountId }`) restricted strictly to the outgoing owner, handoff executor, and incoming backup owners of successfully reassigned tickets—never workspace-wide `EVERYONE`.
- **Sync behavior:** `syncFidelity: upsert`, `supportsIncrementalSync: true`. Each connection backfills history in bounded tasks on first sync and after a change to the indexed fields. Its five-minute task processes changed plans and due retries. New handoffs, acknowledgments, reclaims, and rollbacks still attempt immediate ingestion. The connector reports upload failures and retries rejected objects with backoff.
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

The core Studio tabs, Jira and Confluence panels, Rovo agent and skill, MCP tools, and Teamwork Graph connector are implemented. The local checks cover code and manifest validation. Use an up-to-date test installation for the live release checks in [ROADMAP.md](./ROADMAP.md#final-phase-polish-qa-marketplace--submission).
