<p align="center">
  <img src="./assets/logo.png" alt="Instant Handoff & Continuity Dossier Logo" width="128" />
</p>

# Instant Handoff & Continuity Dossier — Codegeist 2026

> **Build with context. Ship with confidence.**  
> A 100% native Atlassian Forge app for **Codegeist 2026** that turns scattered Jira commitments, Confluence tribal knowledge, and Teamwork Graph collaboration signals into instant, zero-drop handoffs.

## Overview

When a team member goes on planned leave, takes an unexpected absence, or transitions roles, work stalls because context lives across disconnected Jira tickets, Confluence docs, and unwritten collaborator history.

**Instant Handoff & Continuity Dossier** gives Managers and Team Leads a **Jira Handoff Studio** command center that:
1. Deterministically computes **Handoff Risk Scores**, **Tribal Knowledge Gap Flags**, and **Smart Replacement Rankings** from Jira, Confluence, and Teamwork Graph.
2. Provides a **Preview-then-Apply** workflow to review and adjust backup owners before executing in one click.
3. Batch-reassigns Jira issues, posts tailored continuity briefs as issue comments, auto-publishes a living **Confluence Handoff Dossier** page, and ingests the Handoff Plan into **Teamwork Graph**.
4. Powers an action-capable **Rovo Agent ("Handoff Concierge")** and **2 lightweight Forge MCP tools** reusing the same backend context engine.

## Hackathon Target

| Field | Detail |
| :--- | :--- |
| **Event** | Codegeist 2026 (Atlassian / Devpost) |
| **Submission Deadline** | 23 Dec 2026 @ 7:00am GMT+11 |
| **Main Category** | Apps for Business Teams *(bridging Software & Business teams)* |
| **Build Mode** | Solo (~20–35 hours), 100% native Forge (TypeScript + UI Kit + Rovo) |
| **External Servers / Paid LLMs** | None (zero external hosting, zero Forge LLM billing) |
| **Products** | Jira + Confluence + Rovo + Teamwork Graph |

### Bonus Prize Tracks Targeted (4 × $1,500)
- **Best Agents — Rovo / Assignable Agents:** `rovo:agent` + reusable `rovo:action` / `rovo:skill` modules.
- **Best Apps with Teamwork Graph Integration:** Consumes TWG context **and** ingests executed Handoff Plans as graph entities.
- **Best App with Atlassian MCP:** Exposes `get_handoff_context` and `get_ticket_continuity_brief` via a Forge MCP server.
- **Best Marketplace Published App:** Submitted to the Atlassian Marketplace review queue before the deadline.

## Documentation

- [**PLAN.md**](./PLAN.md) — Full product blueprint, UX flow, directory layout, scoring formulas, and demo video outline.
- [**ROADMAP.md**](./ROADMAP.md) — 13-day solo execution schedule, milestone checklists, and bonus-track gates.
- [**ARCHITECTURE.md**](./ARCHITECTURE.md) — System design, cross-product data flow, Rovo/TWG/MCP boundaries, and security/scope checklist.
- [**FORGE_MCP_SETUP.md**](./FORGE_MCP_SETUP.md) — Step-by-step guide to adding the official Atlassian Forge MCP Server to your AI coding assistant.
- [**AGENTS.md**](./AGENTS.md) — Coding agent instructions, non-negotiable architecture constraints, and bonus-track guardrails.
- [**LICENSE**](./LICENSE) — MIT License.

## Pre-Coding Setup Prerequisites

Before scaffolding the Forge app:
1. **Node.js 22+** and **Forge CLI** (`npm install -g @forge/cli && forge login`).
2. **Atlassian Developer Site** with Jira, Confluence, and Rovo enabled.
3. **Official Atlassian Forge MCP Server** — see [**FORGE_MCP_SETUP.md**](./FORGE_MCP_SETUP.md) for copy-paste configs (`https://mcp.atlassian.com/v1/forge/mcp`).

## Status

`Planning & Architecture Locked` — Forge implementation will begin once pre-coding setup is verified.
