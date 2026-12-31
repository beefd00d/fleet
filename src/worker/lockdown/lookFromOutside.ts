import { eq } from 'drizzle-orm';
import type { Database } from '../../server/database/connection';
import { machine } from '../../server/database/schema';
import {
  areSilentNow,
  listPublicAddresses,
  readLockdownState,
  saveAnswers,
  saveLockdownState,
  type PortSeenFromOutside,
  type PublicPort,
  type PublicTcpPort,
} from '../../server/ssh/lockdownState';
import { defaultSshPort, fleetSshPort } from '../../shared';
import { probePort, probeSshBanner } from '../ssh';

const sshPorts: readonly number[] = [defaultSshPort, fleetSshPort];

/** Of the ports that are open for another service, those on which an SSH server answers. */
export async function findSshBehind(
  addresses: ReturnType<typeof listPublicAddresses>,
  ports: PublicTcpPort[],
  signal: AbortSignal,
) {
  const asked = await Promise.all(
    addresses.flatMap(({ address: host, family }) =>
      ports.map(async ({ port }) => ({ host, family, port, isSsh: await probeSshBanner(host, port, signal) })),
    ),
  );
  return asked.filter(({ isSsh }) => isSsh).map(({ host, family, port }) => ({ host, family, port }));
}

/**
 * Asks every machine that is saved as locked down whether SSH answers from outside again, such as after fleet-restore-ssh or
 * "ufw disable" on the machine. It logs in nowhere. A refusal can have passed the firewall, so Fleet does not know then. Silence closes nothing, because it proves less than a check.
 */
export async function lookAtLockedMachines(database: Database, signal: AbortSignal) {
  const targets = database.select().from(machine).where(eq(machine.isCentral, false)).all();
  await Promise.all(
    targets.map(async (target) => {
      const before = readLockdownState(database, target.id);
      if (!before?.isLockedDown) return;
      const addresses = listPublicAddresses(database, target);
      const openPorts = new Set((await findSshBehind(addresses, before.publicPorts, signal)).map(({ port }) => port));
      const looked: PortSeenFromOutside[] = [];
      await Promise.all(
        addresses.flatMap(({ address: host }) =>
          [...new Set([...sshPorts, ...before.openPorts, ...before.refusedPorts.map(({ port }) => port)])].map(
            async (port) => {
              const answer = await probePort(host, port, signal);
              // Another one that is open can be another service by now.
              if (answer === 'open' && sshPorts.includes(port)) openPorts.add(port);
              looked.push({ host, port, answer });
            },
          ),
        ),
      );
      saveSshAnswers(database, target.id, before, { looked, openPorts: [...openPorts] });
    }),
  );
}

/** Brings what Fleet says about a machine that is saved as closed up to date with what answered from outside. */
export function saveSshAnswers(
  database: Database,
  machineId: string,
  { seenAt, ...state }: NonNullable<ReturnType<typeof readLockdownState>>,
  { looked, openPorts }: { looked: PortSeenFromOutside[]; openPorts: number[] },
) {
  const listPortsWith = (...answers: string[]): PublicPort[] =>
    looked.filter(({ answer }) => answers.includes(answer)).map(({ host, port }) => ({ host, port }));
  const answered = listPortsWith('open', 'refused');
  const refused = listPortsWith('refused');
  saveAnswers(database, machineId, { answered, lost: [] });
  // A job can have begun meanwhile, and what it finds is newer.
  if (readLockdownState(database, machineId)?.seenAt.getTime() !== seenAt.getTime()) return;
  if (openPorts.length + refused.length === 0) {
    // With the date of the last answer of the machine, because this look says nothing about the rest.
    if (areSilentNow(database, machineId, state, looked))
      saveLockdownState(database, machineId, { ...state, silentAt: new Date().toISOString() }, seenAt);
    return;
  }
  const isAnswering =
    openPorts.length > 0 || state.openPorts.length === 0 || refused.some(({ port }) => state.openPorts.includes(port));
  const refusedBefore = state.refusedPorts.filter(
    ({ host, port }) => !refused.some((other) => other.host === host && other.port === port),
  );
  saveLockdownState(database, machineId, {
    ...state,
    // A port that is refused says nothing about others that were open.
    silentAt: isAnswering ? null : state.silentAt,
    openPorts: [...new Set([...state.openPorts, ...openPorts])].sort((first, second) => first - second),
    refusedPorts: [...refusedBefore, ...refused],
  });
}
