# Architecture Reference — Instant Handoff & Continuity Dossier

> This document describes the target architecture prior to Forge code scaffolding. No application code is included yet.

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
    IDE["External AI Client / IDE"] --> MCP["Forge MCP Server\n(2 Read Tools)"]

    UI --> Engine["Shared Handoff Engine\n(handoffService + scoring)"]
    Rovo --> Actions["Reusable rovo:action / rovo:skill"]
    Actions --> Engine
    MCP --> Engine

    Engine --> Jira["Jira REST API\n(Issues, Links, Comments, Reassign)"]
    Engine --> Conf["Confluence REST API\n(Docs, Contributors, Create Dossier)"]
    Engine --> TWG["Teamwork Graph API\n(Consume Edges + Ingest Handoff Plan)"]
```

---

## 3. Planned Forge Modules

| Module | Purpose | Bonus Track |
| :--- | :--- | :--- |
| `jira:globalPage` / `jira:projectPage` | Hosts **Handoff Studio** (Forge UI Kit) | Core Product / Design |
| `rovo:agent` | **Handoff Concierge** conversational agent | Best Agents (Rovo) |
| `rovo:action` / `rovo:skill` | Reusable `analyze-user-handoff`, `execute-ticket-handoff`, `publish-handoff-dossier` | Best Agents (Rovo) |
| Forge MCP Server module | Exposes `get_handoff_context` and `get_ticket_continuity_brief` | Best App with Atlassian MCP |
| Teamwork Graph integration | Queries cross-product context & ingests executed Handoff Plans | Best Apps with TWG |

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

## 5. Judge Testability (Sample Scenario Seeder)

To ensure judges evaluating the installation link on a fresh site see the full value immediately:
- **Handoff Studio** includes an explicit **"Seed Sample Handoff Scenario"** action.
- Creates a self-contained demo dataset (4–5 linked Jira issues with blockers, approaching due dates, and missing doc links + 2–3 Confluence pages) tagged for easy identification.
- Allows a complete Preview-then-Apply → Confluence Dossier → Rovo Agent walkthrough in under 2 minutes.
