import { and, eq, inArray } from 'drizzle-orm';
import { outsideCheckKeys } from '../../shared';
import type { Reader } from '../database/connection';
import { checkResult } from '../database/schema';
import { listCheckedMachines } from '../machines/checkedMachines';
import { listPublicAddresses } from '../ssh/lockdownState';
import { listTrueNasMachines } from '../trueNas/trueNasSnapshot';

/** All machines with results: those that Fleet logs in to, and TrueNAS systems, which Fleet knows only from Pulse and from outside. */
export const listJudgedMachines = (database: Reader): { id: string; name: string | null }[] => [
  ...listCheckedMachines(database).map(({ id, name }) => ({ id, name })),
  ...listTrueNasMachines(database).map(({ id, name }) => ({ id, name })),
];

/**
 * The TrueNAS systems with a public address, which are tried from outside as often as the full check runs. Also one that had an address, so
 * that its last findings end.
 */
export const listTrueNasSeenFromOutside = (database: Reader) =>
  listTrueNasMachines(database).filter(
    (target) =>
      listPublicAddresses(database, target).length > 0 ||
      database
        .select({ id: checkResult.id })
        .from(checkResult)
        .where(and(eq(checkResult.machineId, target.id), inArray(checkResult.checkKey, outsideCheckKeys)))
        .get() !== undefined,
  );
