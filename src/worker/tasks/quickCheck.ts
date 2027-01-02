import { eq } from 'drizzle-orm';
import { listPortsWithSsh } from '../../server/checks/judges/ssh';
import { quickCheckKeys, saveResults } from '../../server/checks/saveResults';
import { readSubject } from '../../server/checks/subject';
import { machine } from '../../server/database/schema';
import { hasJobWorkedSince } from '../../server/detection/savedAudit';
import { describeError } from '../../server/log';
import { listCheckedMachines } from '../../server/machines/checkedMachines';
import { readMainRoleCode } from '../../server/machines/mainRole';
import { readCentralAudit } from '../../server/setup/centralFacts';
import { readPublicSshHistory } from '../../server/ssh/publicSshHistory';
import { defaultSshPort, fleetSshPort, isProxmoxNode, parseAudit, type Audit } from '../../shared';
import { lookFromOutside } from '../checks/lookFromOutside';
import { auditAlone, type MachineReading } from '../readMachine/auditAlone';
import type { MachineTask } from './task';

const notChecked = 'Fleet no longer checks this machine';

/** Whether public SSH is closed and the firewall is on. Reads only those two parts of the machine, and saves only those two checks. */
export const quickCheck: MachineTask = async (reading) => {
  const { database, settings, machineId, signal } = reading;
  const startedAt = new Date();
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target || !isChecked(reading)) return { skipped: notChecked };
  if (target.isCentral && !settings.FLEET_AUDIT_DIRECTORY) {
    return { skipped: 'fleet-audit is not installed alongside this Fleet' };
  }
  const answer = await askMachine(reading, target).catch((error: unknown) => {
    signal.throwIfAborted();
    return { problem: describeError(error) };
  });
  const outside = await lookFromOutside(reading, target, 'problem' in answer ? [] : listPortsWithSsh(answer.audit), {
    portsAlways: [defaultSshPort, fleetSshPort],
  });
  const outcome = database.transaction(
    (transaction) => {
      const current = transaction.select().from(machine).where(eq(machine.id, machineId)).get();
      if (!current || !isChecked(reading)) return { skipped: notChecked };
      // The full check that follows each job looks at the same.
      if (hasJobWorkedSince(transaction, machineId, startedAt)) {
        return { skipped: 'A job ran on the machine in the meantime' };
      }
      const now = 'problem' in answer ? new Date() : answer.seenAt;
      const audit = 'problem' in answer ? answer : answer.audit;
      const subject = readSubject(transaction, settings, { machine: current, audit, outside, now });
      saveResults(transaction, subject, { keys: quickCheckKeys });
      return undefined;
    },
    { behavior: 'immediate' },
  );
  if (!outcome && 'problem' in answer) throw new Error(`${target.name}: ${answer.problem}`);
  return outcome;
};

const isChecked = ({ database, machineId }: MachineReading) =>
  listCheckedMachines(database).some(({ id }) => id === machineId);

/** The mark of a lockdown is in `recovery`. It says whether an open SSH is a change or an unfinished setup. */
const listSections = ({ isNode, isHistoryKnown }: { isNode: boolean; isHistoryKnown: boolean }) => {
  if (isNode) return ['ssh', 'firewall', 'proxmox'] as const;
  return isHistoryKnown ? (['ssh', 'firewall'] as const) : (['ssh', 'firewall', 'recovery'] as const);
};

async function askMachine(
  reading: MachineReading,
  { isCentral }: typeof machine.$inferSelect,
): Promise<{ audit: Audit; seenAt: Date } | { problem: string }> {
  const { FLEET_AUDIT_DIRECTORY: directory } = reading.settings;
  const unknownForm = {
    problem: 'The output of fleet-audit has a format that this version of Fleet does not recognize',
  };
  if (isCentral && directory) {
    const { audit, seenAt } = readCentralAudit(directory);
    const parsed = parseAudit(audit);
    return parsed ? { audit: parsed, seenAt } : unknownForm;
  }
  const isNode = isProxmoxNode(readMainRoleCode(reading.database, reading.machineId));
  const history = readPublicSshHistory(reading.database, reading.machineId);
  const isHistoryKnown = history === 'closed_before' || history === 'never_closed';
  const audits: Audit[] = [];
  // One after the other, because fleet-audit takes one section at a time.
  for (const section of listSections({ isNode, isHistoryKnown })) {
    const answer = await auditAlone(reading, section);
    if ('problem' in answer) {
      // The checks need the others. Without this one Fleet takes public SSH for closed before.
      if (section === 'recovery') break;
      return answer;
    }
    const audit = parseAudit(answer.audit);
    if (!audit) return unknownForm;
    audits.push(audit);
  }
  const [first] = audits;
  if (!first) return unknownForm;
  const sections = Object.assign({}, ...audits.map((audit) => audit.sections)) as Audit['sections'];
  return { audit: { ...first, sections }, seenAt: new Date() };
}
