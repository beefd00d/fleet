import { z } from 'zod';
import { fingerprintSchema, idSchema } from '../../shared';

/** What `job.parameters` holds for every type. The host, port and user are in the row of `ssh_access`. Never a secret. */
export const jobParametersSchema = z.object({
  accessId: idSchema,
  /** The one that the owner confirmed for this setup. Reading a fingerprint has none. */
  fingerprint: fingerprintSchema.optional(),
});
export type JobParameters = z.infer<typeof jobParametersSchema>;
