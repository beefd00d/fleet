import { and, desc, eq } from 'drizzle-orm';
import type { z } from 'zod';
import type { SystemSection } from '../../shared';
import type { Reader } from '../database/connection';
import { systemDetails } from '../database/schema';

/** What a machine reported when it was last looked at. Null when it never did, or in a form that is no longer known. */
export function readSection<Data>(
  database: Reader,
  machineId: string,
  section: SystemSection,
  schema: z.ZodType<Data>,
): { data: Data; seenAt: Date } | null {
  const latest = database
    .select({ data: systemDetails.data, seenAt: systemDetails.lastSeenAt })
    .from(systemDetails)
    .where(and(eq(systemDetails.machineId, machineId), eq(systemDetails.section, section)))
    .orderBy(desc(systemDetails.lastSeenAt), desc(systemDetails.firstSeenAt))
    .limit(1)
    .get();
  const { success, data } = schema.safeParse(latest?.data);
  return latest && success ? { data, seenAt: latest.seenAt } : null;
}
