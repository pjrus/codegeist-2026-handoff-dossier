# Architecture Reference — Instant Handoff & Continuity Dossier

> Forge architecture and release constraints for Baton.

## 1. Design Principles

- **100% Native Forge:** Runs entirely on Atlassian Forge (Node.js/TypeScript runtime + Forge UI Kit). Zero external servers, zero external databases, zero paid Forge LLM API calls.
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
    Rovo --> Actions["Reusable rovo:action / rovo:skill"]
    Actions --> Engine
    MCP --> Engine

    Engine --> Jira["Jira REST API\n(Issues, Links, Comments, Reassign)"]
    Engine --> Conf["Confluence REST API\n(Docs, Contributors, Create Dossier)"]
    Engine --> TWG["Teamwork Graph API\n(Consume Edges + Ingest Handoff Plan)"]
```

---

## 3. Forge Modules

| Module | Purpose | Bonus Track |
| :--- | :--- | :--- |
| `jira:globalPage` / `jira:projectPage` | Hosts **Handoff Studio** (Forge UI Kit) | Core Product / Design |
| `rovo:agent` | **Handoff Concierge** conversational agent | Best Agents (Rovo) |
| `rovo:action` / `rovo:skill` | Reusable `analyze-user-handoff`, `execute-ticket-handoff`, `publish-handoff-dossier` | Best Agents (Rovo) |
| `rovo:mcp` | Exposes `get_handoff_context` and `get_ticket_continuity_brief` | Best App with Atlassian MCP |
| `graph:connector` and connector task runner | Queries cross-product context and ingests executed Handoff Plans, with per-connection recovery | Best Apps with TWG |

---

## 4. Deterministic Context Signals

### A. Handoff Risk Score (0–100)
Computed per open Jira issue owned by the outgoing user:
- **Priority weight:** Highest (+30), High (+20), Medium (+10), Low (+5)
- **Schedule pressure:** Overdue or due within 7 days (+25); due within 14 days (+15)
- **Dependency risk:** Has active `blocks` or `is blocked by` links (+20)
- **Documentation risk:** Active/high-priority issue with zero linked Confluence docs (+15)
- **Cross-team visibility:** Multiple distinct commenters/watchers outside core assignee (+10)
- Clamped to `0..100` and mapped to `Critical (75+)`, `High (50–74)`, `Medium (25–49)`, `Low (<25)`.

### B. Tribal Knowledge Gap Flags
1. **Undocumented Active Ticket:** Open Jira issue in progress or high priority with no linked Confluence page.
2. **Solo-Maintained Confluence Doc:** Confluence page linked to active work (or recently edited by the outgoing user) with only 1 contributor.

### C. Smart Replacement Ranking
For each Jira issue, ranks eligible teammates by:
- Co-comment frequency on the issue (`+5` per comment)
- Co-editing history on linked Confluence pages (`+4` per edit)
- Shared collaboration on sibling issues in the same Epic/Project (`+2` per issue)
- Workload balance adjustment (penalizes candidates with high current open WIP)

---

## 5. Handoff Writes and Publication

- Studio requires a matching editable preview before applying. The Rovo action prepares a user-owned draft and links to Studio, where the coordinator confirms the assignee.
- Forge KVS stores the plan before Jira writes and records each ticket's assignment and comment progress separately. Resume verifies Jira state before replaying an uncertain write. Rollback and reclaim restore the recorded assignee only when the current assignment still belongs to the handoff.
- Confluence dossiers link directly to their permission-checked Studio plan. Rovo draft dossiers reopen the requesting user’s analysis for 30 days, using fresh Jira and Confluence permission checks. Runbooks provide a generic checklist.
- Studio pauses batch execution when the remaining Forge runtime is low. The coordinator can continue from the existing plan and per-ticket receipts in Handoff History.
- Acknowledgments and lifecycle changes share a plan lock and advance a stored Teamwork Graph revision. Acknowledging a ticket also takes its issue lock and checks the current Jira assignee and active handoff pointer. Plan and outgoing-owner index updates are atomic.
- Teamwork Graph ingestion tracks accepted revisions and pending retries by connection and plan. Native connector tasks backfill completed plans when indexed fields change and retry missed uploads. Graph stores a participant-visible plan summary and sends readers to Baton for Jira details.
- Jira remediation tasks use generic document links and counts so readers fetch source titles and ticket details under their own permissions.

## 6. Judge Testability

Provision a Jira project for the judging account, then use **Seed Sample Scenario** in Handoff Studio. Optional Confluence space access enables the cross-product demo. The release smoke test measures the time from seeding through the first usable preview on a fresh install.
