import { and, eq, inArray } from 'drizzle-orm';
import { homePortsCheckKey, outsideCheckKeys } from '../../shared';
import type { Reader } from '../database/connection';
import { checkResult, machine } from '../database/schema';
import { listCheckedMachines, listSftpStorage } from '../machines/checkedMachines';
import { listPublicAddresses } from '../ssh/lockdownState';
import { listTrueNasMachines } from '../trueNas/trueNasSnapshot';

/** All machines with results: those that Fleet logs in to, SFTP storage, and TrueNAS systems, which Fleet knows only from Pulse and from outside. */
export const listJudgedMachines = (database: Reader): { id: string; name: string | null }[] => [
  ...[...listCheckedMachines(database), ...listSftpStorage(database)].map(({ id, name }) => ({ id, name })),
  ...listTrueNasMachines(database).map(({ id, name }) => ({ id, name })),
];

/** Home gateways with a result about the open ports of their home, which they can have taken over before Fleet has set them up. */
export const listGatewaysWithHomePorts = (database: Reader) =>
  database
    .select({ id: machine.id, name: machine.name })
    .from(machine)
    .innerJoin(checkResult, eq(checkResult.machineId, machine.id))
    .where(and(eq(machine.isHomeGateway, true), eq(checkResult.checkKey, homePortsCheckKey)))
    .all();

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
