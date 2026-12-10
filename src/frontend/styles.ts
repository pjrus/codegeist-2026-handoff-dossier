import { xcss } from '@forge/react';
import { BusFactorStatus, RiskLevel } from '../engine/types';

export function riskAppearance(level: RiskLevel): 'removed' | 'moved' | 'inprogress' | 'success' {
  if (level === 'Critical') return 'removed';
  if (level === 'High') return 'moved';
  if (level === 'Medium') return 'inprogress';
  return 'success';
}

export function statusAppearance(status: BusFactorStatus): 'removed' | 'moved' | 'success' {
  if (status === 'Critical SPOF') return 'removed';
  if (status === 'Elevated') return 'moved';
  return 'success';
}

export const kpiNeutralStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'elevation.surface.raised',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border',
});

export const kpiDangerStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'color.background.danger',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border.danger',
});

export const kpiWarningStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'color.background.warning',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border.warning',
});

export const kpiInfoStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'color.background.information',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border.information',
});

export const kpiSuccessStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'color.background.success',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border.success',
});

export const studioContainerStyle = xcss({
  width: '100%',
  padding: 'space.300',
});

export const tabPanelContentStyle = xcss({
  width: '100%',
  paddingBlockStart: 'space.200',
});

export const sectionBoxStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'elevation.surface',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border',
});

export const cardRowStyle = xcss({
  width: '100%',
  padding: 'space.200',
  backgroundColor: 'elevation.surface.raised',
  borderRadius: 'radius.medium',
  borderWidth: 'border.width',
  borderStyle: 'solid',
  borderColor: 'color.border',
});

export const controlFieldStyle = xcss({
  width: '100%',
});

export const flushPressableStyle = xcss({
  backgroundColor: 'color.background.neutral.subtle',
  padding: 'space.0',
  textAlign: 'left',
  borderRadius: 'radius.small',
});
