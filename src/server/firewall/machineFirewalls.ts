import { checkDefinitions, isCheckKey, type MachineFirewall } from '../../shared';
import type { Reader } from '../database/connection';
import { checkResult, firewallState } from '../database/schema';

/** The firewall of every machine in one word. A machine that is missing has given no answer yet. */
export function readMachineFirewalls(database: Reader): ReadonlyMap<string, MachineFirewall> {
  const changed = new Set(
    database
      .select({ machineId: checkResult.machineId, key: checkResult.checkKey, differences: checkResult.differences })
      .from(checkResult)
      .all()
      .filter(
        ({ key, differences }) =>
          isCheckKey(key) && checkDefinitions[key].area === 'firewall' && (differences ?? []).length > 0,
      )
      .map(({ machineId }) => machineId),
  );
  const stateOf = ({ type, active, machineId }: typeof firewallState.$inferSelect): MachineFirewall => {
    if (type === 'none' || active === false) return 'off';
    if (changed.has(machineId)) return 'changed';
    return active === null ? null : 'on';
  };
  return new Map(
    database
      .select()
      .from(firewallState)
      .all()
      .map((row) => [row.machineId, stateOf(row)]),
  );
}
