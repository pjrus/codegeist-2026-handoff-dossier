# Codegeist 2026 Implementation Plan: Instant Handoff & Continuity Dossier

> **Category:** Apps for Business Teams (bridging Software & Business teams)  
> **Deadline:** 23 Dec 2026 @ 7:00am GMT+11  
> **Builder & Budget:** Solo, 20–35 hours over 13 days  
> **Architecture:** 100% Native Atlassian Forge (TypeScript + Forge UI Kit + Rovo, zero external servers, zero paid Forge LLMs)  
> **Products:** Jira + Confluence + Rovo + Teamwork Graph

---

## 1. Bonus Prize Stack (4 × $1,500)

1. **Best Agents — Rovo / Assignable Agents:** Action-capable `rovo:agent` ("Handoff Concierge") backed by reusable `rovo:action` / `rovo:skill` modules that analyze handoffs, post tailored context briefs on reassigned Jira issues, and publish the Confluence Dossier.
2. **Best Apps with Teamwork Graph Integration:** **Consume** cross-product relationships (Jira issues, Confluence pages, collaborators) **and ingest** each executed Handoff Plan back into Teamwork Graph as a searchable organizational entity.
3. **Best App with Atlassian MCP:** Expose 2 lightweight Forge MCP tools (`get_handoff_context` and `get_ticket_continuity_brief`) reusing the exact same backend context engine.
4. **Best Marketplace Published App:** Submit to the Atlassian Marketplace review queue by **Day 10–11** to obtain the Marketplace review ticket link before the deadline.

---

## 2. Pre-Coding Setup Checklist

Before writing code, complete these setup steps:

- [ ] **Node.js 24.x** installed (`node -v`)
- [ ] **Forge CLI** installed and authenticated:
  ```bash
  npm install -g @forge/cli
  forge login
  ```
- [ ] **Atlassian Developer Site** ready with **Jira**, **Confluence**, and **Rovo** enabled
- [ ] **Official Atlassian Forge MCP Server** configured in your AI coding client so the agent always uses up-to-date Forge manifest schemas, UI Kit components, scopes, and Rovo/MCP module specs:
  - **Endpoint:** `https://mcp.atlassian.com/v1/forge/mcp` (HTTP transport, no login required for Forge docs)
  - **JSON config:**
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
  - *(Or via `mcp-remote` proxy if your client requires stdio: `npx -y mcp-remote https://mcp.atlassian.com/v1/forge/mcp`)*

---

## 3. Product Design & Core User Flow

### Hero Scenario
A **Manager / Team Lead** initiates a handoff when a team member goes on planned leave, unplanned absence, or transitions roles (the outgoing employee can also run the same flow self-service).

### Step-by-Step UX (Preview-then-Apply)
1. **Open Handoff Studio (Jira Global / Project Page):**
   - Manager selects the **outgoing user** (and target Jira project / Confluence space).
   - On a fresh judge test site with a provisioned Jira project, **Seed Sample Scenario** creates up to eight Jira issues and, with an accessible Confluence space, up to four sample pages. The fresh-site smoke test targets a usable preview within 30 seconds.
2. **Inspect Deterministic Context & Risk Analysis:**
   - **Summary Banner:** Total open commitments, High-Risk count, Tribal Knowledge Gaps, and Solo-Maintained Docs.
   - **Ticket Handoff Table:** Lists each open Jira issue with:
     - **Handoff Risk Score (0–100 + Lozenge):** Computed deterministically from priority, due date proximity, blocker/blocking links, and cross-team dependencies.
     - **Tribal Knowledge Gap Flag:** Highlights active tickets with zero linked Confluence specs, and Confluence pages where the outgoing user is the sole author/recent editor.
     - **Smart Replacement Dropdown:** Pre-selected with the #1 recommended backup owner ranked by actual co-commenting, co-editing, and Teamwork Graph collaboration history—editable by the manager before applying.
3. **1-Click Execute Handoff:**
   - Batch-reassigns selected Jira issues to the confirmed backup owners.
   - Posts a structured **Continuity Brief** on each reassigned ticket with the leave window, risk signals, and a reminder to check linked documentation in Jira.
   - Publishes a **Confluence Handoff Dossier** in the chosen space with a link to the plan in Baton. Jira issue permissions determine which ticket details each reader can see.
   - Ingests the executed **Handoff Plan** into **Teamwork Graph**.
4. **Rovo Agent & MCP Follow-Up:**
   - Incoming teammates open **Rovo Handoff Concierge** and ask: *"What am I inheriting from Alex and what needs attention first?"* or *"Prep a handoff for Alex to Maya."*
   - External AI clients/IDEs can invoke the Forge MCP tools to pull live handoff or ticket continuity context.

---

## 4. Architecture & Planned Directory Structure

```text
handoff-dossier-forge/
├── manifest.yml                  # Forge modules, scopes, Rovo agent/actions, MCP server, TWG config
├── package.json
├── tsconfig.json
└── src/
    ├── index.ts                  # Resolver & module entrypoints
    ├── engine/
    │   ├── jiraClient.ts         # Fetch user's open issues, comments, links, project members; batch reassign & comment
    │   ├── confluenceClient.ts   # Fetch linked/authored pages, contributors; create Handoff Dossier page
    │   ├── twgClient.ts          # Query Teamwork Graph relationships + ingest Handoff Plan entities
    │   ├── scoring.ts            # Deterministic Risk Score, Tribal Knowledge Gaps, Smart Replacement Ranking
    │   └── handoffService.ts     # Orchestrates Preview & Execute Handoff (shared by UI, Rovo, and MCP)
    ├── rovo/
    │   ├── agentPrompts.ts       # Handoff Concierge system instructions & conversation starters
    │   └── actions.ts            # Reusable rovo:action / rovo:skill handlers wrapping handoffService
    ├── mcp/
    │   └── server.ts             # Forge MCP server exposing get_handoff_context & get_ticket_continuity_brief
    ├── seeder/
    │   └── sampleScenario.ts     # 1-click judge demo data generator (Jira issues + Confluence docs + links)
    └── frontend/
        ├── App.tsx               # Forge UI Kit Handoff Studio main layout
        ├── RiskSummary.tsx       # KPI cards & risk breakdown
        ├── TicketTable.tsx       # Interactive Preview-then-Apply table with assignee dropdowns
        ├── DocGapsPanel.tsx      # Solo-maintained Confluence docs & unlinked ticket warnings
        └── ExecutionResult.tsx   # Confirmation view with direct link to published Confluence Dossier
```

### Key Deterministic Scoring Formulas (`src/engine/scoring.ts`)
- **Handoff Risk Score (0–100):**
  - Base from Jira priority (Highest: +30, High: +20, Medium: +10, Low: +5)
  - Due date within 7 days or overdue: +25 (within 14 days: +15)
  - Has "blocks" / "is blocked by" links: +20
  - Missing linked Confluence doc on an In-Progress/High-priority ticket: +15
  - Multiple external commenters / cross-team watchers: +10 (capped at 100)
- **Smart Replacement Ranking:**
  - Score each candidate teammate per ticket using weighted signals: co-commented on the ticket (+5/comment), edited linked Confluence pages (+4/edit), collaborated on other tickets in the same Epic/Project (+2), minus current active WIP load penalty.

---

## 5. 13-Day Solo Execution Schedule (~28 Hours)

| Days | Focus | Deliverables | Est. Hours |
| :--- | :--- | :--- | :--- |
| **Days 1–2** | **Setup & Seeder** | `forge create`, configure `manifest.yml` scopes (Jira + Confluence + TWG + Rovo), deploy skeleton to dev site, build 1-click Sample Scenario seeder | 4–5 hrs |
| **Days 3–5** | **Core Context Engine** | Build `jiraClient`, `confluenceClient`, `twgClient` (consume), and deterministic `scoring.ts` (Risk Score, Doc Gaps, Replacement Ranking) | 7–8 hrs |
| **Days 6–7** | **UI Kit Handoff Studio** | Build Preview-then-Apply UI Kit dashboard (`App.tsx`, `RiskSummary`, `TicketTable`, `DocGapsPanel`) + Execute Handoff flow + Confluence Dossier auto-publisher | 6–7 hrs |
| **Days 8–9** | **Rovo + TWG Ingest + MCP** | Wire `rovo:agent` + reusable `rovo:action`/`rovo:skill` modules, add TWG Handoff Plan ingestion, expose 2 Forge MCP tools reusing `handoffService` | 5–6 hrs |
| **Day 10** | **End-to-End QA & Polish** | Test fresh-site install flow with Sample Seeder, refine empty/error states, verify all 4 bonus tracks end-to-end | 2–3 hrs |
| **Day 11** | **Marketplace & Sharing** | Generate Judge Installation Link (`forge deploy -e production`, enable sharing), submit app to **Atlassian Marketplace** review queue and save ticket URL | 2 hrs |
| **Days 12–13** | **Demo Video & Devpost** | Record & edit crisp **3–4 min public YouTube demo**, write Devpost submission detailing architecture & bonus tracks, submit early | 2–3 hrs |

---

## 6. Demo Video Outline (< 4 Minutes)

1. **0:00–0:30 — The Problem:** A key lead goes on sudden leave; work stalls across Jira and Confluence because tribal knowledge and dependencies are scattered.
2. **0:30–1:45 — Handoff Studio Live Walkthrough:** Open Handoff Studio in Jira → select outgoing user → show deterministic Risk Scores, Tribal Knowledge Gaps, and Smart Replacement Rankings → tweak one assignee → click **Execute Handoff**.
3. **1:45–2:30 — Cross-Product Impact:** Show reassigned Jira tickets with auto-posted continuity briefs + open the auto-generated **Confluence Handoff Dossier** page + highlight Teamwork Graph integration.
4. **2:30–3:20 — Rovo Agent & MCP Bonus Showcase:** Ask **Rovo Handoff Concierge** *"What am I inheriting from Alex?"* and trigger a Rovo action; briefly show the **Forge MCP** tool returning live continuity context.
5. **3:20–3:50 — Wrap-Up:** Recap 100% native Forge architecture, Business Teams impact, and Marketplace submission.
