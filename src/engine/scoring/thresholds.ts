import type { RiskThresholds } from '../types';

export function validThresholds({ urgencyDays, wipThreshold }: RiskThresholds): boolean {
  return Number.isInteger(urgencyDays) && urgencyDays >= 1 && urgencyDays <= 90 &&
    Number.isInteger(wipThreshold) && wipThreshold >= 1 && wipThreshold <= 100;
}
