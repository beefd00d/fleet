import { eq } from 'drizzle-orm';
import type { Reader } from '../database/connection';
import { machine, role } from '../database/schema';

/** The code of the main role, which `isProxmoxNode` and `isTrueNas` ask for. */
export const readMainRoleCode = (database: Reader, machineId: string): string | null =>
  database
    .select({ code: role.code })
    .from(machine)
    .innerJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.id, machineId))
    .get()?.code ?? null;
