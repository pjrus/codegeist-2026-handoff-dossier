import {
  Button,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  Stack,
  Strong,
  Text,
} from '@forge/react';
import type { HandoffPreview } from '../../engine/types';

interface ConfirmHandoffModalProps {
  confirmOpen: boolean;
  preview: HandoffPreview | null;
  canApply: boolean;
  selectedTicketCount: number;
  leaveStartDate: string;
  returnDate: string;
  selectedSpaceId: string;
  onClose: () => void;
  handleExecuteHandoff: () => Promise<void>;
}

export function ConfirmHandoffModal({
  confirmOpen, preview, canApply, selectedTicketCount, leaveStartDate, returnDate,
  selectedSpaceId, onClose, handleExecuteHandoff,
}: ConfirmHandoffModalProps) {
  return (
    <ModalTransition>
      {confirmOpen && preview && canApply ? (
        <Modal onClose={onClose}>
          <ModalHeader>
            <ModalTitle>Confirm Work Handoff Execution</ModalTitle>
          </ModalHeader>
          <ModalBody>
            <Stack space="space.150">
              <Text>
                You are about to execute a continuity handoff for{' '}
                <Strong>{preview.outgoingUser.displayName}</Strong> covering{' '}
                <Strong>{selectedTicketCount} selected Jira commitment(s)</Strong>.
              </Text>
              {leaveStartDate || returnDate ? (
                <Text>
                  Leave Window:{' '}
                  <Strong>{`${leaveStartDate || 'Immediate'} → ${returnDate || 'TBD'}`}</Strong>
                </Text>
              ) : null}
              <Text>Baton will automatically:</Text>
              <Text>• Reassign each selected issue to its confirmed backup owner</Text>
              <Text>• Post a structured Continuity Brief comment on each issue</Text>
              <Text>
                •{' '}
                {selectedSpaceId
                  ? 'Publish a living Confluence Handoff Dossier page'
                  : 'Record the Handoff Plan in Baton History (no Confluence space selected)'}
              </Text>
              <Text>• Log the Handoff Plan entity to Teamwork Graph &amp; Forge KVS</Text>
            </Stack>
          </ModalBody>
          <ModalFooter>
            <Button appearance="subtle" onClick={onClose}>
              Cancel
            </Button>
            <Button appearance="primary" onClick={handleExecuteHandoff}>
              Execute Handoff Now
            </Button>
          </ModalFooter>
        </Modal>
      ) : null}
    </ModalTransition>
  );
}
