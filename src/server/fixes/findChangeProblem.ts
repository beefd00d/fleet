import { eq } from 'drizzle-orm';
import { findSetupExclusion, isProxmoxNode, isServer } from '../../shared';
import type { Reader } from '../database/connection';
import { machine } from '../database/schema';
import { findNetworkForRoles } from '../machines/homeNetwork';
import { readMainRoleCode } from '../machines/mainRole';
import { listAccess, type AccessSettings } from '../ssh/access';
import { findTailnetAccess } from '../ssh/publicSsh';

const behindGatewayProblem =
  'Fleet reaches this machine only through the home gateway. It changes the firewall, users and keys only when it can verify a new login over ' +
  'Tailscale, so first join the machine to your tailnet with its setup, or make the change on the machine yourself';

/** Why Fleet changes neither the firewall nor who gets in on a machine, or null. Asked again when the job starts. */
export function findChangeProblem(database: Reader, machineId: string, settings: AccessSettings): string | null {
  const target = database.select().from(machine).where(eq(machine.id, machineId)).get();
  if (!target) return 'This machine no longer exists';
  if (target.isCentral) return 'This is the Fleet host, which Fleet never changes. Run the commands on it yourself';
  const mainRoleCode = readMainRoleCode(database, machineId);
  if (isProxmoxNode(mainRoleCode))
    return 'Fleet changes nothing on a Proxmox node after its setup. Make the change on the node yourself';
  const exclusion = findSetupExclusion(target.kind, mainRoleCode);
  if (exclusion) return exclusion;
  if (!isServer(target.kind)) return 'Fleet changes nothing on this kind of machine';
  if (target.lifecycle !== 'active') return 'Set the machine up first';
  if (target.manageLevel !== 'manage') return 'Fleet only monitors this machine and changes nothing on it';
  // Each change has to prove a new login over the tailnet, because that is the way in that must stay.
  if (!findTailnetAccess(database, machineId, settings.FLEET_ADMIN_USER)) {
    if (listAccess(database, machineId).some(({ route }) => route.kind !== 'direct')) return behindGatewayProblem;
    return 'Fleet has never logged in to this machine over Tailscale. Run its setup again from the Jobs tab';
  }
  return target.hosting === 'home' ? findNetworkForRoles(database, machineId).problem : null;
}
