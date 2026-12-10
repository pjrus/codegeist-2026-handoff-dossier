# 13-Day Execution Roadmap — Instant Handoff & Continuity Dossier

**Target Budget:** 20–35 hours solo  
**Hard Deadline:** 23 Dec 2026 @ 7:00am GMT+11  
**Marketplace Submission Target:** Day 11 (21 Dec 2026)

---

## Phase 1: Foundation & Judge Seeder (Days 1–2 | ~4–5 hrs)

- [ ] Verify Node.js 22+, `@forge/cli`, `forge login`, and Atlassian Developer Site (Jira + Confluence + Rovo).
- [ ] Configure the official Atlassian Forge MCP Server (`https://mcp.atlassian.com/v1/forge/mcp`) for up-to-date Forge APIs.
- [ ] Scaffold native Forge TypeScript app with UI Kit (`forge create`).
- [ ] Define initial `manifest.yml` modules and least-privilege Jira + Confluence + Teamwork Graph + Rovo scopes.
- [ ] Deploy skeleton to dev environment and verify **Handoff Studio** renders inside Jira.
- [ ] Build 1-click **"Seed Sample Handoff Scenario"** utility (creates 4–5 linked Jira issues with blockers/unlinked tickets + 2–3 Confluence docs).

**Exit Gate:** A blank Atlassian dev site can be populated with a realistic multi-ticket, multi-doc handoff scenario in 30 seconds.

---

## Phase 2: Deterministic Context Engine (Days 3–5 | ~7–8 hrs)

- [ ] Implement `jiraClient`: fetch open assigned issues, priorities, due dates, issue links (blockers), comments, and project candidates.
- [ ] Implement `confluenceClient`: fetch linked/authored Confluence pages, contributor history, last-updated timestamps.
- [ ] Implement `twgClient` (read path): query Teamwork Graph for cross-product relationships and collaboration edges.
- [ ] Implement `scoring`:
  - [ ] **Handoff Risk Score (0–100)** with explainable factor breakdown.
  - [ ] **Tribal Knowledge Gap Flags** (unlinked active tickets + solo-maintained Confluence pages).
  - [ ] **Smart Replacement Ranking** per ticket based on co-commenting, co-editing, and TWG signals.
- [ ] Implement `handoffService` preview + execute orchestrator (batch reassign, post continuity brief comments, create Confluence Handoff Dossier page).

**Exit Gate:** Backend engine returns complete, deterministic handoff analysis and executes end-to-end reassignment + Confluence publishing reliably.

---

## Phase 3: Handoff Studio UI Kit Polish (Days 6–7 | ~6–7 hrs)

- [ ] Build **Handoff Studio** main view in Forge UI Kit:
  - [ ] Outgoing user & target Confluence space selector + Sample Seeder button.
  - [ ] **Risk Summary KPI Cards** (Open Commitments, High-Risk Items, Tribal Knowledge Gaps, Solo Docs).
  - [ ] **Interactive Preview-then-Apply Table** with risk lozenges, gap warnings, and editable Smart Replacement dropdowns.
  - [ ] **Doc Gaps Panel** listing solo-maintained Confluence pages needing a co-owner.
  - [ ] **Execute Handoff** action with loading state and **Execution Result** banner linking directly to the new Confluence Dossier page.
- [ ] Polish empty states, error handling, and copy so the UI feels like a finished Business Teams product.

**Exit Gate:** A manager can run the entire Preview-then-Apply handoff visually in Jira and open the auto-generated Confluence Dossier in one click.

---

## Phase 4: Rovo Agent, TWG Ingestion & Forge MCP (Days 8–9 | ~5–6 hrs)

- [ ] Add **Rovo Agent ("Handoff Concierge")** (`rovo:agent`) with clear instructions and conversation starters.
- [ ] Wire reusable `rovo:action` / `rovo:skill` modules:
  - [ ] `analyze-user-handoff`
  - [ ] `execute-ticket-handoff`
  - [ ] `publish-handoff-dossier`
- [ ] Implement `twgClient` (write path): ingest executed **Handoff Plan** entities into Teamwork Graph.
- [ ] Expose **2 Forge MCP tools** wrapping `handoffService`:
  - [ ] `get_handoff_context`
  - [ ] `get_ticket_continuity_brief`
- [ ] Verify all 3 technical bonus tracks (Rovo Agent, TWG consume + ingest, Forge MCP) work live.

**Exit Gate:** All 3 technical bonus tracks are functional and demoable.

---

## Phase 5: End-to-End QA, Marketplace & Submission (Days 10–13 | ~6–8 hrs)

### Day 10 — QA & Fresh-Site Verification (~2–3 hrs)
- [ ] Deploy to production environment (`forge deploy -e production`).
- [ ] Install on a clean test site, run the 1-click Sample Seeder, and test the full judge experience end-to-end.
- [ ] Verify zero console/runtime errors and clean permission prompts.

### Day 11 — Marketplace & Judge Install Link (~2 hrs)
- [ ] Enable Forge app sharing and generate the **Judge Installation Link**.
- [ ] Prepare app icon, screenshots, and listing metadata.
- [ ] Submit app to the **Atlassian Marketplace** review queue and record the Marketplace review ticket URL.

### Days 12–13 — Demo Video & Devpost Submission (~2–3 hrs)
- [ ] Record a crisp **3–4 minute** end-to-end demo video covering:
  - Problem statement & Business Teams framing
  - Live Handoff Studio Preview-then-Apply flow
  - Reassigned Jira tickets + auto-published Confluence Dossier
  - Rovo Handoff Concierge + Teamwork Graph + Forge MCP showcase
- [ ] Upload demo video to **YouTube (Public)**.
- [ ] Complete Devpost submission form with category, all 4 bonus tracks, installation link, judge instructions, and Marketplace review ticket link.
- [ ] Submit with buffer before **23 Dec 2026 @ 7:00am GMT+11**.
