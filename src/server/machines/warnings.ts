import { and, eq } from 'drizzle-orm';
import { findSetupExclusion, isProxmoxNode } from '../../shared';
import type { Reader } from '../database/connection';
import { machine, machineAddress, role, sshAccess } from '../database/schema';
import { listMachinesReachedFromOutside } from '../ssh/lockdownState';
import { listServiceWarnings } from '../services/serviceWarnings';
import { listMonitorWarnings } from '../uptime/readUptime';

/**
 * What Fleet has already seen going wrong on machines in use, by machine, as short sentences for the dashboard. The page
 * of the machine has the rest. Only from the database, because the dashboard asks for nothing.
 */
export function listWarnings(database: Reader): Map<string, string[]> {
  const warnings = new Map<string, string[]>();
  const warn = (machineId: string, text: string) => warnings.set(machineId, [...(warnings.get(machineId) ?? []), text]);

  const reached = new Map(
    listMachinesReachedFromOutside(database).map(({ machineId, isSilentNow }) => [machineId, isSilentNow]),
  );
  database
    .select({ id: machine.id, kind: machine.kind, mainRoleCode: role.code })
    .from(machine)
    .leftJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.isCentral, false))
    .all()
    // Fleet does not close SSH on the others, and their pages say nothing about it. See `readPublicSsh`.
    .filter(({ kind, mainRoleCode }) => !isProxmoxNode(mainRoleCode) && !findSetupExclusion(kind, mainRoleCode))
    .filter(({ id }) => reached.has(id))
    .forEach(({ id }) =>
      warn(
        id,
        reached.get(id) ? 'SSH was open to the internet, and no longer responds' : 'SSH is open to the internet',
      ),
    );

  const changed = database
    .select({ machineId: sshAccess.machineId })
    .from(sshAccess)
    // An address that the machine no longer has can belong to somebody else, who has another key.
    .innerJoin(
      machineAddress,
      and(
        eq(machineAddress.machineId, sshAccess.machineId),
        eq(machineAddress.address, sshAccess.host),
        eq(machineAddress.status, 'active'),
      ),
    )
    .where(eq(sshAccess.status, 'host_key_changed'))
    .all();
  new Set(changed.map(({ machineId }) => machineId)).forEach((id) =>
    warn(id, 'The fingerprint of its SSH server has changed'),
  );
  listMonitorWarnings(database).forEach(({ machineId, text }) => warn(machineId, text));
  listServiceWarnings(database).forEach(({ machineId, text }) => warn(machineId, text));
  return warnings;
}
