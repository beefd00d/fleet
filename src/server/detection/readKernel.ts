import { and, desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Reader } from '../database/connection';
import { systemDetails } from '../database/schema';

const systemSchema = z.object({ kernel: z.string() });

/** The kernel that ran when the machine was last looked at. It is only in the system details. */
export function readKernel(database: Reader, machineId: string): string | null {
  const latest = database
    .select({ data: systemDetails.data })
    .from(systemDetails)
    .where(and(eq(systemDetails.machineId, machineId), eq(systemDetails.section, 'system')))
    .orderBy(desc(systemDetails.lastSeenAt))
    .limit(1)
    .get();
  return systemSchema.safeParse(latest?.data).data?.kernel ?? null;
}
