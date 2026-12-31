import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '../../server/database/connection';
import type { WorkerSettings } from '../../server/settings';
import { canLogInAlone, findWayIn } from '../../server/ssh/access';
import { auditMilliseconds, auditScript, readAudit, type AuditSection } from '../setUpMachine/detectMachine';
import { asRoot, loginWithFleetKey } from '../setUpMachine/login';
import { runSsh, writeKnownSshFiles } from '../ssh';

export interface MachineReading {
  database: Database;
  settings: WorkerSettings;
  signal: AbortSignal;
  machineId: string;
}

const mostProblemCharacters = 300;
/** The machine decides what is in it, and it goes to the log and to a page. */
const lastLine = (text: string) => text.trim().split('\n').at(-1)?.slice(0, mostProblemCharacters);

/**
 * Logs in as a job does and runs fleet-audit, or one section of it. Without a job, a failure changes nothing that Fleet knows about the
 * login: a machine that restarts must not look like one that has to be set up again.
 */
export async function auditAlone(
  { database, settings, signal, machineId }: MachineReading,
  section?: AuditSection,
): Promise<{ audit: unknown } | { problem: string }> {
  const adminUser = settings.FLEET_ADMIN_USER;
  const access = findWayIn(database, machineId, adminUser);
  if (!access?.hostKey || !canLogInAlone(database, machineId, adminUser)) {
    return { problem: 'Fleet has no login that works there' };
  }
  const directory = mkdtempSync(join(tmpdir(), 'fleet-read-'));
  try {
    // Nothing here writes what the machine prints, except its last line below, and the keys never reach the machine.
    const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
    const { output, problems, hasTimedOut } = await runSsh({ directory, signal }, access, files, {
      command: asRoot,
      // The first line is the sudo password, which none of these logins needs.
      input: `\n${auditScript(settings, section)}`,
      loginWith: loginWithFleetKey,
      timeoutMilliseconds: auditMilliseconds,
    });
    if (hasTimedOut) return { problem: 'no answer in time' };
    const audit = readAudit(output);
    if (audit === undefined) return { problem: lastLine(problems) || lastLine(output) || 'no answer' };
    return { audit };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
