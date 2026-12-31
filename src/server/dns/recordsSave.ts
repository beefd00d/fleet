import { z } from 'zod';
import { idSchema } from '../../shared';
import { savedRecordSchema } from './savedRecord';

/** One record that a job changes. It is decided before the job is queued, from what the owner saw. */
const plannedChangeSchema = z.object({
  domainId: idSchema,
  /** The row in `dns_record`. A new record has its ID already, so that a job that runs again knows it. */
  recordId: idSchema,
  /** What was at the provider when the owner decided. Null when there was no such record. */
  seen: savedRecordSchema.nullable(),
  /** What Fleet had saved then. Another decision about the record in between ends this one. Null without a row. */
  saved: savedRecordSchema.nullable(),
  /** The record was not managed by Fleet then. Only deleting it is possible. */
  isForeign: z.boolean().optional(),
  /** Null to delete it. */
  after: savedRecordSchema.nullable(),
});
export type PlannedChange = z.infer<typeof plannedChangeSchema>;

/** Everything that the owner saved at once. It is undone at once too. */
export const recordsSaveSchema = z.object({
  saveId: idSchema,
  reason: z.string(),
  actor: z.string(),
  changes: z.array(plannedChangeSchema),
  /** It has every A and AAAA record of its names. One that was added since makes it out of date. */
  coversNames: z.boolean().optional(),
  /** It writes the new addresses of machines. One that is not the right one any more when the job runs is not written. */
  followsAddresses: z.boolean().optional(),
  /** The save that this one puts back. */
  undoes: idSchema.optional(),
});
export type RecordsSave = z.infer<typeof recordsSaveSchema>;
