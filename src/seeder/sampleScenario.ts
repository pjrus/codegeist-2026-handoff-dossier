import api, { route } from '@forge/api';
import {
  getCurrentUser,
  linkConfluencePageToJiraIssue,
  listAssignableUsers,
  postJiraComment,
  resolveProjectIssueTypeName,
} from '../engine/jiraClient';
import { buildConfluenceUrl, mapWithConcurrency } from '../engine/queryUtils';
import { SeedScenarioResult } from '../engine/types';

function addDaysIso(days: number): string {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

interface SampleIssueSpec {
  summary: string;
  priority: 'Highest' | 'High' | 'Medium' | 'Low';
  dueDate: string;
  description: string;
  comments?: string[];
  linkToPageIndex?: number;
}

/**
 * 1-click Judge Sample Scenario Seeder (Diverse Edition).
 * Creates 8 cross-functional Jira commitments spanning Critical, High, Medium,
 * and Low risk tiers across Legal/Finance, Ops, GTM, Security, CS, and Partner Ops,
 * complete with blocker dependency links, realistic stakeholder comments, and
 * 4 Confluence docs (3 auto-linked specs + 1 solo-maintained runbook).
 */
export async function seedSampleHandoffScenario(params: {
  projectKey: string;
  spaceId?: string;
}): Promise<SeedScenarioResult> {
  const { projectKey, spaceId } = params;
  const [currentUser, assignableUsers, issueTypeName] = await Promise.all([
    getCurrentUser(),
    listAssignableUsers(projectKey),
    resolveProjectIssueTypeName(projectKey),
  ]);
  const otherTeammates = assignableUsers.filter((u) => u.accountId !== currentUser.accountId);

  const sampleSpecs: SampleIssueSpec[] = [
    {
      summary: '[Baton Sample] Q4 Enterprise Billing Renewal Sign-Off (Legal & Finance Blocker)',
      priority: 'Highest',
      dueDate: addDaysIso(-1), // Overdue -> Critical
      description:
        'Final legal redlines and finance approval required for $480K enterprise renewal. Blocks GTM launch and payment cutover.',
      comments: [
        'Legal approved Section 4 indemnification language; waiting on Finance to confirm annual billing schedule.',
        'Customer CFO requested final countersigned PDF by end of week to avoid procurement freeze.',
      ],
      linkToPageIndex: 0,
    },
    {
      summary: '[Baton Sample] APAC Payment Gateway Escalation — Undocumented Hotfix',
      priority: 'Highest',
      dueDate: addDaysIso(2), // Urgent + Undocumented -> Critical Tribal Knowledge Gap
      description:
        'Retry queue spiked 3x during APAC peak traffic. Temporary rate-limit override is live but not yet documented in Confluence.',
      comments: [
        'Applied temporary 150 req/s throttle on gateway worker; do NOT restart cluster before draining DLQ.',
        'Support escalated 2 enterprise accounts impacted by webhook delays — keep CS lead updated daily.',
      ],
    },
    {
      summary: '[Baton Sample] GTM Launch Readiness Checklist & Pricing Approval',
      priority: 'High',
      dueDate: addDaysIso(6), // Urgent + Blocked + Undocumented -> High/Critical
      description:
        'Coordinate Marketing, Legal, and Support readiness for the Q1 tier launch. Dependent on billing sign-off.',
      comments: [
        'Marketing landing page copy is finalized; awaiting Legal disclaimer review and Support macro sign-off.',
      ],
    },
    {
      summary: '[Baton Sample] SOC2 & Vendor Security Questionnaire — Acme Corp Renewal',
      priority: 'High',
      dueDate: addDaysIso(8), // Documented High
      description:
        'Complete 45-question enterprise security review using approved Confluence compliance answers.',
      comments: [
        '38 of 45 questions pre-answered from the Confluence Compliance FAQ; 7 encryption items need final verification.',
      ],
      linkToPageIndex: 1,
    },
    {
      summary: '[Baton Sample] Enterprise Customer Migration Plan — Top 10 Accounts',
      priority: 'High',
      dueDate: addDaysIso(11), // Undocumented High Tribal Knowledge Gap
      description:
        'Staged rollout schedule and white-glove migration contacts for top 10 strategic accounts.',
    },
    {
      summary: '[Baton Sample] Q1 Support Macros & Help Center Content Refresh',
      priority: 'Medium',
      dueDate: addDaysIso(13), // Documented Medium
      description:
        'Align customer-facing help articles and Zendesk/JSM macros with the updated billing flow.',
      comments: [
        'Drafted 6 updated macros in the Confluence Support Playbook; ready for team lead review.',
      ],
      linkToPageIndex: 2,
    },
    {
      summary: '[Baton Sample] Partner Portal Onboarding Automation Spec',
      priority: 'Medium',
      dueDate: addDaysIso(18), // Standard Medium
      description:
        'Outline automated partner provisioning steps and CRM handoff fields for RevOps.',
    },
    {
      summary: '[Baton Sample] Archive Q3 Marketing Campaign Retro Notes',
      priority: 'Low',
      dueDate: addDaysIso(30), // Low risk
      description:
        'Tidy up Q3 retrospective notes and tag lessons learned for next quarter planning.',
    },
  ];

  // Create sample issues with bounded concurrency (4 in-flight) while preserving spec index alignment
  const createdKeysByIdx = await mapWithConcurrency(
    sampleSpecs,
    4,
    async (spec, specIdx): Promise<string | undefined> => {
      // Keep the first 5 commitments on currentUser (so their handoff is rich);
      // when 2+ teammates exist, distribute the remaining 3 across teammates for multi-user Bus Factor Radar!
      const assigneeAccountId =
        specIdx >= 5 && otherTeammates.length > 0
          ? otherTeammates[(specIdx - 5) % otherTeammates.length].accountId
          : currentUser.accountId;

      const coreFields = {
        project: { key: projectKey },
        issuetype: { name: issueTypeName },
        summary: spec.summary,
        assignee: { accountId: assigneeAccountId },
        description: {
          type: 'doc',
          version: 1,
          content: [
            {
              type: 'paragraph',
              content: [{ type: 'text', text: spec.description }],
            },
          ],
        },
      };

      let res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fields: {
            ...coreFields,
            priority: { name: spec.priority },
            duedate: spec.dueDate,
          },
        }),
      });

      // Fallback for team-managed or custom-priority projects where duedate/priority aren't on the Create screen
      if (res.status === 400) {
        res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fields: coreFields }),
        });
      }

      if (!res.ok) return undefined;
      const created = (await res.json()) as { key?: string };
      if (!created.key) return undefined;

      if (spec.comments && spec.comments.length > 0) {
        for (const commentText of spec.comments) {
          try {
            await postJiraComment(created.key, commentText);
          } catch {
            // Ignore comment errors on restricted sites
          }
        }
      }
      return created.key;
    }
  );

  const createdIssueKeys = createdKeysByIdx.filter((k): k is string => Boolean(k));

  if (createdIssueKeys.length === 0) {
    throw new Error(
      `Could not create sample Jira issues in project ${projectKey} using issue type "${issueTypeName}". Check project permissions or issue type configuration.`
    );
  }

  // Add realistic blocker dependency links (#0 blocks #1 and #0 blocks #2) in parallel
  const blockerPairs: Array<[number, number]> = [
    [0, 1],
    [0, 2],
  ];
  await Promise.all(
    blockerPairs.map(async ([fromIdx, toIdx]) => {
      const fromKey = createdKeysByIdx[fromIdx];
      const toKey = createdKeysByIdx[toIdx];
      if (!fromKey || !toKey) return;
      try {
        await api.asUser().requestJira(route`/rest/api/3/issueLink`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            type: { name: 'Blocks' },
            inwardIssue: { key: fromKey },
            outwardIssue: { key: toKey },
          }),
        });
      } catch {
        // Ignore if "Blocks" link type is customized on the site
      }
    })
  );

  let createdConfluencePages: Array<{ id: string; title: string; url: string }> = [];

  if (spaceId) {
    const dateStamp = `${addDaysIso(0)}-${String(Date.now()).slice(-4)}`;
    const pagesToCreate = [
      {
        title: `[Baton Sample] Q4 Enterprise Billing Renewal Spec (${dateStamp})`,
        body: '<h2>Renewal Scope</h2><p>Covers $480K Q4 enterprise renewal terms, legal indemnification sign-off, and Finance billing schedule.</p>',
      },
      {
        title: `[Baton Sample] Vendor Security & Compliance FAQ (${dateStamp})`,
        body: '<h2>Approved Security Answers</h2><p>SOC2 Type II controls, data residency, encryption at rest/in transit, and incident SLA commitments.</p>',
      },
      {
        title: `[Baton Sample] Q1 Support Macro Playbook (${dateStamp})`,
        body: '<h2>Customer Macros</h2><p>Updated escalation scripts, billing FAQ responses, and tier-upgrade guidance for Support.</p>',
      },
      {
        title: `[Baton Sample] Solo-Maintained Payment Ops Runbook (${dateStamp})`,
        body: '<h2>Emergency Failover Steps</h2><p>Critical APAC payment gateway recovery runbook currently maintained solely by the outgoing lead. Assign a backup doc owner before leave.</p>',
      },
    ];

    const createdPagesByIdx = await Promise.all(
      pagesToCreate.map(async (p) => {
        try {
          const res = await api.asUser().requestConfluence(route`/wiki/api/v2/pages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              spaceId,
              status: 'current',
              title: p.title,
              body: { representation: 'storage', value: p.body },
            }),
          });
          if (!res.ok) return undefined;
          const created = (await res.json()) as {
            id?: string;
            title?: string;
            _links?: { base?: string; webui?: string };
          };
          return {
            id: String(created.id ?? ''),
            title: String(created.title ?? p.title),
            url: buildConfluenceUrl(created._links?.base, created._links?.webui),
          };
        } catch {
          return undefined;
        }
      })
    );

    createdConfluencePages = createdPagesByIdx.filter(
      (p): p is { id: string; title: string; url: string } => Boolean(p?.id)
    );

    // Auto-link Confluence specs to their corresponding Jira issues in parallel
    await Promise.all(
      sampleSpecs.map(async (spec, i) => {
        const pageIdx = spec.linkToPageIndex;
        if (pageIdx === undefined) return;
        const issueKey = createdKeysByIdx[i];
        const page = createdPagesByIdx[pageIdx];
        if (!issueKey || !page?.id) return;

        try {
          await linkConfluencePageToJiraIssue({
            issueKey,
            pageId: page.id,
            pageTitle: page.title,
            pageUrl: page.url,
          });
        } catch {
          // Ignore remote link errors on restricted sites
        }
      })
    );
  }

  return {
    projectKey,
    createdIssueKeys,
    createdConfluencePages,
    message: `Seeded ${createdIssueKeys.length} diverse Jira commitments (Critical, High, Medium & Low risk, blocker links, and stakeholder comments)${
      createdConfluencePages.length > 0
        ? ` plus ${createdConfluencePages.length} Confluence docs (3 auto-linked specs + 1 solo-maintained runbook)`
        : ''
    } for ${currentUser.displayName}.`,
  };
}
