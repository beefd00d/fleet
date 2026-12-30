import { eq } from 'drizzle-orm';
import type { Database } from '../../server/database/connection';
import { machine } from '../../server/database/schema';
import {
  listPublicAddresses,
  readLockdownState,
  saveAnswers,
  saveLockdownState,
  type PublicPort,
  type PublicTcpPort,
} from '../../server/ssh/lockdownState';
import { defaultSshPort, fleetSshPort } from '../../shared';
import { hasAnswered, probePort, probeSshBanner } from '../ssh';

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
 * "ufw disable" on the machine. It logs in nowhere. A refusal has passed the firewall, so nothing is closed then. Silence changes nothing, because it proves less than a check.
 */
export async function lookAtLockedMachines(database: Database, signal: AbortSignal) {
  const targets = database.select().from(machine).where(eq(machine.isCentral, false)).all();
  await Promise.all(
    targets.map(async (target) => {
      const before = readLockdownState(database, target.id);
      if (!before?.isLockedDown) return;
      const addresses = listPublicAddresses(database, target);
      const openPorts = new Set((await findSshBehind(addresses, before.publicPorts, signal)).map(({ port }) => port));
      const answered: PublicPort[] = [];
      const refused: string[] = [];
      await Promise.all(
        addresses.flatMap(({ address: host }) =>
          [defaultSshPort, fleetSshPort].map(async (port) => {
            const answer = await probePort(host, port, signal);
            if (answer === 'open') openPorts.add(port);
            if (answer === 'refused') refused.push(`port ${port} of ${host}`);
            if (hasAnswered(answer)) answered.push({ host, port });
          }),
        ),
      );
      saveAnswers(database, target.id, { answered, lost: [] });
      const { seenAt, ...state } = before;
      // A job can have begun meanwhile, and what it finds is newer.
      if (
        openPorts.size + refused.length === 0 ||
        readLockdownState(database, target.id)?.seenAt.getTime() !== seenAt.getTime()
      )
        return;
      const ports = [...new Set([...state.openPorts, ...openPorts])].sort((first, second) => first - second);
      saveLockdownState(database, target.id, {
        ...state,
        openPorts: ports,
        failure:
          refused.length > 0
            ? `Connections from outside to ${refused.sort().join(' and ')} are refused, so the firewall lets them through.`
            : state.failure,
      });
    }),
  );
}
