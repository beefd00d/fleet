import { z } from 'zod';
import { idSchema, machineIdentifierSchema } from './formats';

export const previewNamesSchema = z.strictObject({
  machineId: idSchema,
  // Null for the names as a setup makes them now. Otherwise what a change to this identifier does.
  newIdentifier: machineIdentifierSchema.nullable(),
});

/** With one `conflict`, nothing at all is changed. */
export type RecordOutcome = 'create' | 'change' | 'remove' | 'stay' | 'conflict';

/** One record in DNS, before Fleet does anything. */
export interface PreviewedRecord {
  outcome: RecordOutcome;
  type: string;
  /** The whole name, with the domain. */
  name: string;
  /** Null when there is no such record. */
  present: string | null;
  /** What Fleet wants there. Null when it wants no such record. */
  wanted: string | null;
  /** Null when the outcome says it all. */
  explanation: string | null;
}

export type NamesPreview =
  | { state: 'planned'; records: PreviewedRecord[]; notes: string[] }
  /** No name is created or changed, for a good reason. */
  | { state: 'none'; reason: string }
  /** It would fail, and also later. */
  | { state: 'refused'; problem: string }
  /** The provider did not say what is there. The job asks again. */
  | { state: 'unknown'; problem: string };
