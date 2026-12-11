# Baton architecture

Baton helps Jira teams plan work handoffs, transfer issues, and restore ownership when teammates return. Jira is required. Confluence adds document context, dossiers, and runbooks when installed and accessible.

## 1. Design Principles

- **100% Native Forge:** The manifest selects Node.js 24. Strict TypeScript, Forge UI Kit, and Forge KVS provide the runtime, interface, and persistence. Rovo handles conversational synthesis without paid Forge LLM calls.
- **Deterministic Intelligence First, AI Second:** Risk scores, tribal knowledge gap flags, and replacement rankings are computed deterministically from real Jira, Confluence, and Teamwork Graph data. Rovo synthesizes human-readable briefs and executes actions on top of those verified signals.
- **Single Shared Backend Engine:** The Jira UI Kit dashboard, Rovo Agent actions, and Forge MCP tools all call the same `handoffService` core to guarantee consistent results and minimize solo maintenance overhead.

---

## 2. System Flow

```mermaid
flowchart LR
    Manager["Manager / Team Lead"] --> UI["Jira Handoff Studio\n(Forge UI Kit)"]
    Teammate["Incoming Teammate"] --> Rovo["Rovo Agent\n(Handoff Concierge)"]
    IDE["External AI Client / IDE"] --> MCP["Forge MCP Server\n(Read tools)"]

    UI --> Engine["Shared Handoff Engine\n(handoffService + scoring)"]
    Rovo --> Actions["Reusable action modules and rovo:skill"]
    Actions --> Engine
    MCP --> Engine

    Engine --> Jira["Jira REST API\n(Issues, Links, Comments, Reassign)"]
    Engine --> Conf["Confluence REST API\n(Docs, Contributors, Create Dossier)"]
    Engine --> TWG["Teamwork Graph API\n(Collaboration context)"]
    Engine --> KVS["Forge KVS\n(Plans, receipts, indexes, drafts)"]
    Connector["Graph connector\n(Connection lifecycle and task runner)"] --> KVS
    Connector --> TWG
```

---

## 3. Forge Modules

| Module | Purpose | Bonus Track |
| :--- | :--- | :--- |
| `jira:globalPage` / `jira:projectPage` | Hosts **Handoff Studio** (Forge UI Kit) | Core Product / Design |
| `jira:issuePanel` | Shows the issue continuity card and handoff acknowledgment | Core Product / Design |
| `confluence:globalPage` / `confluence:contentBylineItem` | Opens Studio from Confluence and shows document continuity information | Core Product / Design |
| `rovo:agent` | **Handoff Concierge** conversational agent | Best Agents (Rovo) |
| `action` / `rovo:skill` | Reusable analysis, ticket brief, history, Welcome Back, Bus Factor, preview, and publishing actions | Best Agents (Rovo) |
| `rovo:mcp` | Exposes `get_handoff_context` and `get_ticket_continuity_brief` | Best App with Atlassian MCP |
| `graph:connector` and connector task runner | Queries cross-product context and ingests executed Handoff Plans, with per-connection recovery | Best Apps with TWG |

UI Kit enters through [the frontend entry point](src/frontend/index.tsx) and invokes the [Forge resolver](src/index.ts). [Rovo actions](src/rovo/actions.ts) and their MCP aliases call the same [handoff service](src/engine/handoffService.ts). The resolver and actions share Jira and Confluence clients, deterministic scoring, and the lifecycle service. The connector runs in its own Forge handlers.

The handoff, Jira, scoring, and Teamwork Graph entry modules keep their public imports and delegate to focused modules under `src/engine`. Studio and its issue and knowledge-gap views keep Forge UI Kit rendering in view components and colocate request state with its workflow.

---

## 4. Deterministic Context Signals

### A. Handoff Risk Score (0–100)
Computed per open Jira issue owned by the outgoing user. A closed issue opened directly in a continuity card receives zero handoff risk and is ineligible for handoff until reopened.
- **Priority weight:** Highest (+30), High (+20), Medium (+10), Low (+5)
- **Schedule pressure:** Overdue or due within 7 days (+25); due within 14 days (+15)
- **Dependency risk:** Has a blocker dependency link (+20)
- **Documentation risk:** Active/high-priority issue with zero linked Confluence docs (+15)
- **Stakeholder visibility:** At least two distinct commenters or three watchers (+10)
- Clamped to `0..100` and mapped to `Critical (75+)`, `High (50–74)`, `Medium (25–49)`, `Low (<25)`.

### B. Tribal Knowledge Gap Flags
1. **Undocumented Active Ticket:** Open Jira issue in progress or high priority with no linked Confluence page.
2. **Solo-Maintained Confluence Doc:** Confluence page linked to active work (or recently edited by the outgoing user) with only 1 contributor.

### C. Smart Replacement Ranking
For each Jira issue, ranks eligible teammates by:
- Co-comment frequency on the issue (`+5` per comment)
- Contributions to linked Confluence pages (`+4` per page)
- Participation as reporter or commenter on other sampled issues in the same project (`+2` per issue)
- Teamwork Graph collaboration (`+3` per unit of edge weight, capped at 12 points)
- Open work adjustment (subtracts one point for every two open issues, capped at 10 points, when workload data is available)

The [scoring module](src/engine/scoring.ts) also computes walk-away risk and projected backup workload for the Bus Factor and preview views. If document checks fail, Baton can omit the corresponding gap signal. If Graph context is partial, Jira and Confluence evidence still feeds the same ranking.

---

## 5. Handoff Writes and Publication

- Studio requires a matching editable preview before applying. The Rovo action prepares a user-owned draft and links to Studio, where the coordinator confirms the assignee.
- Forge KVS stores the plan before Jira writes and records each ticket's assignment and comment progress separately. Resume verifies Jira state before replaying an uncertain write. Welcome Back previews tickets the active plan can restore and submits only those keys. Rollback and reclaim recheck the live Jira assignee and active handoff before writing.
- Confluence dossiers link directly to their permission-checked Studio plan. Rovo draft dossiers reopen the requesting user’s analysis for 30 days, using fresh Jira and Confluence permission checks. Runbooks provide a generic checklist.
- Studio pauses batch execution, rollback, and reclaim before starting further Jira work when the remaining Forge runtime is low. The coordinator can continue from saved progress in Handoff History. The Resume response carries progress and publication errors. The History resolver checks Jira access before showing ticket details.
- Acknowledgments and lifecycle changes share a plan lock and advance a stored Teamwork Graph revision. Acknowledging a ticket also takes its issue lock and checks the current Jira assignee and active handoff pointer. Plan and outgoing-owner index updates are atomic.
- Teamwork Graph ingestion tracks accepted revisions and pending retries by connection and plan. A lock protects each receipt when Studio and the connector upload concurrently. Each connection reuses a single recurring task ID. The sync jobs read active connections directly from KVS before distributing changes, so new connections are visible as soon as registration finishes. Completed scans retain their own completion markers for redeliveries. Native connector tasks backfill completed plans when indexed fields change and retry missed uploads. The connector orders recent changes and due retries by time so sustained updates do not keep pushing ready retries back. Graph stores a participant-visible summary and links to the Confluence dossier or directly to the permission-checked Studio plan.
- Jira remediation tasks use generic document links and counts so readers fetch source titles and ticket details under their own permissions.

## 6. Data ownership and recovery

| Data | System of record | How Baton uses it |
| --- | --- | --- |
| Issue status, assignee, comments, and links | Jira | Reads current state for previews and rechecks ownership before applying or restoring an assignment. |
| Pages and contributor context | Confluence | Enriches previews when accessible. Publishes dossiers and runbooks in a space the caller can write to. |
| Plans, progress, acknowledgments, and drafts | Forge KVS | Records plan state and per-ticket receipts, indexes active plans, and stores caller-owned drafts. |
| Graph summaries | Teamwork Graph | Indexes executed plans for their participants. Summaries are derived from KVS and can be rebuilt by the connector. |

Jira writes and KVS updates are separate operations. A handoff records its intent before writing to Jira, then records assignment and comment progress as each step resolves. A retry uses that progress and current Jira state to decide which steps are still safe to perform. Comment recovery matches the executor, plan ID, and original handoff time. Plan and issue locks coordinate concurrent Baton calls. Apply, rollback, and reclaim read the assignee immediately before the Jira write and confirm it after. The Jira assignment endpoint is unconditional, so an external edit in the interval between the read and write can still be overwritten.

Welcome Back verifies closed and missing search results directly with Jira before completing a plan. Bus Factor serializes mitigation task creation per project and owner. It stores a request label in KVS before creating the Jira issue with that label. After creation it stores the issue ID for immediate duplicate checks. If the response or receipt is lost, retries search by the recorded label and hold further creates until Baton can confirm the original request.

Interactive execution accepts up to 40 assignments per batch. Project and user lookups, history, and recommendation queries are bounded to fit interactive Forge invocations. Confluence and Graph can contribute partial results, so scoring uses the evidence available to the caller. The connector runs separately with a longer invocation window and tracks sync progress per connection.

## 7. Judge Testability

Provision a Jira project for the judging account, then use **Seed Sample Scenario** in Handoff Studio. Optional Confluence space access enables the cross-product demo. The release smoke test measures the time from seeding through the first usable preview on a fresh install.

## 8. Permission and release boundaries

- Jira and Confluence product requests use the acting user's permissions. History reads filter issue details through Jira access checks. Forge KVS keeps plans, ticket receipts, active indexes, acknowledgments, and connector state within the installation.
- Teamwork Graph collaboration reads use caller context. The connector publishes plan summaries to the outgoing owner, executor, and successful incoming assignees through participant access controls. Baton checks current Jira access before showing source issue details.
- Run `npm ci`, `npm run typecheck`, `npm test`, and `npm run lint` before shipping. Use the [release checklist](ROADMAP.md) on an installed build to confirm product permissions, preview and recovery, the two MCP tool names, Graph ingestion, and license behavior.
