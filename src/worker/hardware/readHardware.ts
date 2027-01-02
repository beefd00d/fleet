import { eq } from 'drizzle-orm';
import { saveResults } from '../../server/checks/saveResults';
import { readSubject } from '../../server/checks/subject';
import { machine } from '../../server/database/schema';
import { hasJobWorkedSince } from '../../server/detection/savedAudit';
import {
  hasSection,
  readKernelCursor,
  saveHardware,
  type HardwareSection,
} from '../../server/hardware/hardwareSnapshot';
import { describeError } from '../../server/log';
import { listCheckedMachines } from '../../server/machines/checkedMachines';
import type { TaskOutcome } from '../../server/schedules/schedules';
import { readCentralAudit } from '../../server/setup/centralFacts';
import { parseAudit, type Audit, type CheckKey } from '../../shared';
import { auditAlone, type MachineReading } from '../readMachine/auditAlone';

export const notChecked = 'Fleet no longer checks this machine';
const noOutside = { answers: [], problems: [], notChecked: [] };

export const isChecked = ({ database, machineId }: Pick<MachineReading, 'database' | 'machineId'>) =>
  listCheckedMachines(database).some(({ id }) => id === machineId);

/** Reads one section of fleet-audit, keeps it with what it was before, and judges the checks that depend on it. */
export async function readHardware(
  reading: MachineReading,
  section: HardwareSection,
  keys: readonly CheckKey[],
): Promise<TaskOutcome> {
  const { database, settings, machineId, signal } = reading;
  const startedAt = new Date();
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target || !isChecked(reading)) return { skipped: notChecked };
  if (target.isCentral && !settings.FLEET_AUDIT_DIRECTORY) {
    return { skipped: 'fleet-audit is not installed alongside this Fleet' };
  }
  const answer = await askMachine(reading, target.isCentral, section).catch((error: unknown) => {
    signal.throwIfAborted();
    return { problem: describeError(error) };
  });
  if ('audit' in answer && !hasSection(answer.audit, section)) {
    return {
      skipped: "The version of fleet-audit on this machine is too old for this. Run Fleet's installer there again",
    };
  }
  const outcome = database.transaction(
    (transaction) => {
      const current = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
      if (!current || !isChecked(reading)) return { skipped: notChecked };
      if (hasJobWorkedSince(transaction, machineId, startedAt)) {
        return { skipped: 'A job ran on the machine in the meantime' };
      }
      const now = 'problem' in answer ? new Date() : answer.seenAt;
      const saved =
        'problem' in answer ? { audit: answer } : saveHardware(transaction, current, section, { ...answer, now });
      const subject = readSubject(transaction, settings, {
        machine: current,
        outside: noOutside,
        now,
        ...saved,
      });
      saveResults(transaction, subject, { keys });
      return undefined;
    },
    { behavior: 'immediate' },
  );
  if (!outcome && 'problem' in answer) throw new Error(`${target.name}: ${answer.problem}`);
  return outcome;
}

async function askMachine(
  reading: MachineReading,
  isCentral: boolean,
  section: HardwareSection,
): Promise<{ audit: Audit; seenAt: Date; askedAfter?: string | null } | { problem: string }> {
  const { FLEET_AUDIT_DIRECTORY: directory } = reading.settings;
  const askedAfter = section === 'kernel' ? readKernelCursor(reading.database, reading.machineId) : null;
  // The central machine looks at itself once an hour, and Fleet reads that.
  const answer =
    isCentral && directory
      ? readCentralAudit(directory)
      : { ...(await auditAlone(reading, section, askedAfter)), seenAt: new Date(), askedAfter };
  if ('problem' in answer) return answer;
  const audit = parseAudit(answer.audit);
  return audit
    ? { ...answer, audit }
    : { problem: 'The output of fleet-audit has a format that this version of Fleet does not recognize' };
}
