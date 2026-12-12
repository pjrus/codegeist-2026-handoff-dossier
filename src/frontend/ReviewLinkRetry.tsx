import { useState } from 'react';
import { Button } from '@forge/react';
import { invoke } from './invoke';

export function ReviewLinkRetry({ issueKey, pageId, onLinked }: { issueKey: string; pageId: string; onLinked: () => void }) {
  const [state, setState] = useState<'ready' | 'saving' | 'failed'>('ready');
  return (
    <Button isDisabled={state === 'saving'} onClick={async () => {
      setState('saving');
      try {
        await invoke('linkExistingDoc', { issueKey, pageId, pageTitle: 'Confluence documentation' });
        onLinked();
      } catch {
        setState('failed');
      }
    }}>
      {state === 'saving' ? 'Linking…' : state === 'failed' ? 'Link failed. Retry link' : 'Retry page link'}
    </Button>
  );
}
