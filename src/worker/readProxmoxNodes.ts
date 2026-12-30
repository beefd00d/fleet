import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { and, eq } from 'drizzle-orm';
import type { Database } from '../server/database/connection';
import { machine, role } from '../server/database/schema';
import { applyDetection } from '../server/detection/applyDetection';
import type { WorkerSettings } from '../server/settings';
import { canLogInAlone, findWayIn } from '../server/ssh/access';
import { isProxmoxNode } from '../shared';
import { asRoot, loginWithFleetKey } from './setUpMachine/login';
import { auditMilliseconds, auditScript, readAudit } from './setUpMachine/detectMachine';
import { runSsh, writeKnownSshFiles } from './ssh';

/**
 * Asks every node that is set up for its version, storage and guests. It logs in as a job does, but a failure changes
 * nothing that Fleet knows about the login: a node that restarts must not look like one that has to be set up again.
 */
export async function readProxmoxNodes(database: Database, settings: WorkerSettings, signal: AbortSignal) {
  const nodes = database
    .select({ id: machine.id, name: machine.name, roleCode: role.code })
    .from(machine)
    .innerJoin(role, eq(machine.primaryRoleId, role.id))
    // The daily look at the central machine includes its guests, and Fleet has no login there.
    .where(and(eq(machine.lifecycle, 'active'), eq(machine.isCentral, false)))
    .all()
    .filter(({ roleCode }) => isProxmoxNode(roleCode));
  const problems = await Promise.all(
    nodes.map(async ({ id, name }) => {
      const problem = await readNode(database, settings, signal, id).catch((error: unknown) => {
        if (signal.aborted) throw error;
        return error instanceof Error ? error.message : 'unknown';
      });
      return problem && `${name}: ${problem}`;
    }),
  );
  const found = problems.filter(Boolean);
  if (found.length > 0) throw new Error(`Proxmox nodes could not be read. ${found.join('. ')}`);
}

/** Gives why the node could not be read, or null. */
async function readNode(
  database: Database,
  settings: WorkerSettings,
  signal: AbortSignal,
  machineId: string,
): Promise<string | null> {
  const adminUser = settings.FLEET_ADMIN_USER;
  const access = findWayIn(database, machineId, adminUser);
  if (!access?.hostKey || !canLogInAlone(database, machineId, adminUser)) return 'Fleet has no login that works there';
  const directory = mkdtempSync(join(tmpdir(), 'fleet-node-'));
  try {
    // Nothing here writes what the node prints, except its last line below, and the keys never reach the node.
    const files = writeKnownSshFiles({ directory, settings, protectSecret: () => undefined }, access);
    const { output, problems, hasTimedOut } = await runSsh({ directory, signal }, access, files, {
      command: asRoot,
      // The first line is the sudo password, which none of these logins needs.
      input: `\n${auditScript(settings, 'proxmox')}`,
      loginWith: loginWithFleetKey,
      timeoutMilliseconds: auditMilliseconds,
    });
    if (hasTimedOut) return 'no answer in time';
    const audit = readAudit(output);
    if (audit === undefined) return problems.trim().split('\n').at(-1) || output.trim() || 'no answer';
    const result = applyDetection(database, { machineId, audit });
    if (!result.ok) return result.problem;
    return result.problems.join(', ') || null;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}
