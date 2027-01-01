import { eq } from 'drizzle-orm';
import type { Reader, Transaction } from '../../server/database/connection';
import { machine } from '../../server/database/schema';
import { saveDetection } from '../../server/detection/applyDetection';
import { describeAudit } from '../../server/detection/describeAudit';
import { listTrueNasSeenFromOutside } from '../../server/checks/judgedMachines';
import { listPortsInUse } from '../../server/checks/judges/exposure';
import { hasJobWorkedSince, readSavedAudit, saveAudit } from '../../server/detection/savedAudit';
import { describeError, writeLog } from '../../server/log';
import { logProblems, readCentralAudit } from '../../server/setup/centralFacts';
import { saveClosedAgain } from '../../server/ssh/lockdownState';
import { listCheckedMachines } from '../../server/machines/checkedMachines';
import { requestTask, type TaskOutcome } from '../../server/schedules/schedules';
import { parseAudit } from '../../shared';
import { lookAtTrueNasFromOutside } from '../checks/lookAtTrueNasFromOutside';
import { lookFromOutside, toPortSeen } from '../checks/lookFromOutside';
import { auditAlone, type MachineReading } from './auditAlone';
import type { AuditReader } from './auditReader';
import { checksReader } from './readers/checks';
import { firewallReader } from './readers/firewall';
import { systemDetailsReader } from './readers/systemDetails';
import { updatesReader } from './readers/updates';

/** The checks come last, because they can use what the others have saved. */
const readers: Readonly<Record<string, AuditReader>> = {
  systemDetails: systemDetailsReader,
  firewall: firewallReader,
  updates: updatesReader,
  checks: checksReader,
};

type Machine = typeof machine.$inferSelect;

const unknownForm = 'The answer of fleet-audit has a format that this version of Fleet does not recognize';
const notChecked = 'Fleet no longer checks this machine';
const jobWorked = 'A job ran on the machine in the meantime. Fleet checks again when it has finished';

/**
 * Runs fleet-audit on one machine without a job, and saves the answer with everything that Fleet takes from it. Fleet does not log in to
 * its own machine, whose timer leaves the answer in a file. A TrueNAS system is only looked at from outside. Throws when there is no answer.
 */
export async function readMachine(reading: MachineReading): Promise<TaskOutcome> {
  const { database, settings, machineId, signal } = reading;
  const startedAt = new Date();
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (target && listTrueNasSeenFromOutside(database).some(({ id }) => id === machineId)) {
    return lookAtTrueNasFromOutside(reading, target);
  }
  if (!target || !isChecked(database, machineId)) return { skipped: notChecked };
  if (target.isCentral && !settings.FLEET_AUDIT_DIRECTORY) {
    return { skipped: 'fleet-audit is not installed alongside this Fleet' };
  }
  let answer: { audit: unknown; seenAt: Date } | { problem: string };
  try {
    answer = await askMachine(reading, target);
  } catch (error) {
    signal.throwIfAborted();
    answer = { problem: describeError(error) };
  }
  const audit = 'audit' in answer ? parseAudit(answer.audit) : null;
  const detection = audit && describeAudit(audit);

  // The look from outside can add a login on another machine after this one.
  const read = reading.reads?.at(-1);
  const problem = 'problem' in answer ? answer.problem : unknownForm;
  // Also when the machine does not answer Fleet, because everybody else may still reach it.
  const known = audit ?? readSavedAudit(database, machineId)?.audit;
  const outside = await lookFromOutside(reading, target, known ? listPortsInUse(known) : []);
  const savingFrom = performance.now();
  const outcome = database.transaction(
    (transaction): TaskOutcome => {
      // Asked in the same step that saves, so that no job can start in between.
      if (hasJobWorkedSince(transaction, machineId, startedAt)) {
        // Not every job asks for a check when it ends, and this one can have been asked for.
        requestTask(transaction, { taskKey: 'full_check', machineId, actor: 'fleet' });
        return { skipped: jobWorked };
      }
      const current = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
      if (!current || !isChecked(transaction, machineId)) return { skipped: notChecked };
      if (!audit || !detection || !('seenAt' in answer)) {
        callReaders(transaction, (reader, inner) =>
          reader.fail?.(inner, { machine: current, problem, failedAt: new Date(), outside, settings }),
        );
        return undefined;
      }
      const { seenAt } = answer;
      saveAudit(transaction, machineId, audit, seenAt);
      logProblems(saveDetection(transaction, current, detection, seenAt));
      if (detection.lockdown && !current.isCentral) {
        saveClosedAgain(transaction, current, detection.lockdown, outside.answers.map(toPortSeen), seenAt);
      }
      callReaders(transaction, (reader, inner) =>
        reader.read(inner, { machine: current, audit, seenAt, outside, settings }),
      );
      return undefined;
    },
    { behavior: 'immediate' },
  );
  if (read && !outcome && detection) read.save = Math.round(performance.now() - savingFrom);
  if (!outcome && !detection) throw new Error(`${target.name}: ${problem}`);
  return outcome;
}

const isChecked = (database: Reader, machineId: string) =>
  listCheckedMachines(database).some(({ id }) => id === machineId);

async function askMachine(reading: MachineReading, { isCentral }: Machine) {
  const { FLEET_AUDIT_DIRECTORY: directory } = reading.settings;
  if (isCentral && directory) return readCentralAudit(directory);
  const answer = await auditAlone(reading);
  // Not the time that the machine gives, because its clock can be wrong.
  return 'audit' in answer ? { ...answer, seenAt: new Date() } : answer;
}

/** Each in a step of its own, so that a fault in one does not cost the audit or the others. */
function callReaders(transaction: Transaction, call: (reader: AuditReader, inner: Transaction) => void) {
  for (const [name, reader] of Object.entries(readers)) {
    try {
      transaction.transaction((inner) => call(reader, inner));
    } catch (error) {
      writeLog('error', 'A part of an audit could not be used', { reader: name, error: describeError(error) });
    }
  }
}
