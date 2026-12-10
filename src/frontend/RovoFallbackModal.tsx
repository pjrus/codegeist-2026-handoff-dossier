import React from 'react';
import {
  Button,
  Modal,
  ModalBody,
  ModalFooter,
  ModalHeader,
  ModalTitle,
  ModalTransition,
  SectionMessage,
  Stack,
  Strong,
  Text,
} from '@forge/react';

interface RovoFallbackModalProps {
  isOpen: boolean;
  title: string;
  onClose: () => void;
  infoTitle?: string;
  infoBody?: React.ReactNode;
  promptLabel?: string;
  content: string;
  footerNote?: string;
  closeLabel?: string;
}

export const RovoFallbackModal: React.FC<RovoFallbackModalProps> = ({
  isOpen,
  title,
  onClose,
  infoTitle = 'Rovo Chat Sidebar Not Active on This Site',
  infoBody,
  promptLabel,
  content,
  footerNote,
  closeLabel = 'Got It',
}) => (
  <ModalTransition>
    {isOpen ? (
      <Modal onClose={onClose}>
        <ModalHeader>
          <ModalTitle>{title}</ModalTitle>
        </ModalHeader>
        <ModalBody>
          <Stack space="space.150">
            <SectionMessage appearance="information" title={infoTitle}>
              {infoBody ?? (
                <Text>
                  Copy this prompt into Rovo Chat once enabled in Atlassian Admin:
                </Text>
              )}
            </SectionMessage>
            {promptLabel ? (
              <Text>
                <Strong>{promptLabel}</Strong>
              </Text>
            ) : null}
            <Text>{content}</Text>
            {footerNote ? <Text>{footerNote}</Text> : null}
          </Stack>
        </ModalBody>
        <ModalFooter>
          <Button appearance="primary" onClick={onClose}>
            {closeLabel}
          </Button>
        </ModalFooter>
      </Modal>
    ) : null}
  </ModalTransition>
);
