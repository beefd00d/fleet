import { and, desc, eq } from 'drizzle-orm';
import type { HomeNetwork } from '../../shared';
import type { Reader } from '../database/connection';
import { job, machine, machineAddress } from '../database/schema';
import { jobParametersSchema } from '../jobs/jobParameters';
import { readLockdownState } from '../ssh/lockdownState';
import { privateIpv4NetworkOf } from './addressScope';

/**
 * The network that a machine at home is in, from which SSH stays open. Null for a rented machine, and while Fleet cannot tell:
 * nothing was detected yet, or the machine is in several networks and none of them has its primary address.
 */
export function findHomeNetwork(database: Reader, machineId: string): HomeNetwork | null {
  const candidates = database
    .select({ address: machineAddress.address, prefix: machineAddress.prefix, isPrimary: machineAddress.isPrimary })
    .from(machineAddress)
    .innerJoin(machine, eq(machineAddress.machineId, machine.id))
    .where(
      and(
        eq(machine.id, machineId),
        eq(machine.hosting, 'home'),
        eq(machineAddress.scope, 'lan'),
        eq(machineAddress.family, 'ipv4'),
        eq(machineAddress.status, 'active'),
      ),
    )
    .all()
    .flatMap(({ address, prefix, isPrimary }) => {
      const network = prefix === null ? null : privateIpv4NetworkOf(address, prefix);
      return network ? [{ network, address, isPrimary }] : [];
    });
  const chosen =
    candidates.find(({ isPrimary }) => isPrimary) ??
    (new Set(candidates.map(({ network }) => network)).size === 1 ? candidates[0] : undefined);
  return chosen ? { network: chosen.network, address: chosen.address } : null;
}

/** The network for which the owner last agreed that SSH stays open, while public SSH was closed. */
function findConfirmedNetwork(database: Reader, machineId: string): string | null {
  const last = database
    .select({ parameters: job.parameters })
    .from(job)
    .where(and(eq(job.machineId, machineId), eq(job.type, 'lock_down_machine'), eq(job.status, 'succeeded')))
    .orderBy(desc(job.finishedAt))
    .limit(1)
    .get();
  return jobParametersSchema.safeParse(last?.parameters).data?.homeNetwork ?? null;
}

/**
 * The home network that the roles are told. The firewall role removes the rule for any other one, which would cut off the home
 * network of a machine that is closed. So there the last one that the owner confirmed counts, whatever Fleet detects since.
 */
export function findNetworkForRoles(database: Reader, machineId: string): { network: string | null; isSafe: boolean } {
  const detected = findHomeNetwork(database, machineId)?.network ?? null;
  if (readLockdownState(database, machineId)?.isLockedDown === false) return { network: detected, isSafe: true };
  const network = findConfirmedNetwork(database, machineId) ?? detected;
  return { network, isSafe: network !== null };
}

export const unknownHomeNetworkProblem =
  'Fleet does not know the home network of this machine, so SSH from there would be closed too. It finds the network on the ' +
  'machine during a setup. With several, make the address in the right one the primary address, under Addresses. Only a private IPv4 network counts';
