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
| `dashboards:widget` / `jira:dashboardGadget` | Dual-ships the Continuity Card on both new Jira dashboards and classic Jira dashboards (May 2027 deprecation) | Core Product / Design |
| `jira:issuePanel` | Shows the issue continuity card and handoff acknowledgment | Core Product / Design |
| `confluence:globalPage` / `confluence:contentBylineItem` | Opens Studio from Confluence and shows document continuity information | Core Product / Design |
| `macro` (`baton-confluence-continuity-macro`) | Embeddable Confluence macro (`macro-view` resource with `config: true`) rendering live, permission-checked Team Continuity (optional `projectKey`) or a pinned Handoff Dossier (`planId`) | Core Product / Business Teams |
| `rovo:agent` | **Handoff Concierge** conversational agent | Best Agents (Rovo) |
| `action` / `rovo:skill` | Reusable analysis, ticket brief, history, Welcome Back, Bus Factor, preview, and publishing actions | Best Agents (Rovo) |
| `rovo:mcp` | Exposes `get_handoff_context` and `get_ticket_continuity_brief` | Best App with Atlassian MCP |
| `graph:connector` and connector task runner | Queries cross-product context and ingests executed Handoff Plans, with per-connection recovery | Best Apps with TWG |

UI Kit enters through [the frontend entry point](src/frontend/index.tsx) and invokes the [Forge resolver](src/index.ts). [Rovo actions](src/rovo/actions.ts) and their MCP aliases call the same [handoff service](src/engine/handoffService.ts). The resolver and actions share Jira and Confluence clients, deterministic scoring, and the lifecycle service. The connector runs in its own Forge handlers.

Public callers keep importing the entry modules. Those files re-export the implementation so resolver, Rovo, MCP, and test imports stay stable. Focused modules import other entry modules directly and do not import their own re-export file.

### Handoff

[handoffService.ts](src/engine/handoffService.ts) is the shared entry. It re-exports bus factor, gap remediation, lifecycle, and the workflows below.

| Module | Responsibility |
| :--- | :--- |
| [handoff/dashboard.ts](src/engine/handoff/dashboard.ts) | Combines the Bus Factor scan with permission-filtered history (optional `projectKey`) and supports permission-checked pinned Handoff Plan mode (`planId`) for the Confluence macro and Jira gadget. Summary reads batch Jira checks, skip acknowledgments and report unavailable counts on failure. |
| [handoff/thresholds.ts](src/engine/handoff/thresholds.ts) | Stores urgency and workload settings by Jira project ID. The first read copies existing project-key settings without overwriting newer values. Only project admins can change settings. |
| [handoff/studio.ts](src/engine/handoff/studio.ts) | Studio bootstrap and preparing a ticket handoff inside Studio |
| [handoff/analysis.ts](src/engine/handoff/analysis.ts) | User handoff analysis and the ticket continuity brief |
| [handoff/linkedPages.ts](src/engine/handoff/linkedPages.ts) | Linked Confluence pages shared by analysis and execution |
| [handoff/executionPlan.ts](src/engine/handoff/executionPlan.ts) | Per-ticket plans and pending plan construction |
| [handoff/execution.ts](src/engine/handoff/execution.ts) | Single and batch execution, receipts, and resume |
| [handoff/dossiers.ts](src/engine/handoff/dossiers.ts) | Draft and pending Confluence dossier publication |

[handoffLifecycleService.ts](src/engine/handoffLifecycleService.ts) re-exports lifecycle operations:

| Module | Responsibility |
| :--- | :--- |
| [handoff/invocationBudget.ts](src/engine/handoff/invocationBudget.ts) | Remaining Forge runtime check shared by execution and dossier publication |
| [handoff/historyReads.ts](src/engine/handoff/historyReads.ts) | Participant checks, plan redaction, and history queries |
| [handoff/acknowledgment.ts](src/engine/handoff/acknowledgment.ts) | Ticket acknowledgment |
| [handoff/welcomeBack.ts](src/engine/handoff/welcomeBack.ts) | Welcome Back comparison against live Jira. The ordered owner index restores the previous active plan on closure. Legacy lookup checks at most two pages before asking for a plan ID. |
| [handoff/restoration.ts](src/engine/handoff/restoration.ts) | Rollback and reclaim |

### Jira, scoring, and Teamwork Graph

[jiraClient.ts](src/engine/jiraClient.ts) re-exports [jira/adf.ts](src/engine/jira/adf.ts) (ADF builders), [jira/comments.ts](src/engine/jira/comments.ts) (brief recognition, fetch, and post), [jira/issues.ts](src/engine/jira/issues.ts) (snapshots, searches, and WIP counts), [jira/assignments.ts](src/engine/jira/assignments.ts) (guarded reassignment), [jira/directory.ts](src/engine/jira/directory.ts) (user, project, and issue-type lookup), [jira/remediation.ts](src/engine/jira/remediation.ts) (continuity and backup-review tasks), and [jira/urls.ts](src/engine/jira/urls.ts) (site and Studio URLs).

[scoring.ts](src/engine/scoring.ts) re-exports [scoring/issueRisk.ts](src/engine/scoring/issueRisk.ts), [scoring/knowledgeGaps.ts](src/engine/scoring/knowledgeGaps.ts), [scoring/replacementRanking.ts](src/engine/scoring/replacementRanking.ts), [scoring/busFactor.ts](src/engine/scoring/busFactor.ts), [scoring/workload.ts](src/engine/scoring/workload.ts), and [scoring/continuityBrief.ts](src/engine/scoring/continuityBrief.ts). Section 4 describes the rules those modules implement.

[twgClient.ts](src/engine/twgClient.ts) re-exports [twg/context.ts](src/engine/twg/context.ts) (Graph reads), [twg/planDocument.ts](src/engine/twg/planDocument.ts) (plan objects and participants), [twg/connections.ts](src/engine/twg/connections.ts) (connection registry), [twg/ingestion.ts](src/engine/twg/ingestion.ts) (uploads, receipts, and retries), and [twg/tasks.ts](src/engine/twg/tasks.ts) (callbacks, distribution, and backfill). [twg/syncState.ts](src/engine/twg/syncState.ts) and [twg/schedule.ts](src/engine/twg/schedule.ts) stay internal to the connector task path.

### Studio UI

[App.tsx](src/frontend/App.tsx) routes Forge product context to the issue panel, the Confluence byline, the Jira Dashboard Gadget ([ContinuityGadget.tsx](src/frontend/ContinuityGadget.tsx)), or Handoff Studio. The Confluence macro uses its own entry point ([macroIndex.tsx](src/frontend/macroIndex.tsx) → [ConfluenceContinuityMacro.tsx](src/frontend/ConfluenceContinuityMacro.tsx)) so `ForgeReconciler.addConfig` stays isolated to the macro resource; both the gadget and macro share [ContinuityCard.tsx](src/frontend/ContinuityCard.tsx). Studio keeps request state next to the workflow that uses it.

| Module | Responsibility |
| :--- | :--- |
| [studio/HandoffStudio.tsx](src/frontend/studio/HandoffStudio.tsx) | Studio state, tabs, and seed, resume, and Rovo actions |
| [studio/useStudioBootstrap.ts](src/frontend/studio/useStudioBootstrap.ts) | Bootstrap load, project users, and draft links |
| [studio/RiskSettings.tsx](src/frontend/studio/RiskSettings.tsx) | Project administrator controls for urgency days and workload warnings |
| [studio/StudioControls.tsx](src/frontend/studio/StudioControls.tsx) | Teammate, project, and Confluence space controls |
| [studio/PendingHandoffs.tsx](src/frontend/studio/PendingHandoffs.tsx) | Searches history in pages of 50 for the executor’s unfinished assignments and dossier publications |
| [studio/ActiveHandoffs.tsx](src/frontend/studio/ActiveHandoffs.tsx) | Active handoff and Welcome Back banner |
| [studio/ConfirmHandoffModal.tsx](src/frontend/studio/ConfirmHandoffModal.tsx) | Execution confirmation |

[IssueDetailPage.tsx](src/frontend/IssueDetailPage.tsx) composes [issueDetail/useIssueDetail.ts](src/frontend/issueDetail/useIssueDetail.ts), [issueDetail/IssueContext.tsx](src/frontend/issueDetail/IssueContext.tsx), [issueDetail/IssueReferences.tsx](src/frontend/issueDetail/IssueReferences.tsx), and [issueDetail/IssueHandoffForm.tsx](src/frontend/issueDetail/IssueHandoffForm.tsx). [TribalGapsTab.tsx](src/frontend/TribalGapsTab.tsx) keeps filter and modal coordination and uses [tribalGaps/useGapRemediation.ts](src/frontend/tribalGaps/useGapRemediation.ts), [tribalGaps/GapCoverageSummary.tsx](src/frontend/tribalGaps/GapCoverageSummary.tsx), and [tribalGaps/GapRemediationTable.tsx](src/frontend/tribalGaps/GapRemediationTable.tsx).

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
- Active-leave & holiday overlap guardrail: caller-visible active Baton handoffs automatically flag outgoing teammates (`onActiveLeave`) and soft-exclude them from default recommendations, whole-handoff backup aggregation, and Auto-Balance while keeping them visible for manual override; Studio also provides an instant client-side "Also out" multi-select exclusion.

The [scoring module](src/engine/scoring.ts) also computes walk-away risk and projected backup workload for the Bus Factor and preview views. If document checks fail, Baton can omit the corresponding gap signal. If Graph context is partial, Jira and Confluence evidence still feeds the same ranking.

---

## 5. Handoff Writes and Publication

- Studio requires a matching editable preview before applying. The Rovo action prepares a user-owned draft and links to Studio, where the coordinator confirms the assignee.
- Forge KVS stores the plan before Jira writes and records each ticket's assignment and comment progress separately. Resume verifies Jira state before replaying an uncertain write. Welcome Back previews tickets the active plan can restore and submits only those keys. Rollback and reclaim recheck the live Jira assignee and active handoff before writing. Rollback only processes keys included in the confirmation. Unconfirmed work keeps the plan open.
- Connector backfill repairs missing plan indexes page by page. Queue reads use direct indexes and one shared legacy lookup. Storage errors leave queued work intact.
- The connector retries missing plan reads after 5, 10 and 20 minutes. After the third retry it records a 30-day diagnostic marker outside the queue. A fresh plan change can still trigger sync.
- Jira comments omit structured leave dates, including when resuming older plans. Manager notes remain visible to issue readers. Rollback and reclaim report unconfirmed comments separately from assignment failures.
- Resume and initial execution share assignment, comment and verification counts. Pending Confluence publication keeps Jira rollback and reclaim available. History verification errors show a retry action. The executor can page through unfinished work beyond recent history. Repeated acknowledgments preserve the original identity and timestamp.
- Project and owner changes invalidate remediation actions until analysis matches the selection. If a backup review task is created without a page link, the retry attaches the page to the existing task.
- Graph receipts record the accepted plan revision for each connection. History requires acceptance by every registered connection. An older revision shows as pending. Receipts without a revision show as unverified until a new upload succeeds.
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

A completed ticket retains its predecessor plan ID in storage. Rollback and reclaim return the issue pointer to a matching, still-open predecessor under the issue lock. A restoration receipt in the same transaction lets an interrupted plan save finish without replaying the assignment. For legacy tickets without a predecessor ID, Baton can recognize a newer reversal recorded for that same ticket and backup. It never infers permission to change Jira from that evidence. The coordinator must first restore the recorded original assignee in Jira. Welcome Back can then reconcile the plan after checking live ownership under the issue lock. Records missing the original assignee still require manual review.

New plans retain Jira’s numeric issue ID. [Issue identity](src/engine/handoff/issueIdentity.ts) matches live records by ID across project moves. Issue locks and active pointers use that ID, with a key index for compatibility. History links and Welcome Back show the current key, while acknowledgments and restoration receipts stay under the original plan key. Older tickets lacking IDs still depend on the original key.

Baton saves Jira’s successful assignment response before the confirmation read. If the read fails, resume can finish only when the saved receipt, live backup and active plan agree. If no receipt exists and the intended backup is already assigned, Baton reports an unverified assignment and skips the ownership claim and brief. This avoids attributing an identical manual change to Baton. Comment searches check the invocation budget before each page. Incomplete Welcome Back counts are lower bounds, and an incomplete duplicate check pauses execution.

Welcome Back verifies closed and missing search results directly with Jira before completing a plan. Bus Factor serializes mitigation task creation per project and owner. It stores a request label in KVS before creating the Jira issue with that label. After creation it stores the issue ID for immediate duplicate checks. If the response or receipt is lost, retries search by the recorded label and hold further creates until Baton can confirm the original request.

Backup review requests use a lock and request label scoped to the project, Confluence page and reviewer. A retry reuses the matching open review and repairs its link. A completed review allows a new request. Missing or ambiguous search results block another create. A confirmed Jira rate-limit rejection releases the pending request so the coordinator can retry. The Confluence byline reports unknown contributor counts and edit dates explicitly.

Radar counts gaps over all scanned issues. Radar and member profiles restrict whole-handoff recommendations to users eligible in every scanned project the owner needs covered. Profiles aggregate before trimming each ticket’s dropdown to 20 candidates. Documentation coverage uses verified tickets only. Unchecked links appear separately in Studio and as unknown gap flags in Rovo. Graph schema 4 uses the shared lifecycle status for partially restored and unverified handoffs.

Interactive execution accepts up to 40 assignments per batch. Project and user lookups, history, and recommendation queries are bounded to fit interactive Forge invocations. Confluence and Graph can contribute partial results, so scoring uses the evidence available to the caller. The connector runs separately with a longer invocation window and tracks sync progress per connection.

## 7. Judge Testability

Provision a Jira project for the judging account, then use **Seed Sample Scenario** in Handoff Studio. Optional Confluence space access enables the cross-product demo. The release smoke test measures the time from seeding through the first usable preview on a fresh install.

## 8. Permission and release boundaries

- Jira and Confluence product requests use the acting user's permissions. History reads filter issue details through Jira access checks. Forge KVS keeps plans, ticket receipts, active indexes, acknowledgments, and connector state within the installation.
- Teamwork Graph collaboration reads use caller context. The connector publishes plan summaries to the outgoing owner, executor, and successful incoming assignees through participant access controls. Baton checks current Jira access before showing source issue details.
- Run `npm ci`, `npm run typecheck`, `npm test`, and `npm run lint` before shipping. Use the [release checklist](ROADMAP.md) on an installed build to confirm product permissions, preview and recovery, the two MCP tool names, Graph ingestion, and license behavior.
