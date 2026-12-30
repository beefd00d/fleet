import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import {
  addressFamilyLabels,
  addressFamilySchema,
  fleetSshPort,
  listPorts,
  type AddressFamily,
  type HostingKind,
} from '../../shared';
import type { Database, Reader } from '../database/connection';
import { machineAddress, snapshot, type machine } from '../database/schema';
import { describeAddress } from '../machines/addressScope';

type Machine = typeof machine.$inferSelect;

/** The row of `snapshot` that holds what the machine itself says about its lockdown. */
const snapshotKey = 'lockdown';

const lockdownStateSchema = z.object({
  /** The mark on the machine. Alone it does not make public SSH closed. */
  isLockedDown: z.boolean(),
  since: z.iso.datetime().nullable(),
  /** In which every public address was silent when Fleet asked it. An older version of Fleet did not keep this. */
  seenFamilies: z.array(addressFamilySchema).default([]),
  /** Ports that answered from outside although the machine is locked down. */
  openPorts: z.array(z.number().int()).default([]),
  /** Ports on which SSH listens and that the roles have not opened. */
  unexpectedPorts: z.array(z.number().int()).default([]),
  /** Rules of the firewall that let SSH in from elsewhere than the tailnet. */
  openings: z.array(z.string()).default([]),
  /** The last job stopped with a problem after it had begun, so what it found is not the whole answer. */
  hasCheckFailed: z.boolean().default(false),
});
export type LockdownState = z.infer<typeof lockdownStateSchema>;
export type NewLockdownState = z.input<typeof lockdownStateSchema>;

/** What a machine says about its own SSH server and firewall. Null is for what it did not say. */
export interface SshEvidence {
  /** Where SSH listens, except on the machine itself. */
  sshPorts: number[] | null;
  openings: { family: AddressFamily; rule: string; source: string | null }[] | null;
}
export interface DetectedLockdown extends SshEvidence {
  isLockedDown: boolean;
  since: string | null;
  /** The ports in the settings of the SSH server. */
  configuredPorts: number[];
}

/** At home a rule for a private network is the owner's way in from there. */
const isPrivateSource = (source: string | null) =>
  source !== null && describeAddress(source.split('/')[0] ?? '').scope === 'private';

/** What on the machine itself speaks against a closed SSH. Null when the machine did not say everything. */
export function findOpenings(
  { sshPorts, openings }: SshEvidence,
  hosting: HostingKind,
  expectedPorts: readonly number[] = [fleetSshPort],
): Pick<LockdownState, 'unexpectedPorts' | 'openings'> | null {
  if (!sshPorts || !openings) return null;
  return {
    unexpectedPorts: sshPorts.filter((port) => !expectedPorts.includes(port)),
    openings: openings
      .filter(({ source }) => !(hosting === 'home' && isPrivateSource(source)))
      .map(({ family, rule }) => `${addressFamilyLabels[family]}: ${rule}`),
  };
}

export const hiddenRuleAdvice =
  'A rule that Fleet did not find lets the internet in. "sudo ufw status" and /etc/ufw/before.rules on the machine can show it.';

/** What was found and what to do, as sentences, or null when nothing was. */
export function explainOpenings({ unexpectedPorts, openings }: Pick<LockdownState, 'unexpectedPorts' | 'openings'>) {
  const problems: string[] = [];
  if (unexpectedPorts.length > 0) {
    problems.push(
      `SSH also listens on ${listPorts(unexpectedPorts)}. To see the program that listens there, run on the machine: sudo ss -Hltnp. ` +
        'Turn it off, then close public SSH again.',
    );
  }
  if (openings.length > 0) {
    problems.push(
      `The firewall lets SSH in with these rules: ${openings.join('; ')}. Remove them where they were made, such as with ` +
        '"sudo ufw delete" or in /etc/ufw/before.rules and /etc/ufw/before6.rules, then close public SSH again.',
    );
  }
  return problems.length > 0 ? problems.join(' ') : null;
}

/** The addresses that a stranger can try. At home the public IPv4 address belongs to the router. */
export const listPublicAddresses = (database: Reader, { id, hosting }: Pick<Machine, 'id' | 'hosting'>) =>
  database
    .select({ address: machineAddress.address, family: machineAddress.family })
    .from(machineAddress)
    .where(
      and(eq(machineAddress.machineId, id), eq(machineAddress.scope, 'public'), eq(machineAddress.status, 'active')),
    )
    .all()
    .filter(({ family }) => hosting !== 'home' || family === 'ipv6');

const ofMachine = (machineId: string) => and(eq(snapshot.machineId, machineId), eq(snapshot.integration, snapshotKey));

export function saveLockdownState(
  database: Pick<Database, 'insert'>,
  machineId: string,
  payload: NewLockdownState,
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

/**
 * Saves what the machine says about itself. That never makes it closed, because nobody has looked from outside: a state
 * that was proven before stays as it is with its date, as long as the machine says nothing else.
 */
export function saveDetectedLockdown(
  database: Reader & Pick<Database, 'insert' | 'delete'>,
  { id, hosting }: Pick<Machine, 'id' | 'hosting'>,
  { isLockedDown, since, ...evidence }: DetectedLockdown,
  seenAt: Date,
) {
  if (!isLockedDown) {
    saveLockdownState(database, id, { isLockedDown, since }, seenAt);
    return;
  }
  const saved = readLockdownState(database, id);
  const known = saved?.isLockedDown && saved.since === since ? saved : null;
  const found = findOpenings(evidence, hosting);
  if (!found) {
    // A port that has answered stays open until somebody looks from outside again.
    if (!known?.openPorts.length) forgetLockdownState(database, id);
    return;
  }
  const hasFound = found.unexpectedPorts.length > 0 || found.openings.length > 0;
  const hadFound = known && (known.unexpectedPorts.length > 0 || known.openings.length > 0);
  if (known && !hasFound && !hadFound) return;
  const { openPorts = [], hasCheckFailed } = known ?? {};
  // Whatever lets SSH in now can have come after the last look from outside.
  saveLockdownState(database, id, { isLockedDown, since, openPorts, hasCheckFailed, ...found }, seenAt);
}
