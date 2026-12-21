import { ContinuityGadget } from './ContinuityGadget';
import React from 'react';
import { Box, Inline, Spinner, Text, useProductContext } from '@forge/react';
import { ConfluenceBylinePanel } from './ConfluenceBylinePanel';
import { IssueContinuityPanel } from './IssueContinuityPanel';
import { HandoffStudio } from './studio/HandoffStudio';

export const App: React.FC = () => {
  const productContext = useProductContext();
  if (!productContext) {
    return (
      <Box padding="space.200">
        <Inline space="space.150" alignBlock="center">
          <Spinner size="small" />
          <Text>Loading Baton...</Text>
        </Inline>
      </Box>
    );
  }

  if (
    productContext.moduleKey === 'baton-team-continuity' ||
    productContext.moduleKey === 'baton-team-continuity-gadget'
  ) {
    return <ContinuityGadget />;
  }

  const extension = productContext.extension as
    | {
        project?: { key?: string };
        issue?: { key?: string };
        content?: { id?: string | number };
      }
    | undefined;
  const contextIssueKey = extension?.issue?.key;
  const contextContentId = extension?.content?.id ? String(extension.content.id) : undefined;
  const contextProjectKey = extension?.project?.key;

  if (contextIssueKey) {
    return <IssueContinuityPanel issueKey={contextIssueKey} />;
  }

  if (contextContentId) {
    return <ConfluenceBylinePanel pageId={contextContentId} />;
  }

  return <HandoffStudio contextProjectKey={contextProjectKey} />;
};
