import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyDetection } from '../../server/detection/applyDetection';
import { StepFailure, type JobContext } from '../jobContext';
import { runAsRoot, type WayIn } from './login';

const auditFile = 'roles/audit/files/fleet-audit';
const auditMilliseconds = 3 * 60_000;
const endOfProgram = 'END_OF_FLEET_AUDIT';

/**
 * Runs fleet-audit on the machine and saves what it finds. The program goes in through the connection, so this also works
 * before anything is installed, and always with the version that this Fleet knows. `-IB` as in its first line: nothing in the
 * folder of the user is loaded or written.
 */
export async function detectMachine(context: JobContext, wayIn: WayIn) {
  const { database, settings, job, log } = context;
  const program = readFileSync(join(settings.FLEET_BOOTSTRAP_DIRECTORY, auditFile), 'utf8');
  const { output, problems } = await runAsRoot(context, wayIn, {
    script: `python3 -IB - <<'${endOfProgram}'\n${program}\n${endOfProgram}\n`,
    timeoutMilliseconds: auditMilliseconds,
  });
  let audit: unknown;
  try {
    // The last line, because some providers print a greeting.
    audit = JSON.parse(output.trim().split('\n').at(-1) ?? '');
  } catch {
    throw new StepFailure(`fleet-audit gave no answer on the machine. ${problems.split('\n').at(-1) ?? ''}`);
  }
  const result = applyDetection(database, { machineId: job.machineId ?? '', audit });
  if (!result.ok) throw new StepFailure(result.problem);
  log('Saved the hardware, the system and the addresses');
  result.changes.forEach(log);
  result.problems.forEach((problem) => log(`Not used: ${problem}`));
  return { areAddressesRead: result.areAddressesRead };
}
