import { SectionMessage, Text } from '@forge/react';
import { CONFLUENCE_PAGE_LIMIT } from '../engine/types';

export function ConfluenceCoverageWarning() {
  return (
    <SectionMessage appearance="warning" title="Confluence coverage is incomplete">
      <Text>{`Baton checks up to ${CONFLUENCE_PAGE_LIMIT} recent pages per person. Older or inaccessible pages may be missing from gap counts.`}</Text>
    </SectionMessage>
  );
}
