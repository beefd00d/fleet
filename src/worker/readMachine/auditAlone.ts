import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Database } from '../../server/database/connection';
import type { WorkerSettings } from '../../server/settings';
import { canLogInAlone, findWayIn } from '../../server/ssh/access';
import { auditMilliseconds, auditScript, readAudit, type AuditSection } from '../setUpMachine/detectMachine';
import type { MachineRead } from '../../shared';
import { asRoot, loginWithFleetKey } from '../setUpMachine/login';
import { runSsh, writeKnownSshFiles } from '../ssh';

export interface MachineReading {
  database: Database;
  settings: WorkerSettings;
  signal: AbortSignal;
  machineId: string;
  /** Gets one entry for each login, for the diagnostics. */
  reads?: MachineRead[];
}

const mostProblemCharacters = 300;
/** The machine decides what is in it, and it goes to the log and to a page. */
const lastLine = (text: string) => text.trim().split('\n').at(-1)?.slice(0, mostProblemCharacters);

/**
 * Logs in as a job does and runs fleet-audit, or one section of it. Without a job, a failure changes nothing that Fleet knows about the
 * login: a machine that restarts must not look like one that has to be set up again.
 */
export async function auditAlone(
  { database, settings, signal, machineId, reads }: MachineReading,
  section?: AuditSection,
  kernelCursor: string | null = null,
): Promise<{ audit: unknown } | { problem: string }> {
  const adminUser = settings.FLEET_ADMIN_USER;
  const access = findWayIn(database, machineId, adminUser);
  if (!access?.hostKey || !canLogInAlone(database, machineId, adminUser)) {
    return { problem: 'Fleet has no working login there' };
  }
  const directory = mkdtempSync(join(tmpdir(), 'fleet-read-'));
  try {
    // Nothing here writes what the machine prints, except its last line below, and the keys never reach the machine.
    const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
    const startedAt = performance.now();
    const { output, problems, hasTimedOut, firstOutputAfter } = await runSsh({ directory, signal }, access, files, {
      command: asRoot,
      // The first line is the sudo password, which none of these logins needs. The empty line of `echo` marks the end of the login.
      input: `\necho\n${auditScript(settings, section, kernelCursor)}`,
      loginWith: loginWithFleetKey,
      timeoutMilliseconds: auditMilliseconds,
    });
    const total = performance.now() - startedAt;
    reads?.push({
      machineId,
      login: Math.round(firstOutputAfter ?? total),
      program: firstOutputAfter === null ? null : Math.round(total - firstOutputAfter),
      save: null,
      answerBytes: Buffer.byteLength(output.trim()),
    });
    if (hasTimedOut) return { problem: 'no response in time' };
    const audit = readAudit(output);
    if (audit === undefined) return { problem: lastLine(problems) || lastLine(output) || 'no response' };
    return { audit };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
