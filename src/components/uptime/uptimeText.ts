import type { MonitorState, ShownPlace } from '../../shared';

export const stateLooks: Readonly<Record<MonitorState, { label: string; color: string }>> = {
  up: { label: 'Up', color: 'green' },
  partial: { label: 'Partial', color: 'orange' },
  down: { label: 'Down', color: 'red' },
  unknown: { label: 'Unknown', color: 'default' },
};

export const placeLooks: Readonly<Record<ShownPlace['state'], { label: string; color: string }>> = {
  ok: { label: 'Works', color: 'green' },
  failed: { label: 'Fails', color: 'red' },
  unknown: { label: 'Could not check', color: 'default' },
  excluded: { label: 'Cannot check', color: 'default' },
};

/** The key is the number of hours. */
export const pauseChoices = [
  { key: '1', label: 'For 1 hour' },
  { key: '4', label: 'For 4 hours' },
  { key: '24', label: 'For 1 day' },
  { key: '168', label: 'For 7 days' },
];

export const dayLabels: Readonly<Record<number, string>> = { 1: '24 hours', 7: '7 days', 30: '30 days', 90: '90 days' };
