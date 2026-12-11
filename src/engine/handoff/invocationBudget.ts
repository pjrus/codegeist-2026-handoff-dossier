import { getAppContext } from '@forge/api';

const MIN_TICKET_TIME_MS = 6_000;

export function canStartHandoffWork(): boolean {
  return getAppContext().invocationRemainingTimeInMillis() > MIN_TICKET_TIME_MS;
}
