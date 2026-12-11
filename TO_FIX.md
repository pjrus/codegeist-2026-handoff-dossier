# TO_FIX.md — Audit & Forge App Review Issues

Consolidated action list from `/ponytail-audit` (#1–#15) and `/forge-app-review` + `modules/connector-review.md` (#16–#20).

---

## Must Fix (Bugs, Data Loss, Scale, Connector Contracts)

- [ ] **1. Org-wide user search drops almost all teammates on multi-project sites** (`src/engine/jiraClient.ts:L256-328`)
  - **Problem:** `listAssignableUsers` passes up to 20 project keys to `/rest/api/3/user/assignable/multiProjectSearch` without `query`. Jira's OpenAPI spec requires `query` or `accountId` (HTTP 400 otherwise) and computes an *intersection* across all listed projects, returning only 1–2 global admins and skipping the `/users/search` fallback whenever `usersById.size > 0`.
  - **Fix:** Drop the `multiProjectSearch` chunking loop for org-wide mode and read `/rest/api/3/users/search` directly.

- [ ] **2. Single-project user pagination stops early and hides teammates** (`src/engine/jiraClient.ts:L237-254`)
  - **Problem:** `/rest/api/3/user/assignable/search` slices `[startAt, startAt + maxResults]` *before* filtering by project permission, so pages routinely return fewer than 50 users even when more exist. Breaking on `raw.length < pageSize`, advancing by `raw.length`, and omitting `query=` drops teammates past position 50.
  - **Fix:** Pass `query=` and advance `startAt += pageSize` (stopping on empty page or `MAX_USER_PAGES`), or use a larger page size (`100`–`1000`).

- [ ] **3. Completed handoff plans stay stuck in the "Return overdue" banner forever** (`src/frontend/HandoffHistoryTab.tsx:L298-312`)
  - **Problem:** The Welcome Back modal disables the reclaim button whenever `effectiveReclaimableCount === 0`, making the backend close-out path (`openKeys.length === 0 && !plan.reclaimedAt` in `src/engine/handoffLifecycleService.ts:L546`) unreachable when all tickets were completed while the owner was out.
  - **Fix:** Keep the button enabled when `!welcomeBackDiff.isFullyReclaimed && effectiveReclaimableCount === 0 && welcomeBackDiff.stillOpenCount === 0` with label `"Mark Handoff Complete"`.

- [ ] **4. Rollback and reclaim overwrite newer updates in Forge KVS** (`src/engine/handoffLifecycleService.ts:L236-320`, `L455-555`)
  - **Problem:** Both functions read a hydrated `plan` before running slow Jira calls and then write `{ ...plan, ... }` back, clobbering concurrent `twgIngested` / partial reclaim updates and re-inlining `acknowledgments` into the plan document.
  - **Fix:** Export `getRawHandoffPlanById` from `src/engine/historyStore.ts` and re-read the raw stored plan immediately before saving in both `rollbackHandoffPlan` and `reclaimHandoffTickets`, merging only the new keys/status fields.

- [ ] **5. Confluence space picker hides team spaces behind personal spaces** (`src/engine/confluenceClient.ts:L56-75`)
  - **Problem:** `/wiki/api/v2/spaces?limit=25&status=current` includes personal spaces and stops at 25, hiding team spaces on sites with 25+ users and risking `spaces[0]` defaulting to a personal space.
  - **Fix:** Query `limit=100&status=current&type=global` first, falling back to unfiltered `limit=100&status=current` only if no global spaces exist.

- [ ] **6. Backup reviewer modals can default to the page's own sole author** (`src/frontend/useProjectUsers.ts:L21-41`, `src/frontend/TribalGapsModals.tsx:L214-230`, `src/frontend/ConfluenceBylinePanel.tsx:L44-54`)
  - **Problem:** `useProjectUsers` keeps the previous `assigneeId` when disabled or when switching target docs/pages, so if the previous backup owner is the new page's sole author in the same project, they remain pre-selected as their own backup.
  - **Fix:** Clear `assigneeId` when `!enabled || !projectKey` in `useProjectUsers` and reset it whenever `gap` or `pageId` changes.

- [ ] **7. Deactivated or offboarding employees show up as "Selected User" during analysis** (`src/engine/handoffService.ts:L182-186`)
  - **Problem:** `analyzeUserHandoff` omits the `issues.find((i) => i.assignee?.accountId === outgoingAccountId)?.assignee` fallback that `buildLightweightExecutionPreview` uses at `L557`, so inactive Jira users lose their display name in previews, Rovo output, and draft dossiers.
  - **Fix:** Add the `issues.find(...)?.assignee` fallback to `analyzeUserHandoff`.

- [ ] **8. Bus Factor Radar silently skips doc checks past 35 active issues with no warning** (`src/engine/jiraClient.ts:L607-632`, `src/engine/busFactorService.ts:L233`)
  - **Problem:** `fetchOpenIssuesForProject` stops checking Confluence remote links at 35 high/active issues, but only sets `truncated = true` past 80 issues, so projects with 36–80 active issues get artificially low risk scores with no warning banner.
  - **Fix:** Return `docsTruncated: boolean` from `fetchOpenIssuesForProject` and expose it in `TeamBusFactorReport` (`docsTruncated`) and `BusFactorTab.tsx` / `rovo/actions.ts`.

- [ ] **16. `[connector]` `syncFidelity: mirror` declared without deletion sync** (`manifest.yml:L111-126`)
  - **Problem:** `manifest.yml` declares `syncFidelity: mirror`, which promises source deletion propagation via `graph.deleteObjectsByExternalId`, whereas Baton retains audit history and upserts status updates (`[Reclaimed]` / `[Rolled Back]`) via `graph.setObjects`.
  - **Fix:** Change `syncFidelity` to `upsert` in `manifest.yml` to accurately reflect connector behavior, and document disconnect-only deletion in `README.md`.

- [ ] **17. `[connector]` `onTwgConnectionChangeHandler` does not handle `UNINSTALLED`** (`src/engine/twgClient.ts:L534-552`)
  - **Problem:** Only `action === 'DELETED'` triggers `unregisterTwgConnection`; an `UNINSTALLED` lifecycle event falls through to `registerTwgConnection` and runs a backfill.
  - **Fix:** Handle both `action === 'DELETED' || action === 'UNINSTALLED'` as disconnect/cleanup.

---

## Should Fix (Lean, Safety, Performance, Testing, Maintainability)

- [ ] **9. Unnecessary Teamwork Graph `graph.mapUsers` layer adds ~50 lines and extra API calls** (`src/engine/twgClient.ts:L10-16`, `L349-411`, `L465-469`)
  - **Problem:** `@forge/teamwork-graph` v5.4.2 supports native Atlassian users directly via `{ type: 'USER', atlassianAccountId: accountId }` with no external ID mapping needed.
  - **Fix:** Switch `permissions` principals to `{ type: 'USER' as const, atlassianAccountId: accountId }` and delete `toTwgUserExternalId`, `ensureParticipantUserMappings`, and the `graph.mapUsers` call.

- [ ] **10. Two identically-named `listHandoffHistory` functions—one skips all permission checks** (`src/engine/historyStore.ts:L187-198`, `src/engine/handoffLifecycleService.ts:L133-141`, `src/engine/twgClient.ts:L554`)
  - **Problem:** `historyStore.listHandoffHistory` is an unfiltered KVS read with only one caller (`twgClient.ts:L554`), sharing the exact name of the permission-enforced `listHandoffHistory` in `handoffLifecycleService.ts`.
  - **Fix:** Remove `listHandoffHistory` from `historyStore.ts` and call `queryHandoffPlans` + `hydratePlans` directly in `twgClient.ts`.

- [ ] **11. `[connector]` Connector `UPDATED` events re-ingest and rewrite up to 50 plans unnecessarily** (`src/engine/twgClient.ts:L551-576`)
  - **Problem:** Every `UPDATED` event hydrates up to 50 plans, re-ingests all of them, and runs `markPlanTwgIngested` on every plan even when already synced to that connection.
  - **Fix:** Skip backfill for plans whose `twgEntityId` already starts with `twg:${connectionId}:` (and avoid re-running full backfill when `action === 'UPDATED'` for an already-registered connection unless unsynced plans exist).

- [ ] **18. `[connector]` Raw `rejected` objects logged in `console.error`** (`src/engine/twgClient.ts:L493-499`)
  - **Problem:** Logs the full `rejected` array in `console.error`, which may emit verbose raw payload structures.
  - **Fix:** Log sanitized rejection summaries (`entityId` / `id` and error keys/messages only).

- [ ] **12. Core Jira/Confluence write helpers and 18 of 22 resolvers lack unit tests** (`src/engine/jiraClient.ts:L546-573`, `src/engine/confluenceClient.ts:L56-75`, `L271-349`, `src/index.ts:L36-216`)
  - **Problem:** `reassignJiraIssue`, `postJiraComment`, `createConfluenceRunbookStub`, and `listConfluenceSpaces` are always mocked in tests, and `tests/seederAndResolver.test.ts` only tests 4 of 21 resolvers.
  - **Fix:** Add unit tests for those Jira/Confluence client functions in `tests/clientsAndStore.test.ts` and input-validation tests for the remaining write resolvers in `tests/seederAndResolver.test.ts`.

- [ ] **13. `HandoffStudio` mixes six separate jobs in one 700-line component** (`src/frontend/App.tsx:L104-807`)
  - **Problem:** `HandoffStudio` combines bootstrap, user refresh, preview/selection/auto-balance, batch execution, seeding, and Rovo fallback state in one monolithic component.
  - **Fix:** Extract preview analysis, selection, assignment, auto-balance, and batch execution state into a dedicated `src/frontend/useHandoffPreview.ts` hook (matching `useHistoryLifecycle.ts`).

---

## Nice to Have (UX Polish, Branding, Documentation)

- [ ] **14. Partial bulk runbook failures show a green "success" banner** (`src/frontend/TribalGapsTab.tsx:L198-202`, `src/frontend/TribalGapsModals.tsx:L35-41`)
  - **Problem:** Uses `res.succeeded.length > 0 ? 'success' : 'error'`, hiding partial failures behind a green banner.
  - **Fix:** Support `'warning'` in `RemediationBanner['appearance']` and show `'warning'` when both `succeeded.length > 0` and `failed.length > 0`.

- [ ] **19. `[manifest]` Placeholder Atlassian sample icon URLs used instead of bundled Baton logo** (`manifest.yml:L26`, `L45`, `L119-120`)
  - **Problem:** `jira:issuePanel`, `confluence:contentBylineItem`, and `graph:connector` reference `https://developer.atlassian.com/platform/forge/images/icons/issue-panel-icon.svg` instead of Baton's `assets/logo.png` resource.
  - **Fix:** Declare an `assets` static resource in `manifest.yml` and wire `resource:assets;logo.png` where supported by `forge lint`.

- [ ] **15 & 20. `[general/connector]` Stale `README.md` status, outdated MCP tool list, and missing local verification / connector docs** (`README.md:L1-55`)
  - **Problem:** `README.md` still says `Planning & Architecture Locked`, claims 2 MCP tools instead of 5, omits `npm run typecheck` / `npm test` / `npm run lint` / `forge deploy` instructions, and lacks the required Teamwork Graph Connector documentation (Data scope, Permissions handling, Sync behavior, Data deletion, Customer controls).
  - **Fix:** Update `README.md` to reflect the shipped app, all 5 MCP tools, local dev/test/deploy commands, and the required connector documentation section.
