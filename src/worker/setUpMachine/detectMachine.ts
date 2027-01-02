import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { shellQuote } from '../../shared/shellQuote';
import { applyDetection } from '../../server/detection/applyDetection';
import type { WorkerSettings } from '../../server/settings';
import { StepFailure, type JobContext } from '../jobContext';
import { runAsRoot, type WayIn } from './login';

const auditFile = 'roles/audit/files/fleet-audit';
export const auditMilliseconds = 3 * 60_000;
const endOfProgram = 'END_OF_FLEET_AUDIT';

/** They ask every disk and the log of the kernel. A disk that hangs must not hold up what the rest of Fleet needs to know. */
const sectionsOfOwnTasks = ['kernel', 'health'] as const;
export type AuditSection = 'proxmox' | 'ssh' | 'firewall' | 'recovery' | (typeof sectionsOfOwnTasks)[number];

/** A shell command that runs fleet-audit with these fixed parameters. The program is its input. */
export function auditCommand({ FLEET_BOOTSTRAP_DIRECTORY }: WorkerSettings, parameters: string) {
  const program = readFileSync(join(FLEET_BOOTSTRAP_DIRECTORY, auditFile), 'utf8');
  return `python3 -IB -${parameters} <<'${endOfProgram}'\n${program}\n${endOfProgram}\n`;
}

/**
 * The shell script that runs fleet-audit, or one section of it. The program goes in through the connection, so this also
 * works before anything is installed, and always with the version that this Fleet knows. `-IB` as in its first line: nothing
 * in the folder of the user is loaded or written.
 */
export function auditScript(settings: WorkerSettings, section?: AuditSection, kernelCursor: string | null = null) {
  const goOn = kernelCursor === null ? '' : ` --kernel-after ${shellQuote(kernelCursor)}`;
  const parameters = section
    ? ` --section ${section}${goOn}`
    : sectionsOfOwnTasks.map((name) => ` --skip ${name}`).join('');
  return auditCommand(settings, parameters);
}

/** Undefined when it gave no answer. */
export function readAudit(output: string): unknown {
  try {
    // The last line, because some providers print a greeting.
    return JSON.parse(output.trim().split('\n').at(-1) ?? '');
  } catch {
    return undefined;
  }
}

/** Runs fleet-audit on the machine and gives its answer. */
export async function runAudit(context: JobContext, wayIn: WayIn): Promise<unknown> {
  const { output, problems } = await runAsRoot(context, wayIn, {
    script: auditScript(context.settings),
    timeoutMilliseconds: auditMilliseconds,
  });
  const audit = readAudit(output);
  if (audit === undefined) {
    throw new StepFailure(`fleet-audit returned nothing on the machine. ${problems.split('\n').at(-1) ?? ''}`);
  }
  return audit;
}

/** Saves what fleet-audit finds on the machine. */
export async function detectMachine(context: JobContext, wayIn: WayIn) {
  const { database, job, log } = context;
  const audit = await runAudit(context, wayIn);
  const result = applyDetection(database, { machineId: job.machineId ?? '', audit });
  if (!result.ok) throw new StepFailure(result.problem);
  log('Saved the hardware, the system and the addresses');
  result.changes.forEach(log);
  result.problems.forEach((problem) => log(`Not used: ${problem}`));
  return { areAddressesRead: result.areAddressesRead };
}
