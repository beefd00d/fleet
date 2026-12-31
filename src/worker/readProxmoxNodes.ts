import { eq } from 'drizzle-orm';
import type { Database } from '../server/database/connection';
import { machine, role } from '../server/database/schema';
import { applyDetection } from '../server/detection/applyDetection';
import type { WorkerSettings } from '../server/settings';
import { isProxmoxNode } from '../shared';
import { auditAlone } from './readMachine/auditAlone';

/** Asks every node that is set up for its version, storage and guests. */
export async function readProxmoxNodes(database: Database, settings: WorkerSettings, signal: AbortSignal) {
  const nodes = database
    .select({ id: machine.id, name: machine.name, roleCode: role.code })
    .from(machine)
    .innerJoin(role, eq(machine.primaryRoleId, role.id))
    .where(eq(machine.lifecycle, 'active'))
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
  const answer = await auditAlone({ database, settings, signal, machineId }, 'proxmox');
  if ('problem' in answer) return answer.problem;
  const result = applyDetection(database, { machineId, audit: answer.audit });
  if (!result.ok) return result.problem;
  return result.problems.join(', ') || null;
}
