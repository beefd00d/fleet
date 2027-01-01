import { and, desc, eq, isNotNull } from 'drizzle-orm';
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

export const unknownHomeNetworkProblem =
  'Fleet does not know the home network of this machine, so SSH from there would be closed too. It finds the network on the ' +
  'machine during a setup. If there are several, make the address in the right network the primary address on the Addresses tab. Only a private IPv4 network counts';

const unfinishedLockdownProblem =
  'The last attempt to close public SSH on this machine did not finish properly, so Fleet does not know which home network can still ' +
  `reach SSH. On the machine's page, first press "Close public SSH" or "Check it now", whichever is shown`;

/** The lockdown that began last, of all or only of those that succeeded. */
const findLastLockdown = (database: Reader, machineId: string, status?: 'succeeded') => {
  const last = database
    .select({ parameters: job.parameters })
    .from(job)
    .where(
      and(
        eq(job.machineId, machineId),
        eq(job.type, 'lock_down_machine'),
        isNotNull(job.startedAt),
        status && eq(job.status, status),
      ),
    )
    .orderBy(desc(job.startedAt))
    .limit(1)
    .get();
  return last && { homeNetwork: jobParametersSchema.safeParse(last.parameters).data?.homeNetwork ?? null };
};

/**
 * The home network that the roles are told, and why they must not run, or null. The firewall role removes the rule for any
 * other network, which would cut off the home network of a machine that is closed. So there the last one that the owner
 * confirmed counts, whatever Fleet detects since.
 */
export function findNetworkForRoles(
  database: Reader,
  machineId: string,
): { network: string | null; problem: string | null } {
  const detected = findHomeNetwork(database, machineId)?.network ?? null;
  if (readLockdownState(database, machineId)?.isLockedDown === false) return { network: detected, problem: null };
  const confirmed = findLastLockdown(database, machineId, 'succeeded')?.homeNetwork ?? null;
  const last = findLastLockdown(database, machineId);
  // One that was cancelled or cut off can have changed the rule for good, or the machine has undone it.
  if (last && last.homeNetwork !== confirmed) return { network: null, problem: unfinishedLockdownProblem };
  const network = confirmed ?? detected;
  return { network, problem: network === null ? unknownHomeNetworkProblem : null };
}
