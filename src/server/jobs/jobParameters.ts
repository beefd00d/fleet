import { z } from 'zod';
import { fingerprintSchema, idSchema } from '../../shared';

/** What `job.parameters` holds for every type. The host, port and user are in the row of `ssh_access`. Never a secret. */
export const jobParametersSchema = z.object({
  accessId: idSchema,
  /** The one that the owner confirmed for this setup. Reading a fingerprint has none. */
  fingerprint: fingerprintSchema.optional(),
  /** What reading a fingerprint found, when the machine had another host key before. */
  changedHostKey: z.string().optional(),
  /** The owner allowed a restart when public SSH is closed. */
  mayRestart: z.boolean().optional(),
  /** The user to turn off. */
  firstLogin: z.string().optional(),
});
export type JobParameters = z.infer<typeof jobParametersSchema>;
