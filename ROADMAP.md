# Execution Roadmap — Baton (Instant Handoff & Continuity Dossier)

**Category:** Codegeist 2026 — Apps for Business Teams  
**Architecture:** 100% Native Atlassian Forge (Node.js 24 / TypeScript + Forge UI Kit + Rovo + Teamwork Graph)  
**Hard Deadline:** 23 Dec 2026 @ 7:00am GMT+11  
**Marketplace Submission Target:** 21 Dec 2026

---

## Completed Foundation (Already Built)

- [x] **Core Forge App & Multi-Surface UI Kit:**
  - `jira:globalPage` & `jira:projectPage` (**Baton — Handoff Studio**)
  - `jira:issuePanel` (**Baton Continuity Card**)
  - `confluence:globalPage` (**Baton — Handoff Studio**)
  - `confluence:contentBylineItem` (**Baton Continuity** page bus-factor inspector & backup reviewer assignment)
- [x] **Deterministic Context Engine (`src/engine/`):**
  - Jira & Confluence API clients + Teamwork Graph read integration (`atlassianUserAssignedJiraWorkItems`, `atlassianUserInTeams`, `atlassianTeamMembers`)
  - Deterministic **Handoff Risk Score (0–100)**, **Tribal Knowledge Gap Flags**, and **Smart Replacement Ranking** (`scoring.ts`)
  - Shared `handoffService.ts` orchestrator + Forge Storage `historyStore.ts`
  - Unit tests (`tests/scoring.test.ts`, `tests/handoffService.test.ts`)
- [x] **Studio Workflows & Judge Testability:**
  - Preview-then-Apply Handoff Studio with batch reassignment, continuity brief comments, and Confluence Handoff Dossier auto-publishing
  - **Tribal Gaps Remediation Tab** (draft & link runbook, bulk draft runbooks, link existing doc, nudge owner, assign backup doc review)
  - **Team Bus Factor Radar** (proactive Walk-Away Risk, Critical SPOF detection, Member Continuity drilldown, Continuity Gap mitigation tasks)
  - **Handoff History & Welcome Back Catch-Up Diff** with 1-click **Reclaim Tickets**
  - 1-click **Seed Sample Handoff Scenario** utility for blank judge sites
- [x] **Rovo & Atlassian MCP Bonus Tracks:**
  - `rovo:agent` (**Baton Handoff Concierge**) + `rovo:skill` (`work-handoff-continuity`) + 7 `action` modules
  - `rovo:mcp` (**Baton Continuity MCP**) exposing five read tools and two compatibility aliases

---

## Next Phase 1: Low–Mid Effort High-Impact UX & Trust Features

Focus: Maximize manager confidence, close the outgoing ↔ incoming teammate loop, and add visual "demo wow" moments in Handoff Studio.

- [x] **Live "Backup Overload" Guardrail + 1-Click Auto-Balance**
  - Dynamically recalculate each backup owner's projected open WIP in `App.tsx` as the manager edits replacement dropdowns.
  - Display an inline overload warning badge if assigning multiple high-risk tickets to one teammate would create a new Critical SPOF.
  - Add a 1-click **Auto-Balance Workload** button that greedily distributes selected tickets across qualified backups to minimize peak WIP while preserving familiarity.
- [x] **Incoming Owner "Acknowledge Handoff" Sign-Off Loop**
  - Add an **Acknowledge Handoff** action inside `IssueContinuityPanel.tsx` for tickets handed off via Baton.
  - Persist per-ticket acknowledgment state (`Pending` → `Accepted` + timestamp + user) in `historyStore.ts`.
  - Show an acknowledgment progress indicator (e.g., `3/5 acknowledged`) in the Handoff History tab so managers can spot unacknowledged blockers.
- [x] **Leave Dates + "Returning Soon" Banner**
  - Add optional **Leave Start** and **Return Date** inputs in Handoff Studio. The dates appear in Jira continuity comments and participant views in Baton. The Confluence dossier links back to Baton.
  - Surface an **Active Handoffs / Returning Soon** banner at the top of Handoff Studio with a 1-click jump to **Welcome Back Catch-Up** & **Reclaim Tickets**.
- [x] **1-Click Rollback / Undo Handoff**
  - Add a **Rollback Reassignments** action on executed plans in Handoff History to restore the recorded Jira assignees after checking for newer assignments (with confirmation modal) if leave is cancelled or run accidentally.
- [x] **Active-Leave & Holiday Overlap Guardrail**
  - Automatically detect teammates currently out on caller-visible active Baton handoffs across Studio, Rovo, and MCP, soft-excluding them from default recommendations and Auto-Balance while keeping them manually selectable with an `[On leave]` badge.
  - Add an instant client-side **"Exclude unavailable / also-out teammates"** multi-select in Handoff Studio to handle holiday overlaps with zero network latency.

**Exit Gate:** Managers can auto-balance handoffs without overloading a single backup, track incoming teammate acknowledgments, schedule return dates, and safely roll back a handoff in one click.

---

## Next Phase 2: Close Bonus Track Gap — Teamwork Graph Ingestion

Focus: Complete the **consume + ingest** requirement for the **Best Apps with Teamwork Graph Integration** bonus track.

- [x] **Verify Supported Forge TWG Ingestion Path**
  - Query the official Atlassian Forge MCP Server (`https://mcp.atlassian.com/v1/forge/mcp`) to confirm current `graph:connector` / Teamwork Graph object ingestion syntax, scopes, and tenant requirements.
- [x] **Ingest Executed Handoff Plans into Teamwork Graph (`twgClient.ts`)**
  - Index each executed Handoff Plan as a participant-only summary with the outgoing owner, status, timestamps, acknowledgment count, and Confluence Dossier link.
  - Retry missed uploads with per-connection tracking and cursor-based backfill in the native connector task runner.
- [ ] **Verify End-to-End TWG Visibility**
  - Confirm ingested Handoff Plans appear in Rovo Search / Teamwork Graph queries alongside the existing TWG read signals (after deploying, upgrading scopes, and clicking **Connect** in Atlassian Admin).

**Exit Gate:** Baton both consumes cross-product Teamwork Graph relationships and ingests executed Handoff Plans back into Teamwork Graph, with clean fallback handling.

---

## Next Phase 3: New Native Surfaces & Proactive Triggers

Focus: Extend Baton from an on-demand studio into an always-visible, proactive Business Teams continuity layer across Jira and Confluence.

- [x] **Jira Dashboard Widget (`dashboards:widget`) — "Team Continuity & Bus Factor"**
  - Replaced deprecated classic `jira:dashboardGadget` (May 2027 deprecation) with the GA `dashboards:widget` module using `resource:assets;logo.png`, zero-config (no `edit`), and the existing `baton-team-continuity` key.
  - Native widget shares the polished UI Kit Continuity Card showing site-wide resilience, critical SPOFs, undocumented high-risk issues, and active handoffs among the latest 10 visible plans. Includes a Studio link. Live-site QA pending on a new Jira dashboard (enroll in Developer Canary if dual-create is not enabled on the test site).
- [x] **Confluence Live Macro (`macro`) — "Baton — Team Continuity & Handoff Dossier"**
  - Verified the `macro` manifest schema with `config: true`, `render: native`, dedicated `macro-view` resource (`ForgeReconciler.addConfig`), and `forge lint`.
  - Dual-purpose embeddable Confluence macro: defaults to live Team Continuity & Active Handoffs (with optional Jira `projectKey` filter) and supports pinning a specific `planId` to render a live, permission-checked Handoff Dossier card inside Confluence using `api.asUser()`.
- [ ] **Proactive Forge Triggers (`scheduledTrigger` & `trigger`) — Deferred Post-Codegeist**
  - Explicitly cut for the Codegeist 2026 submission freeze to keep scopes minimal, avoid unsolicited Jira comment noise during Marketplace review, and focus remaining time on live QA, Marketplace submission, and demo video.

**Exit Gate:** Teams see live continuity health directly on Jira Dashboards and Confluence Team Hubs, and Baton proactively catches ad-hoc handoffs and emerging SPOFs.

---

## Final Phase: Polish, QA, Marketplace & Submission

- [x] **Project risk settings**
  - Select a project in Studio and open Project risk settings. Jira project admins can save urgency days (default 7, reduced points through twice the window) and a projected WIP warning threshold (default 6) in Forge KVS. Site-wide previews use the default WIP warning and each issue’s project urgency window.
- [x] **Docs & Repo Hygiene:**
  - Sync `PLAN.md`, `ARCHITECTURE.md`, and `README.md` with all implemented modules, surfaces, and bonus tracks.
  - Verify least-privilege scopes in `manifest.yml` and clean error/empty states across all surfaces.
- [ ] **Production Deploy & Fresh-Site QA (Target: 20 Dec 2026):**
  - Run `forge deploy -e production`, install on a fresh Atlassian test site with a provisioned Jira project, and time **Seed Sample Scenario** through the first usable preview.
  - Verify all 4 bonus tracks end-to-end (Rovo Agent/Skill, TWG consume + ingest, Forge MCP, Marketplace readiness).
- [ ] **Marketplace Submission & Judge Install Link (Target: 21 Dec 2026):**
  - Generate the **Judge Installation Link** from a separately registered unlicensed build. Verify active and inactive licensing for the Marketplace build.
  - Prepare app icon, screenshots, and Marketplace listing copy; submit to the Atlassian Marketplace review queue and record the review ticket URL.
- [ ] **Demo Video & Devpost Submission (Target: 22 Dec 2026, before 23 Dec @ 7:00am GMT+11):**
  - Record & publish a crisp **3–4 minute** public YouTube walkthrough covering Handoff Studio (Auto-Balance + Acknowledge + Confluence Dossier), Bus Factor Radar + Dashboard Gadget/Macro, Rovo Concierge + Teamwork Graph + Forge MCP, and Welcome Back Reclaim.
  - Submit on Devpost with category, bonus tracks, install link, judge instructions, and Marketplace review ticket URL.
