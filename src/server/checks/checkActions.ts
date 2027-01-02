import { and, eq } from 'drizzle-orm';
import { checkDefinitions, homePortsCheckKey, type CheckDifference, type CheckKey } from '../../shared';
import type { Reader } from '../database/connection';
import { expectedState, machine } from '../database/schema';
import { listCheckedMachines } from '../machines/checkedMachines';
import type { Actual } from './compare';
import { overriddenGuardId } from './judges/firewall';
import { listGatewaysWithHomePorts, listJudgedMachines } from './judgedMachines';
import { isFirewallSkipped } from './saveResults';

/**
 * What the owner can do with the results of the checks. The pages show their buttons by this, and the server functions behind the buttons
 * refuse by it, because anybody who is signed in can call them without a page. Reads the machines once for all checks.
 */
export function readCheckActions(database: Reader) {
  const judged = new Set(listJudgedMachines(database).map(({ id }) => id));
  const gateways = new Set(listGatewaysWithHomePorts(database).map(({ id }) => id));
  const withLogin = new Set(listCheckedMachines(database).map(({ id }) => id));
  return {
    machineIds: [...new Set([...judged, ...gateways])],
    /** Results of a machine that Fleet does not check now are old and say nothing, except about the open ports of a home. */
    isShown: (machineId: string, key: CheckKey) =>
      judged.has(machineId) || (key === homePortsCheckKey && gateways.has(machineId)),
    /** Never where Fleet does not log in, and not for what the fix of the check cannot put right. Without a finding: for the check. */
    canFix: (machineId: string, key: CheckKey, difference?: Pick<CheckDifference, 'id'>) =>
      checkDefinitions[key].fix !== null && withLogin.has(machineId) && difference?.id !== overriddenGuardId,
  };
}

/** Whether the owner is asked to look at the whole list. With nothing in it there is nothing to say about it. */
export const needsReview = ({ isReviewed, items }: Pick<Actual, 'isReviewed' | 'items'>) =>
  !isReviewed && items.length > 0;

/** Fleet only monitors the machine, and the owner has not asked for the checks of its firewall. */
export function isFirewallLeftOut(database: Reader, machineId: string): boolean {
  if (!listCheckedMachines(database).some(({ id }) => id === machineId)) return false;
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  const byOwner = database
    .select()
    .from(expectedState)
    .where(and(eq(expectedState.machineId, machineId), eq(expectedState.setBy, 'owner')))
    .all();
  return Boolean(target && isFirewallSkipped(target, byOwner));
}
