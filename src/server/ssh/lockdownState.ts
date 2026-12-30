import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, Reader } from '../database/connection';
import { snapshot } from '../database/schema';

/** The row of `snapshot` that holds what the machine itself says about its lockdown. */
const snapshotKey = 'lockdown';

const lockdownStateSchema = z.object({ isLockedDown: z.boolean(), since: z.iso.datetime().nullable() });
export type LockdownState = z.infer<typeof lockdownStateSchema>;

const ofMachine = (machineId: string) => and(eq(snapshot.machineId, machineId), eq(snapshot.integration, snapshotKey));

export function saveLockdownState(
  database: Pick<Database, 'insert'>,
  machineId: string,
  payload: LockdownState,
  fetchedAt = new Date(),
) {
  const values = { payload: { ...payload }, fetchedAt };
  database
    .insert(snapshot)
    .values({ machineId, integration: snapshotKey, ...values })
    .onConflictDoUpdate({ target: [snapshot.machineId, snapshot.integration], set: values })
    .run();
}

/** Null when the machine has not said it yet, or something was changed and its answer did not arrive. */
export function readLockdownState(database: Reader, machineId: string): (LockdownState & { seenAt: Date }) | null {
  const row = database
    .select({ payload: snapshot.payload, seenAt: snapshot.fetchedAt })
    .from(snapshot)
    .where(ofMachine(machineId))
    .get();
  const state = lockdownStateSchema.safeParse(row?.payload).data;
  return row && state ? { ...state, seenAt: row.seenAt } : null;
}

export const forgetLockdownState = (database: Pick<Database, 'delete'>, machineId: string) =>
  database.delete(snapshot).where(ofMachine(machineId)).run();
