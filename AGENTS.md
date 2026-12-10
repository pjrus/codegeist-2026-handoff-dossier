# AGENTS.md — Coding Agent Instructions

This repository is the **Codegeist 2026** submission: **Instant Handoff & Continuity Dossier** (*Apps for Business Teams*).  
Every AI coding agent working in this repo must follow these rules.

---

## 1. Non-Negotiable Architecture Constraints

1. **100% Native Atlassian Forge:** All code runs on Atlassian Forge (Node.js 22+ / TypeScript runtime + **Forge UI Kit**).
   - **No external servers or databases** (no Forge Remote, no external hosting).
   - **No paid Forge LLM API calls** (Codegeist provides no Forge LLM credits; use **Rovo** for AI synthesis and actions).
2. **Product Footprint:** **Jira + Confluence + Rovo + Teamwork Graph** only. Do **not** add Bitbucket or Jira Service Management scopes/modules unless explicitly requested.
3. **Deterministic Intelligence First:** Always compute the three core signals deterministically in TypeScript (`src/engine/scoring.ts`) before Rovo summarizes:
   - **Handoff Risk Score (0–100)**
   - **Tribal Knowledge Gap Flags** (unlinked active tickets + solo-maintained Confluence pages)
   - **Smart Replacement Ranking** (co-commenting, co-editing, TWG collaboration history, WIP balance)
4. **Single Shared Backend Engine:** The Jira UI Kit dashboard, Rovo Agent actions (`rovo:action` / `rovo:skill`), and Forge MCP server tools **must** all call the same `src/engine/handoffService.ts` logic—never duplicate business logic across surfaces.
5. **Preview-then-Apply UX:** Never auto-reassign Jira issues without showing the Manager/Team Lead a preview table with editable assignee dropdowns first.
6. **Judge Testability:** Maintain the 1-click **"Seed Sample Handoff Scenario"** utility so judges evaluating the app on a blank Atlassian site can test the full workflow in under 30 seconds.

---

## 2. Four Bonus Prize Tracks to Preserve

Every feature change must keep all four Codegeist 2026 bonus tracks intact:
1. **Rovo / Assignable Agents:** `rovo:agent` ("Handoff Concierge") + reusable `rovo:action` / `rovo:skill` modules.
2. **Teamwork Graph:** Both **consume** cross-product relationships AND **ingest** executed Handoff Plans as graph entities.
3. **Atlassian MCP Server:** Expose `get_handoff_context` and `get_ticket_continuity_brief` via a Forge MCP server module.
4. **Marketplace Readiness:** Keep `manifest.yml` scopes least-privilege, UI copy clean, and error/empty states handled for Marketplace review by **Day 11 (21 Dec 2026)**.

---

## 3. Always Use the Atlassian Forge MCP Server

Before writing or modifying `manifest.yml`, Forge UI Kit components, Rovo modules, Teamwork Graph APIs, or Forge MCP server definitions:
- Query the official **Atlassian Forge MCP Server** (`https://mcp.atlassian.com/v1/forge/mcp` — setup in [FORGE_MCP_SETUP.md](./FORGE_MCP_SETUP.md)) to verify exact current syntax, scopes, and module schemas.
- Do **not** guess deprecated Forge v1 / legacy UI Kit APIs from memory.

---

## 4. Coding & Repository Conventions

- **Language:** Strict TypeScript (`strict: true`). Prefer small, pure, testable functions in `src/engine/`.
- **UI Framework:** **Forge UI Kit** only (no Custom UI React bundler unless explicitly approved).
- **Error Handling:** Gracefully handle missing Confluence permissions, empty Jira projects, and partial TWG responses with clear user-facing UI Kit `SectionMessage` banners.
- **No Secrets:** Never commit API tokens, `.env` files, or site-specific IDs.
- **Docs in Sync:** When architecture, modules, or milestones change, update [PLAN.md](./PLAN.md), [ROADMAP.md](./ROADMAP.md), or [ARCHITECTURE.md](./ARCHITECTURE.md) in the same commit.
- **Commit Style:** Use concise conventional commits (`docs:`, `feat:`, `fix:`, `chore:`).
