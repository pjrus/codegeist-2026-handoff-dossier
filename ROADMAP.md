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

- [x] **Jira Dashboard Gadget (`jira:dashboardGadget`) — "Team Continuity & Bus Factor"**
  - Verified the classic gadget schema via Forge MCP. Plan migration before the announced May 2027 deprecation.
  - Native gadget shows site-wide resilience, critical SPOFs, undocumented high-risk issues and active handoffs among the latest 10 visible plans. Includes a Studio link. Live-site QA pending.
- [ ] **Confluence Live Macro (`confluence:macro`) — "Baton Team Continuity Widget"**
  - Verify `confluence:macro` manifest schema via Forge MCP.
  - Build an embeddable Confluence macro for Team Home pages and Handoff Dossiers showing live Bus Factor status and active handoff coverage for non-Jira business stakeholders.
- [ ] **Proactive Forge Triggers (`scheduledTrigger` & `trigger`)**
  - **Weekly Bus Factor Digest (`scheduledTrigger`):** Periodically evaluates team continuity and updates a designated Confluence "Team Continuity Health" page (or flags newly emerged Critical SPOFs).
  - **Ad-Hoc Reassignment Detector (`avi:jira:updated:issue`):** Detects when a Critical/High-risk or undocumented issue is reassigned outside Baton and posts a lightweight continuity checklist nudge.

**Exit Gate:** Teams see live continuity health directly on Jira Dashboards and Confluence Team Hubs, and Baton proactively catches ad-hoc handoffs and emerging SPOFs.

---

## Final Phase: Polish, QA, Marketplace & Submission

- [x] **Project risk settings**
  - Select a project in Studio and open Project risk settings. Jira project admins can save urgency days (default 7, reduced points through twice the window) and a projected WIP warning threshold (default 6) in Forge KVS. Site-wide previews use the default WIP warning and each issue’s project urgency window.
- [ ] **Docs & Repo Hygiene:**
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
