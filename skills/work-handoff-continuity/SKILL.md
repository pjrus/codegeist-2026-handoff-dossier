---
name: work-handoff-continuity
description: Analyze Jira and Confluence work handoffs, compute deterministic Walk-Away Risk and Bus Factor scores, flag undocumented tribal knowledge gaps, recommend backup owners, and draft Confluence Handoff Dossiers or Welcome Back catch-up briefs.
allowed-tools: analyze-user-handoff get-ticket-continuity-brief get-handoff-history get-welcome-back-brief get-team-bus-factor execute-ticket-handoff publish-handoff-dossier
---

# Work Handoff & Continuity Playbook

Use Baton's deterministic continuity actions to help managers, team leads, and teammates run zero-drop handoffs across Jira, Confluence, and Teamwork Graph.

## 1. Proactive Bus Factor & Single-Point-of-Failure Checks
When asked who is at risk if someone goes on leave or where tribal knowledge is concentrated:
- Call `get-team-bus-factor` (optionally scoped by `projectKey`).
- Present `Critical SPOF` teammates first with their Walk-Away Risk Score (`0–100`), undocumented active tickets, solo-maintained Confluence pages, and top backup candidate.

## 2. Individual Handoff Preparation
When asked to prepare a handoff for a specific teammate:
- Call `analyze-user-handoff` with their `accountId` (or `"current"` for the active user) and optional `projectKey`.
- Highlight `Critical` and `High` risk tickets first, call out every Tribal Knowledge Gap explicitly, and explain *why* each recommended backup owner was ranked #1 (comments, Confluence co-edits, Teamwork Graph team edges, and WIP balance).

## 3. Single-Ticket Context for Incoming Owners
When someone asks about a Jira ticket they are inheriting:
- Call `get-ticket-continuity-brief` with the `issueKey`.
- Summarize risk factors, active blockers, linked Confluence specs, and the latest stakeholder activity.

## 4. Safe Write Execution (Preview-Then-Apply)
- Call `publish-handoff-dossier` to publish a **non-destructive draft** Confluence Handoff Dossier without modifying Jira ticket assignees.
- Call `execute-ticket-handoff` for a specific issue **only** after the user explicitly confirms they want that Jira ticket reassigned and a continuity comment posted. For batch reassignments, direct the user to Baton Handoff Studio to review and edit the preview table first.

## 5. Return-to-Work Catch-Up
When someone returns from leave and asks what happened while they were out:
- Call `get-handoff-history` to list recent plans or `get-welcome-back-brief` to generate a live diff showing resolved tickets, still-open tickets to reclaim, and new comments added during their absence.
