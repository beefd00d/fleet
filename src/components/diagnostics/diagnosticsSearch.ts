import { z } from 'zod';
import { diagnosticsRequestSchema, type DiagnosticsRequest } from '../../shared';

const { view, period, machine, work, perMachine } = diagnosticsRequestSchema.shape;

/** Kept in the address of the page, so that a filtered list can be a bookmark and survives going back. */
export const diagnosticsSearchSchema = z.object({
  view: view.optional().catch(undefined),
  period: period.optional().catch(undefined),
  machine: machine.unwrap().optional().catch(undefined),
  work: work.unwrap().optional().catch(undefined),
  perMachine: perMachine.optional().catch(undefined),
});
export type DiagnosticsSearch = z.infer<typeof diagnosticsSearchSchema>;

export const toRequest = (search: DiagnosticsSearch): DiagnosticsRequest => ({
  view: search.view ?? 'tasks',
  period: search.period ?? 'week',
  perMachine: search.perMachine ?? false,
  machine: search.machine ?? null,
  work: search.work ?? null,
});
