import api, { route } from '@forge/api';
import { getCurrentUser } from '../engine/jiraClient';
import { SeedScenarioResult } from '../engine/types';

function addDaysIso(days: number): string {
  const d = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

/**
 * 1-click Judge Sample Scenario Seeder.
 * Populates 4 realistic Jira commitments (including an urgent blocker and an
 * undocumented tribal-knowledge ticket) plus 2 Confluence pages when a spaceId
 * is provided, so judges can test Baton on a fresh site in under 30 seconds.
 */
export async function seedSampleHandoffScenario(params: {
  projectKey: string;
  spaceId?: string;
}): Promise<SeedScenarioResult> {
  const { projectKey, spaceId } = params;
  const currentUser = await getCurrentUser();

  const sampleSpecs = [
    {
      summary: '[Baton Sample] Q4 Enterprise Billing Renewal Sign-Off (Blocker)',
      priority: 'Highest',
      dueDate: addDaysIso(3),
      description:
        'Final legal and finance sign-off required before renewal deadline. Blocks customer go-live.',
    },
    {
      summary: '[Baton Sample] Customer Escalation Runbook — APAC Payment Gateway',
      priority: 'High',
      dueDate: addDaysIso(5),
      description:
        'Active incident follow-up with tribal knowledge currently tracked only in comments.',
    },
    {
      summary: '[Baton Sample] GTM Launch Readiness Checklist & Pricing Approval',
      priority: 'High',
      dueDate: addDaysIso(10),
      description:
        'Coordinate Marketing, Legal, and Support readiness for the upcoming release.',
    },
    {
      summary: '[Baton Sample] Quarterly Partner Enablement Deck Refresh',
      priority: 'Medium',
      dueDate: addDaysIso(21),
      description: 'Update partner onboarding slides and FAQ links for next quarter.',
    },
  ];

  const createdIssueKeys: string[] = [];

  for (const spec of sampleSpecs) {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fields: {
          project: { key: projectKey },
          issuetype: { name: 'Task' },
          summary: spec.summary,
          priority: { name: spec.priority },
          duedate: spec.dueDate,
          assignee: { accountId: currentUser.accountId },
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
        },
      }),
    });

    if (res.ok) {
      const created = (await res.json()) as { key?: string };
      if (created.key) {
        createdIssueKeys.push(created.key);
      }
    }
  }

  // Link the first issue as blocking the third issue to trigger dependency risk scoring
  if (createdIssueKeys.length >= 3) {
    try {
      await api.asUser().requestJira(route`/rest/api/3/issueLink`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          type: { name: 'Blocks' },
          inwardIssue: { key: createdIssueKeys[0] },
          outwardIssue: { key: createdIssueKeys[2] },
        }),
      });
    } catch {
      // Ignore if "Blocks" link type is customized on the site
    }
  }

  const createdConfluencePages: Array<{ id: string; title: string; url: string }> = [];

  if (spaceId) {
    const pagesToCreate = [
      {
        title: `[Baton Sample] Q4 Enterprise Billing Renewal Spec (${addDaysIso(0)})`,
        body: '<p>Key renewal terms, approval owners, and escalation contacts for Q4 enterprise billing.</p>',
      },
      {
        title: `[Baton Sample] Solo-Maintained Payment Ops Runbook (${addDaysIso(0)})`,
        body: '<p>Critical troubleshooting steps maintained solely by the outgoing lead. Assign a co-owner before leave.</p>',
      },
    ];

    for (let idx = 0; idx < pagesToCreate.length; idx++) {
      const p = pagesToCreate[idx];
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
        if (res.ok) {
          const created = (await res.json()) as {
            id?: string;
            title?: string;
            _links?: { base?: string; webui?: string };
          };
          const base = created._links?.base ?? '';
          const webui = created._links?.webui ?? '';
          const pageId = String(created.id ?? '');
          const pageUrl = webui.startsWith('http') ? webui : `${base}${webui}`;
          const pageTitle = String(created.title ?? p.title);
          createdConfluencePages.push({ id: pageId, title: pageTitle, url: pageUrl });

          // Auto-link the first Confluence spec to the first seeded Jira issue
          if (idx === 0 && createdIssueKeys[0] && pageId) {
            try {
              await api
                .asUser()
                .requestJira(route`/rest/api/3/issue/${createdIssueKeys[0]}/remotelink`, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    globalId: `appId=baton&pageId=${pageId}`,
                    application: { type: 'com.atlassian.confluence', name: 'Confluence' },
                    relationship: 'mentioned in',
                    object: {
                      url: pageUrl || `https://atlassian.net/wiki/pages/${pageId}`,
                      title: pageTitle,
                    },
                  }),
                });
            } catch {
              // Ignore remote link errors on restricted sites
            }
          }
        }
      } catch {
        // Ignore if Confluence write fails
      }
    }
  }

  return {
    projectKey,
    createdIssueKeys,
    createdConfluencePages,
    message: `Created ${createdIssueKeys.length} sample Jira issues${
      createdConfluencePages.length > 0
        ? ` and ${createdConfluencePages.length} Confluence docs`
        : ''
    } assigned to ${currentUser.displayName}.`,
  };
}
