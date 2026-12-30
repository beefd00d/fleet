import { z } from 'zod';
import { idSchema } from '../../shared';

/** What `job.parameters` holds for every type. The host, port and user are in the row of `ssh_access`. Never a secret. */
export const jobParametersSchema = z.object({ accessId: idSchema });
export type JobParameters = z.infer<typeof jobParametersSchema>;
