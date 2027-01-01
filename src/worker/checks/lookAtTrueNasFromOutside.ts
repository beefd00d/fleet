import { eq } from 'drizzle-orm';
import { listTrueNasSeenFromOutside } from '../../server/checks/judgedMachines';
import { endChecks } from '../../server/checks/endChecks';
import { saveResults } from '../../server/checks/saveResults';
import { readSubject } from '../../server/checks/subject';
import { machine } from '../../server/database/schema';
import type { TaskOutcome } from '../../server/schedules/schedules';
import { listPublicAddresses } from '../../server/ssh/lockdownState';
import { readTrueNasReading } from '../../server/trueNas/trueNasReading';
import { outsideCheckKeys, portsTriedFromOutside } from '../../shared';
import { usualPorts } from '../home/checkHomePorts';
import type { MachineReading } from '../readMachine/auditAlone';
import { lookFromOutside } from './lookFromOutside';

const alwaysTried = [...portsTriedFromOutside, ...usualPorts];

/**
 * The full check of a TrueNAS system: only which ports answer at its public addresses, because Fleet never logs in there. Without a list of
 * what listens on it, the usual ports and those of its apps are tried.
 */
export async function lookAtTrueNasFromOutside(
  reading: MachineReading,
  target: typeof machine.$inferSelect,
): Promise<TaskOutcome> {
  const { database, settings, machineId } = reading;
  const ports = (readTrueNasReading(database, machineId)?.data.apps ?? []).flatMap((app) => app.ports);
  const outside = await lookFromOutside(reading, target, ports, { portsAlways: alwaysTried });
  return database.transaction(
    (transaction): TaskOutcome => {
      const current = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
      if (!current || !listTrueNasSeenFromOutside(transaction).some(({ id }) => id === machineId)) {
        return { skipped: 'Fleet does not check this machine any more' };
      }
      // Only the owner enters and removes the addresses of such a machine.
      if (listPublicAddresses(transaction, current).length === 0) {
        endChecks(transaction, machineId, outsideCheckKeys);
        return undefined;
      }
      const subject = readSubject(transaction, settings, {
        machine: current,
        audit: { problem: 'Fleet never logs in to a TrueNAS system' },
        outside,
        isOnlyFromOutside: true,
        now: new Date(),
      });
      saveResults(transaction, subject, { keys: outsideCheckKeys });
      return undefined;
    },
    { behavior: 'immediate' },
  );
}
