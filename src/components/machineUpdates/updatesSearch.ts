import { z } from 'zod';
import { countSecurityUpdates, type MachineUpdatesRow } from '../../shared';

const updateFilterKeys = ['attention', 'security', 'other', 'restart', 'support', 'behind', 'unknown'] as const;
export type UpdateFilter = (typeof updateFilterKeys)[number];

export const updateFilters: Record<UpdateFilter, { label: string; fits: (row: MachineUpdatesRow) => boolean }> = {
  attention: { label: 'Critical or warning', fits: ({ reasons }) => reasons.length > 0 },
  security: { label: 'Security updates wait', fits: ({ waiting }) => (countSecurityUpdates(waiting) ?? 0) > 0 },
  other: { label: 'Other updates wait', fits: ({ waiting }) => (waiting?.other ?? 0) > 0 },
  restart: { label: 'Restart needed', fits: ({ restartNeeded }) => restartNeeded === true },
  support: {
    label: 'Support ended or ends soon',
    fits: ({ supportState }) => supportState === 'ended' || supportState === 'ends_soon',
  },
  behind: { label: 'Schedule not applied yet', fits: ({ notApplied }) => notApplied !== null },
  unknown: { label: 'Not known what waits', fits: ({ waiting }) => countSecurityUpdates(waiting) === null },
};

/** Kept in the address of the page, so that the dashboard can link to a filtered list and going back keeps it. */
export const updatesSearchSchema = z.object({ show: z.enum(updateFilterKeys).optional().catch(undefined) });
